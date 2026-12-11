package dev.metrofuse.spotify

import dev.metrofuse.api.*
import dev.metrofuse.spotify.legacy.AlbumItem
import dev.metrofuse.spotify.legacy.ArtistItem
import dev.metrofuse.spotify.legacy.Artist
import dev.metrofuse.spotify.legacy.MediaMetadata
import dev.metrofuse.spotify.legacy.PlaylistItem
import dev.metrofuse.spotify.legacy.SongItem
import dev.metrofuse.spotify.legacy.SpotifyArtistOverview
import dev.metrofuse.spotify.legacy.SpotifyCanvasClient
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.*

private val SPOTIFY_TRACK_ID_EXTRACT_REGEX =
    Regex("""(?:spotify:track:|open\.spotify\.com/track/)([A-Za-z0-9]{22})|^([A-Za-z0-9]{22})$""")

internal class SpotifyCatalog(
    private val plugin: SpotifyPlugin,
    private val context: PluginContext,
) : SearchProvider,
    CatalogProvider,
    RecommendationProvider,
    LibraryProvider,
    MetadataSource,
    LyricsProvider {
    override val id = "spotify.catalog"
    override val supportsSongVotes = true
    override val supportsLikedSongs = true

    override suspend fun search(request: SearchRequest): SearchResult {
        if (request.query.isBlank()) return SearchResult(emptyList())
        return plugin.accountIfSignedIn { cookie ->
            val items =
                SpotifyCanvasClient
                    .resolveSearchSummaryPage(request.query, cookie)
                    ?.summaries
                    .orEmpty()
                    .flatMap { it.items }
            val limit = request.limit.coerceIn(1, 100)
            SearchResult(
                items.filterIsInstance<SongItem>().take(limit).map { it.track() },
                items.filterIsInstance<AlbumItem>().take(limit).map { it.album() },
                items.filterIsInstance<ArtistItem>().take(limit).map { it.artist() },
                playlists = items.filterIsInstance<PlaylistItem>().take(limit).map { it.playlist() },
            )
        } ?: SearchResult(emptyList())
    }

    override suspend fun album(id: String): CatalogAlbum? =
        plugin.accountIfSignedIn {
            SpotifyCanvasClient.resolveAlbum(id, it)?.let { page ->
                val contextUri = normalizeSpotifyContextUri(page.playlist.id, "album")
                CatalogAlbum(
                    page.playlist.id,
                    page.playlist.title,
                    page.playlist.author
                        ?.name
                        .orEmpty(),
                    page.playlist.thumbnail.orEmpty().spotifyCoverUrl(),
                    page.songs.map {
                        it.track(contextUri)
                    },
                )
            }
        }

    override suspend fun artist(id: String): CatalogArtist? =
        plugin.accountIfSignedIn {
            val overview = SpotifyCanvasClient.resolveArtistOverview(id, it)
            if (overview != null && !overview.name.isNullOrBlank()) {
                val normalizedId =
                    id
                        .substringAfterLast(':')
                        .substringAfterLast('/')
                        .substringBefore('?')
                CatalogArtist(
                    "spotify:artist:$normalizedId",
                    overview.name,
                    overview.thumbnail.orEmpty().spotifyCoverUrl(),
                    overview.topTracks.map { trackItem -> trackItem.track() },
                    overview.popularReleases.map { albumItem -> albumItem.album() },
                )
            } else {
                val page = SpotifyCanvasClient.resolveArtist(id, it) ?: return@accountIfSignedIn null
                CatalogArtist(
                    page.playlist.id,
                    page.playlist.title,
                    page.playlist.thumbnail.orEmpty().spotifyCoverUrl(),
                    page.songs.map { song ->
                        song.track()
                    },
                    overview?.popularReleases.orEmpty().map { albumItem -> albumItem.album() },
                )
            }
        }

    override suspend fun playlist(id: String): CatalogPlaylist? =
        plugin.accountIfSignedIn {
            SpotifyCanvasClient.resolvePlaylist(id, it)?.let { page ->
                val contextUri = normalizeSpotifyContextUri(page.playlist.id, "playlist")
                page.playlist.playlist(page.songs.map { it.track(contextUri) })
            }
        }

    override suspend fun recommendations(request: RecommendationRequest): RecommendationResult =
        plugin.accountIfSignedIn { cookie ->
            val continuationSeed =
                request.continuation?.let { cursor ->
                    require(cursor.startsWith("spotify-recs:") && cursor.length < 120) { "INVALID_CONTINUATION" }
                    extractTrackId(cursor.removePrefix("spotify-recs:"))
                        ?: error("INVALID_CONTINUATION")
                }
            val playerTrack = context.player.state.value.track
            val canonicalClean = request.identity.canonicalId.removePrefix("metrofuse:metrofuse.spotify:")
            val matchesPlayerTrack =
                playerTrack.id.isNotBlank() &&
                    (
                        playerTrack.id.removePrefix("metrofuse:metrofuse.spotify:") == canonicalClean ||
                            (
                                !request.identity.identifiers["spotify"].isNullOrBlank() &&
                                    playerTrack.extras["spotify.uri"] == request.identity.identifiers["spotify"]
                            )
                    )
            var seedId =
                continuationSeed
                    ?: extractTrackId(request.identity.identifiers["spotify"])
                    ?: extractTrackId(request.identity.canonicalId)
                    ?: playerTrack.takeIf { matchesPlayerTrack }?.extras?.get("spotify.uri")?.let(::extractTrackId)
            if (seedId == null && continuationSeed == null && matchesPlayerTrack) {
                val resolvedUri = SpotifyCanvasClient.resolveTrackUriForMix(playerTrack.legacy(), cookie)
                seedId = extractTrackId(resolvedUri)
            }
            if (seedId == null) return@accountIfSignedIn RecommendationResult(emptyList())

            val seedUri = "spotify:track:$seedId"
            val seedMeta =
                if (matchesPlayerTrack && request.continuation == null) {
                    playerTrack.legacy().copy(id = seedUri)
                } else {
                    MediaMetadata(
                        id = seedUri,
                        title = playerTrack.takeIf { matchesPlayerTrack }?.title.orEmpty(),
                        artists =
                            playerTrack
                                .takeIf { matchesPlayerTrack && it.artist.isNotBlank() }
                                ?.let { listOf(Artist(it.artist)) }
                                ?: emptyList(),
                        duration = 0,
                    )
                }
            val limit = request.limit.coerceIn(1, 50)
            val cachedQueue =
                if (request.continuation == null) {
                    SpotifyCanvasClient
                        .resolveWebPlayerQueue(seedMeta, cookie, limit = limit, refresh = false)
                        ?.filterNot { it.id.equals(seedUri, ignoreCase = true) }
                        ?.takeIf { it.size >= minOf(limit, 5) }
                } else {
                    null
                }
            val songs =
                cachedQueue
                    ?: SpotifyCanvasClient.resolveAutoplayRecommendations(
                        mediaMetadata = seedMeta,
                        cookie = cookie,
                        limit = limit,
                    )
            val tracks = songs.map { song -> song.track() }
            plugin.noteGeneratedQueueTracks(tracks.flatMap { track -> listOf(track.id, track.owned().id) })
            val nextSeed =
                tracks
                    .asReversed()
                    .firstNotNullOfOrNull { track -> extractTrackId(track.id)?.takeUnless { it == seedId } }
            RecommendationResult(
                tracks = tracks,
                continuation = nextSeed?.let { "spotify-recs:$it" },
            )
        } ?: RecommendationResult(emptyList())

    private fun extractTrackId(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        val cleaned = raw.trim().removePrefix("metrofuse:metrofuse.spotify:")
        val match = SPOTIFY_TRACK_ID_EXTRACT_REGEX.find(cleaned) ?: return null
        return match.groupValues[1].ifBlank { match.groupValues[2] }.takeIf { it.isNotBlank() }
    }

    override suspend fun library(request: LibraryRequest): LibraryPage =
        plugin.account {
            val prefix = if (request.likedSongsOnly) "spotify-likes:" else "spotify-library:"
            val offset =
                request.continuation?.let { cursor ->
                    require(cursor.startsWith(prefix) && cursor.length < 80) { "INVALID_CONTINUATION" }
                    cursor.removePrefix(prefix).toInt().also { require(it >= 0) }
                } ?: 0
            if (request.likedSongsOnly) {
                val (songs, total) = SpotifyCanvasClient.resolveSavedTracksPage(it, offset, 100)
                val items =
                    songs.map { song ->
                        HomeItem(
                            track =
                                song.track("spotify:collection:tracks").let { track ->
                                    track.copy(extras = track.extras + ("likeStatus" to "LIKE"))
                                },
                        )
                    }
                val nextOffset = offset + songs.size
                val hasMore = songs.isNotEmpty() && (total?.let { expected -> nextOffset < expected } ?: (songs.size >= 100))
                return@account LibraryPage(items, if (hasMore) prefix + nextOffset else null, complete = !hasMore)
            }
            val items =
                SpotifyCanvasClient
                    .resolveLibraryPage(it)
                    ?.shelves()
                    .orEmpty()
                    .flatMap { shelf -> shelf.items }
            require(offset <= items.size) { "INVALID_CONTINUATION" }
            val end = (offset + 100).coerceAtMost(items.size)
            LibraryPage(items.subList(offset, end), if (end < items.size) prefix + end else null, complete = true)
        }

    private fun normalizeSpotifyContextUri(
        id: String,
        type: String,
    ): String =
        when {
            id.equals("collection:tracks", ignoreCase = true) ||
                id.equals("spotify:collection:tracks", ignoreCase = true) -> "spotify:collection:tracks"

            id.startsWith("spotify:", ignoreCase = true) -> id

            else -> "spotify:$type:$id"
        }

    override suspend fun setSongVote(request: SongVoteRequest): Boolean =
        plugin.account {
            if (request.vote ==
                TrackVote.DISLIKE
            ) {
                false
            } else {
                SpotifyCanvasClient.setTrackLiked(request.trackId, it, request.vote == TrackVote.LIKE)
            }
        }

    override suspend fun resolve(request: MetadataRequest): MetadataContribution? =
        plugin.accountIfSignedIn { cookie ->
            val base =
                context.metadata.value.takeIf { it.id == request.identity.canonicalId } ?: Track(
                    request.identity.canonicalId,
                    request.base.fields["title"]
                        ?.value
                        ?.jsonPrimitive
                        ?.contentOrNull
                        .orEmpty(),
                    request.base.fields["artist"]
                        ?.value
                        ?.jsonPrimitive
                        ?.contentOrNull
                        .orEmpty(),
                    request.base.fields["album"]
                        ?.value
                        ?.jsonPrimitive
                        ?.contentOrNull
                        .orEmpty(),
                )
            val source = base.copy(id = request.identity.identifiers["spotify"] ?: base.id)
            val uri = SpotifyCanvasClient.resolveTrackUriForMix(source.legacy(), cookie) ?: return@accountIfSignedIn null
            val fields =
                coroutineScope {
                    val trackMetaDeferred = async { SpotifyCanvasClient.resolveTrackMetadata(uri, cookie)?.track() }
                    val isrcDeferred = async { SpotifyCanvasClient.resolveTrackIsrc(uri, cookie) }
                    val mixDeferred =
                        if (enabled("mixMetadataEnabled")) {
                            async { SpotifyCanvasClient.resolveMixMetadata(source.legacy(), cookie) }
                        } else {
                            null
                        }
                    val canvasDeferred =
                        if (enabled("canvasEnabled")) {
                            async { SpotifyCanvasClient.resolveBackground(source.legacy(), cookie) }
                        } else {
                            null
                        }
                    val trackMeta = trackMetaDeferred.await()
                    val isrc = isrcDeferred.await()
                    val mix = mixDeferred?.await()
                    val canvas = canvasDeferred?.await()

                    buildMap<String, JsonElement> {
                        put("spotify.uri", JsonPrimitive(uri))
                        trackMeta?.let { track ->
                            put("title", JsonPrimitive(track.title))
                            put("artist", JsonPrimitive(track.artist))
                            put("album", JsonPrimitive(track.album))
                            put("duration", JsonPrimitive(track.duration))
                            put("artwork", JsonPrimitive(track.artwork))
                            track.extras.forEach { (key, value) -> put(key, JsonPrimitive(value)) }
                        }
                        isrc?.let { put("isrc", JsonPrimitive(it)) }
                        mix?.let {
                            it.bpm?.let { bpm -> put("bpm", JsonPrimitive(bpm)) }
                            it.keySignature?.let { key -> put("keySignature", JsonPrimitive(key)) }
                            it.timeSignature?.let { ts -> put("timeSignature", JsonPrimitive(ts)) }
                        }
                        canvas?.let {
                            put("canvasUrl", JsonPrimitive(it.url))
                            put("canvasHeaders", buildJsonObject { it.headers.forEach { (key, value) -> put(key, value) } })
                            put("canvasProvider", JsonPrimitive("spotify"))
                        }
                    }
                }
            MetadataContribution(request.identity, fields, confidence = .9)
        }

    override suspend fun lyrics(request: LyricsRequest): LyricsResult? {
        if (!enabled("lyricsEnabled")) return null
        return plugin.accountIfSignedIn { cookie ->
            SpotifyCanvasClient
                .resolveLyrics(
                    request.title,
                    request.artist,
                    (request.duration / 1000).coerceAtMost(Int.MAX_VALUE.toLong()).toInt(),
                    cookie,
                    directTrackId = request.identity.identifiers["spotify"] ?: request.identity.canonicalId,
                )?.let { result -> LyricsResult(parseLrc(result.lrc), "Spotify") }
        }
    }

    private fun enabled(key: String) =
        context.settings.values.value[key]
            ?.jsonPrimitive
            ?.booleanOrNull != false

    internal fun registerServices() {
        services(listOf("spotify.artist/v1", "catalog.artist-metadata/v1")) { request ->
            plugin.account { cookie ->
                SpotifyCanvasClient.resolveArtistOverview(request.getValue("id").jsonPrimitive.content, cookie)?.json()
                    ?: buildJsonObject {}
            }
        }
        service("spotify.history/v1") { request ->
            plugin.account { cookie ->
                buildJsonObject {
                    put(
                        "tracks",
                        Json.encodeToJsonElement(
                            SpotifyCanvasClient
                                .resolveListeningHistory(
                                    cookie,
                                    request["limit"]?.jsonPrimitive?.intOrNull?.coerceIn(1, 200) ?: 50,
                                ).map { it.track() },
                        ),
                    )
                }
            }
        }
        services(listOf("spotify.canvas/v1", "artwork.canvas/v1")) { request ->
            plugin.account { cookie ->
                val track = request["track"]?.let { Json.decodeFromJsonElement<Track>(it) } ?: context.player.state.value.track
                val canvas = SpotifyCanvasClient.resolveBackground(track.legacy(), cookie)
                buildJsonObject {
                    canvas?.let {
                        put("url", it.url)
                        put(
                            "headers",
                            buildJsonObject {
                                it.headers.forEach { (key, value) ->
                                    put(key, value)
                                }
                            },
                        )
                    }
                }
            }
        }
        service("spotify.queue/v1") { request ->
            plugin.account { cookie ->
                val track = request["track"]?.let { Json.decodeFromJsonElement<Track>(it) } ?: context.player.state.value.track
                val tracks =
                    SpotifyCanvasClient.resolveWebPlayerQueue(
                        track.legacy(),
                        cookie,
                        limit = request["limit"]?.jsonPrimitive?.intOrNull?.coerceIn(1, 1000) ?: 1000,
                        refresh = request["refresh"]?.jsonPrimitive?.booleanOrNull != false,
                    )
                buildJsonObject {
                    put("tracks", Json.encodeToJsonElement(tracks.orEmpty().map { it.track() }))
                    put("source", "spotify-web-player")
                    put("complete", tracks != null)
                    put("includesCurrent", false)
                }
            }
        }
        service("spotify.recommendations/v1") { request ->
            plugin.account { cookie ->
                val track = request["track"]?.let { Json.decodeFromJsonElement<Track>(it) } ?: context.player.state.value.track
                buildJsonObject {
                    put(
                        "tracks",
                        Json.encodeToJsonElement(
                            SpotifyCanvasClient
                                .resolveAutoplayRecommendations(
                                    track.legacy(),
                                    cookie,
                                    limit =
                                        request["limit"]?.jsonPrimitive?.intOrNull?.coerceIn(1, 100) ?: 25,
                                ).map { it.track() },
                        ),
                    )
                }
            }
        }
        service("spotify.releases/v1") {
            plugin.account { cookie ->
                buildJsonObject {
                    put(
                        "albums",
                        Json.encodeToJsonElement(SpotifyCanvasClient.resolveNewReleasesForFollowedArtists(cookie).map { it.album.album() }),
                    )
                }
            }
        }
    }

    private fun service(
        name: String,
        call: suspend (JsonObject) -> JsonObject,
    ) = context.registerService(
        name,
        object : JsonService {
            override suspend fun call(request: JsonObject) = call.invoke(request)
        },
    )

    private fun services(
        names: List<String>,
        call: suspend (JsonObject) -> JsonObject,
    ) = names.forEach { service(it, call) }
}

internal fun parseLrc(value: String): List<LyricsLine> =
    value
        .lineSequence()
        .mapNotNull { line ->
            val match = Regex("^\\[(\\d+):(\\d+)(?:[.:](\\d+))?](.*)$").matchEntire(line) ?: return@mapNotNull null
            val fraction =
                match.groupValues[3]
                    .padEnd(3, '0')
                    .take(3)
                    .toLongOrNull() ?: 0
            LyricsLine(match.groupValues[4], match.groupValues[1].toLong() * 60_000 + match.groupValues[2].toLong() * 1000 + fraction)
        }.toList()

internal fun SpotifyArtistOverview.json() =
    buildJsonObject {
        biography?.let { put("biography", it) }
        put("popularReleases", Json.encodeToJsonElement(popularReleases.map { it.album() }))
        put("relatedArtists", Json.encodeToJsonElement(relatedArtists.map { it.artist() }))
        put("featuring", Json.encodeToJsonElement(featuring.map { it.album() }))
        put("playlists", Json.encodeToJsonElement(artistPlaylists.map { it.playlist() }))
        put("discoveredOn", Json.encodeToJsonElement(discoveredOn.map { it.playlist() }))
        put("featuringPlaylists", Json.encodeToJsonElement(featuringPlaylists.map { it.playlist() }))
        put(
            "concerts",
            buildJsonArray {
                concerts.forEach { concert ->
                    add(
                        buildJsonObject {
                            put("title", concert.title)
                            put("uri", concert.uri)
                            concert.city?.let { put("city", it) }
                            concert.venue?.let { put("venue", it) }
                            concert.startDateIso?.let { put("startDateIso", it) }
                        },
                    )
                }
            },
        )
        put(
            "merch",
            buildJsonArray {
                merch.forEach { item ->
                    add(
                        buildJsonObject {
                            put("name", item.name)
                            put("url", item.url)
                            item.price?.let { put("price", it) }
                            item.imageUrl?.let { put("imageUrl", it) }
                        },
                    )
                }
            },
        )
    }
