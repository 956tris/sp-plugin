package dev.metrofuse.spotify

import dev.metrofuse.api.HomeLayout
import dev.metrofuse.api.PlaybackState
import dev.metrofuse.api.LyricsRequest
import dev.metrofuse.api.PluginContext
import dev.metrofuse.api.PluginSettings
import dev.metrofuse.api.RecommendationProvider
import dev.metrofuse.api.RecommendationRequest
import dev.metrofuse.api.Track
import dev.metrofuse.api.TrackIdentity
import dev.metrofuse.api.WebLoginRequest
import dev.metrofuse.sdk.acceptsBrowserNavigation
import dev.metrofuse.sdk.captureBrowserCookies
import dev.metrofuse.spotify.legacy.Artist
import dev.metrofuse.spotify.legacy.ExternalPlaylistPage
import dev.metrofuse.spotify.legacy.MediaMetadata
import dev.metrofuse.spotify.legacy.PlaylistItem
import dev.metrofuse.spotify.legacy.SongItem
import dev.metrofuse.spotify.legacy.SpotifyCanvasClient
import dev.metrofuse.spotify.legacy.SpotifyHomeFeedParser
import dev.metrofuse.spotify.legacy.SpotifyListeningHistoryManager
import dev.metrofuse.spotify.legacy.normalizeSpotifyCookieInput
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import java.lang.reflect.Proxy
import kotlin.test.*

class SpotifyProtocolTest {
    @Test fun lyricsProviderSkipsLookupWhileSignedOut() = runBlocking {
        val settings = object : PluginSettings {
            override val values = MutableStateFlow<Map<String, JsonElement>>(emptyMap())
            override suspend fun set(key: String, value: JsonElement) = error("Unexpected settings write")
        }
        val contextType = PluginContext::class.java
        val context = contextType.cast(
            Proxy.newProxyInstance(contextType.classLoader, arrayOf(contextType)) { _, method, _ ->
                check(method.name == "getSettings") { "Unexpected host call: ${method.name}" }
                settings
            },
        )
        val catalog = SpotifyCatalog(SpotifyPlugin(), context)
        assertNull(catalog.lyrics(LyricsRequest(TrackIdentity("fixture"), "Track", "Artist", 180_000)))
    }

    @Test fun optionalMetadataAccountSkipsLookupWhileSignedOut() = runBlocking {
        val plugin = SpotifyPlugin()
        assertNull(plugin.accountIfSignedIn { fail("Signed-out metadata lookup must skip the provider") })
        assertFailsWith<IllegalStateException> { plugin.account { fail("Account-only lookup requires sign-in") } }
        Unit
    }

    @Test fun hostTrackPreservesSpotifyIdentityWithoutProviderExtras() = runBlocking {
        val uri = "spotify:track:" + "1".repeat(22)
        val hostTrack = Track("metrofuse:metrofuse.spotify:$uri", "Fixture", "Artist", "", 180_000)
        assertEquals(uri, SpotifyCanvasClient.resolveTrackUriForHistory(hostTrack.legacy(), "sp_dc=fixture"))
    }

    @Test fun dealerConnectionIdCanArriveWithoutAUri() {
        val message = buildJsonObject {
            put("type", "message")
            put("headers", buildJsonObject { put("Spotify-Connection-Id", "connection") })
        }
        assertEquals("connection", SpotifyCanvasClient.parseSpotifyDealerConnectionId(message))
    }

    @Test fun browserHandoffCapturesServiceCookiesWithoutAnExactCompletionRoute() {
        val plugin: dev.metrofuse.api.LoginPlugin = SpotifyPlugin()
        assertTrue(plugin is dev.metrofuse.api.NativeLoginUi)
        assertFalse(plugin is dev.metrofuse.api.WebLoginPlugin)
        val request = (plugin as SpotifyPlugin).browserRequest()
        val handedOff = Json.decodeFromString<WebLoginRequest>(Json.encodeToString(request))
        assertEquals(request, handedOff)
        assertNull(handedOff.completionPath)
        assertFalse("completionPath" in Json.parseToJsonElement(Json.encodeToString(request)).jsonObject)
        assertEquals("https://open.spotify.com/", handedOff.cookieUrl)
        assertEquals(listOf("sp_dc"), handedOff.requiredCookies)
        assertTrue(handedOff.acceptsBrowserNavigation("https://open.spotify.com/intl-en/"))
        assertTrue(handedOff.acceptsBrowserNavigation("https://open.spotify.com/collection/tracks"))
        assertTrue(handedOff.acceptsBrowserNavigation("https://account.apple.com/"))
        assertTrue(handedOff.acceptsBrowserNavigation("https://m.facebook.com/login.php"))
        assertFalse(handedOff.acceptsBrowserNavigation("https://open.spotify.com.evil.example/intl-en/"))
        assertFalse(handedOff.acceptsBrowserNavigation("http://open.spotify.com/"))
        assertNull(handedOff.captureBrowserCookies(""))
        assertNull(handedOff.captureBrowserCookies("sp_key=fixture"))
        assertNull(handedOff.captureBrowserCookies("sp_dc="))
        val authenticated = "sp_dc=fixture; sp_key=fixture"
        assertEquals(mapOf("cookie" to authenticated), handedOff.captureBrowserCookies(authenticated))
    }

    @Test fun rapidDuplicateOccurrencesHaveSeparateTransportSessionsAndPlaybackIds() = runBlocking {
        SpotifyCanvasClient.resetAccountState()
        val now = System.currentTimeMillis()
        val firstStart = SpotifyCanvasClient.nextListeningHistoryStartedAt(now)
        val secondStart = SpotifyCanvasClient.nextListeningHistoryStartedAt(now)
        assertTrue(secondStart > firstStart)
        val uri = "spotify:track:" + "1".repeat(22)
        val firstEvent = SpotifyCanvasClient.listeningHistoryVerification(uri, firstStart, 180000).getValue("message").jsonObject
        val secondEvent = SpotifyCanvasClient.listeningHistoryVerification(uri, secondStart, 180000).getValue("message").jsonObject
        assertNotEquals(firstEvent["session_id"], secondEvent["session_id"])
        assertNotEquals(firstEvent["playback_id"], secondEvent["playback_id"])
        assertEquals(firstEvent, SpotifyCanvasClient.listeningHistoryVerification(uri, firstStart, 180000).getValue("message").jsonObject)
        SpotifyCanvasClient.resetAccountState()
    }

    private val first = "1".repeat(22)
    private val second = "2".repeat(22)

    private fun track(id: String) =
        buildJsonObject {
            put("uri", "spotify:track:$id")
            put(
                "metadata",
                buildJsonObject {
                    put("name", "Fixture $id")
                    put("artist_name", "Fixture Artist")
                    put("image_url", "https://i.scdn.co/image/fixture")
                    put("duration", 180000)
                },
            )
        }

    @Test fun connectQueuePreservesOccurrencesAndRejectsAStaleCurrentTrack() =
        runBlocking {
            SpotifyCanvasClient.resetAccountState()
            val cluster =
                buildJsonObject {
                    put(
                        "player_state",
                        buildJsonObject {
                            put("track", track(first))
                            put(
                                "next_tracks",
                                buildJsonArray {
                                    add(track(second))
                                    add(track(second))
                                    add(track(first))
                                },
                            )
                        },
                    )
                }
            assertFalse(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(cluster, second))
            assertNull(SpotifyCanvasClient.cachedWebPlayerQueue(first))
            assertTrue(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(cluster, first))
            assertEquals(
                listOf(second, second, first),
                SpotifyCanvasClient.cachedWebPlayerQueue(first)!!.map { it.id.substringAfterLast(':') },
            )
            val longQueue =
                buildJsonObject {
                    put(
                        "player_state",
                        buildJsonObject {
                            put("track", track(first))
                            put("next_tracks", buildJsonArray { repeat(60) { add(track(second)) } })
                        },
                    )
                }
            assertTrue(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(longQueue, first))
            assertEquals(60, SpotifyCanvasClient.cachedWebPlayerQueue(first)!!.size)
            val malformed = buildJsonObject { put("player_state", buildJsonObject { put("track", track(first)) }) }
            assertFalse(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(malformed, first))
            assertEquals(60, SpotifyCanvasClient.cachedWebPlayerQueue(first)!!.size)
            SpotifyCanvasClient.resetAccountState()
            assertNull(SpotifyCanvasClient.cachedWebPlayerQueue(first))
        }

    @Test fun stateMachineQueueFollowsTransitionsRatherThanUniqueTrackIdsAndStopsCycles() =
        runBlocking {
            SpotifyCanvasClient.resetAccountState()
            val machine =
                buildJsonObject {
                    put(
                        "tracks",
                        buildJsonArray {
                            add(track(first))
                            add(track(second))
                        },
                    )
                    put(
                        "states",
                        buildJsonArray {
                            for ((trackIndex, next) in listOf(0 to 1, 1 to 2, 1 to 3, 0 to 1)) {
                                add(
                                    buildJsonObject {
                                        put("track", trackIndex)
                                        put(
                                            "transitions",
                                            buildJsonObject { put("show_next", buildJsonObject { put("state_index", next) }) },
                                        )
                                    },
                                )
                            }
                        },
                    )
                }
            SpotifyCanvasClient.cacheWebPlayerAutoplayQueue(machine, 0)
            assertEquals(
                listOf(second, second, first),
                SpotifyCanvasClient.cachedWebPlayerQueue(first)!!.map { it.id.substringAfterLast(':') },
            )
            val empty =
                buildJsonObject {
                    put(
                        "player_state",
                        buildJsonObject {
                            put("track", track(first))
                            put("next_tracks", buildJsonArray {})
                        },
                    )
                }
            assertTrue(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(empty, first))
            assertEquals(emptyList(), SpotifyCanvasClient.cachedWebPlayerQueue(first))
            SpotifyCanvasClient.resetAccountState()
        }

    @Test fun playbackObserverReportsRealTransitionsPauseSeekAndAdjacentDuplicatesOnlyWhenEnabled() {
        val events = mutableListOf<String>()
        val observer =
            PlaybackHistoryObserver(
                object : HistoryActions {
                    override fun start(
                        track: MediaMetadata,
                        context: String?,
                        initialPositionMs: Long,
                    ) {
                        events += "start:${track.id}"
                    }

                    override fun state(
                        playing: Boolean,
                        track: MediaMetadata,
                        context: String?,
                    ) {
                        events += "playing:$playing"
                    }

                    override fun seek(
                        position: Long,
                        playing: Boolean,
                        track: MediaMetadata,
                        context: String?,
                    ) {
                        events += "seek:$position"
                    }

                    override fun stop() {
                        events += "stop"
                    }
                },
            )

        fun state(
            instance: String?,
            position: Long,
            playing: Boolean = true,
        ) = PlaybackState(Track("spotify:track:$first", "Fixture", "Artist", "Album", 180000), playing, position).apply {
            playbackInstanceId =
                instance
        }
        observer.accept(state("one", 0), false, 0)
        assertTrue(events.isEmpty())
        observer.accept(PlaybackState(state("one", 0).track, true), true, 0)
        assertTrue(events.isEmpty())
        observer.accept(state("one", 0), true, 0)
        observer.accept(state("one", 1000), true, 1000)
        observer.accept(state("one", 1000, false), true, 1000)
        observer.accept(state("one", 50000, false), true, 1100)
        observer.accept(state("one", 50000), true, 1100)
        observer.accept(state("two", 0), true, 1200)
        observer.accept(state("two", 1000), false, 2200)
        observer.accept(state("two", 2000), false, 3200)
        assertEquals(
            listOf(
                "start:spotify:track:$first",
                "playing:false",
                "seek:50000",
                "playing:true",
                "start:spotify:track:$first",
                "stop",
            ),
            events,
        )
        events.clear()
        observer.accept(state(null, 0), true, 4000)
        assertTrue(events.isEmpty())
        observer.accept(state(null, 700), true, 4700)
        observer.accept(state("late", 1000), true, 5000)
        observer.accept(state(null, 1000, false), true, 5000)
        observer.accept(state("late", 1000), true, 5200)
        assertEquals(listOf("start:spotify:track:$first", "playing:false", "playing:true"), events)
    }

    @Test fun nativeCatalogUsesMillisecondsAndLyricsKeepsSubsecondSync() {
        val song =
            SongItem(
                "spotify:track:$first",
                "Fixture",
                listOf(Artist("Artist")),
                duration = 180,
                thumbnail = "https://i.scdn.co/image/fixture",
            )
        assertEquals(180000L, song.track().duration)
        assertEquals(180, song.track().legacy().duration)
        assertEquals(listOf(1230L, 21005L), parseLrc("[00:01.23]First\n[00:21.005]Second").map { it.timeMs })
    }

    @Test fun capturedCookieRetainsPersonalizationWithoutTransmittingCookieAttributes() {
        val normalized =
            normalizeSpotifyCookieInput("Cookie: sp_dc=fixture-session; Path=/; Secure; sp_t=fixture-personalization; HttpOnly")
        assertEquals("sp_dc=fixture-session; sp_t=fixture-personalization", normalized)
        assertNull(normalizeSpotifyCookieInput("sp_t=fixture-personalization"))
        assertNull(normalizeSpotifyCookieInput("bad\r\nheader"))
    }

    @Test fun homeChoosesTheLargestCoverAndNativeTracksUpgradeStandaloneThumbnails() {
        val largeCover = "https://i.scdn.co/image/ab67616d0000b2738863bc11d2aa12b54f5aeb36"
        val home = Json.parseToJsonElement(
            """
            {"sections":[{"title":"Recommended","items":[{"data":{
                "uri":"spotify:album:$first","name":"Album",
                "coverArt":{"sources":[
                    {"url":"https://i.scdn.co/image/small","width":64},
                    {"url":"","width":1000},
                    {"url":"$largeCover","height":640}
                ]}
            }}]}]}
            """.trimIndent(),
        ).jsonObject
        assertEquals(largeCover, SpotifyHomeFeedParser.parse(home).shelves().single().items.single().album?.artwork)

        val song = SongItem(
            "spotify:track:$first",
            "Fixture",
            listOf(Artist("Artist")),
            thumbnail = "spotify:image:ab67616d000048518863bc11d2aa12b54f5aeb36",
        )
        assertEquals(largeCover, song.track().artwork)
        val external = "https://example.com/image/ab67616d000048518863bc11d2aa12b54f5aeb36"
        assertEquals(external, song.copy(thumbnail = external).track().artwork)
    }

    @Test fun fullWebApiQueueKeepsOrderedOccurrencesWhenConnectOnlyReturnsOneTrack() = runBlocking {
        val nextId = "0000000000000000000002"
        fun entry(id: String) = buildJsonObject {
            put("id", id)
            put("uri", "spotify:track:$id")
            put("name", "Fixture")
            put("type", "track")
            putJsonArray("artists") { addJsonObject { put("name", "Artist") } }
            putJsonObject("album") {
                putJsonArray("images") { addJsonObject { put("url", "https://i.scdn.co/image/fixture") } }
            }
        }
        val full = buildJsonObject {
            put("currently_playing", entry(first))
            putJsonArray("queue") { add(entry(nextId)); add(entry(nextId)); add(entry(first)) }
        }
        val preview = buildJsonObject {
            putJsonObject("player_state") {
                put("track", entry(first))
                putJsonArray("next_tracks") { add(entry(nextId)) }
            }
        }
        try {
            assertFalse(SpotifyCanvasClient.cacheSpotifyWebApiQueue(full, nextId))
            assertTrue(SpotifyCanvasClient.cacheSpotifyWebApiQueue(full, first))
            assertTrue(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(preview, first))
            assertEquals(listOf(nextId, nextId, first), SpotifyCanvasClient.cachedWebPlayerQueue(first)?.map { it.id.substringAfterLast(':') })
        } finally {
            SpotifyCanvasClient.stopWebPlayerHistory()
        }
    }

    @Test fun queueSyncPreservesPlaylistAndExistingLocalQueue() {
        val track = Track("spotify:track:$first", "Fixture", "Artist", "")
        val next = track.copy(id = "another")
        val playback = PlaybackState(track, true, 0, listOf(track, next))
        assertFalse(canImportSpotifyQueue(playback, null))
        assertTrue(canImportSpotifyQueue(playback, playback.queue.map(Track::id)))
        val playlistTrack = track.copy(extras = mapOf("spotify.contextUri" to "spotify:playlist:fixture"))
        assertFalse(canImportSpotifyQueue(PlaybackState(playlistTrack, true, 0, listOf(playlistTrack)), null))
        assertTrue(canImportSpotifyQueue(PlaybackState(track, true, 0, listOf(track)), null))

        // Reject empty queues and stale combine frames where currentIndex points to a different track.
        assertFalse(canImportSpotifyQueue(PlaybackState(track, true, 0, emptyList()), null))
        val staleFrame = PlaybackState(next, true, 0, listOf(track, next)).apply { currentIndex = 0 }
        assertFalse(canImportSpotifyQueue(staleFrame, listOf(track.id, next.id)))

        // Reject collection, user playlist, album, metrofuse-prefixed context, and playlistId extras.
        for (ctx in listOf(
            "spotify:collection:tracks",
            "collection:tracks",
            "spotify:user:alice:playlist:123",
            "spotify:album:$first",
            "metrofuse:metrofuse.spotify:spotify:playlist:fixture",
        )) {
            assertTrue(isProtectedQueueContext(ctx), "Expected protected context for $ctx")
            val protectedTrack = track.copy(extras = mapOf("spotify.contextUri" to ctx))
            assertFalse(canImportSpotifyQueue(PlaybackState(protectedTrack, true, 0, listOf(protectedTrack)), null))
        }
        val localPlaylistTrack = track.copy(extras = mapOf("playlistId" to "local-playlist"))
        assertFalse(canImportSpotifyQueue(PlaybackState(localPlaylistTrack, true, 0, listOf(localPlaylistTrack)), null))
        assertFalse(canImportSpotifyQueue(PlaybackState(track, true, 0, listOf(track, localPlaylistTrack)), listOf(track.id, localPlaylistTrack.id)))
    }

    @Test fun externalSpotifyPlaylistCheckIgnoresStalePausedOrDisconnectedPlaylists() {
        val plState =
            buildJsonObject {
                put("is_playing", true)
                put("is_paused", false)
                put("context_uri", "spotify:playlist:$first")
            }
        assertFalse(SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(buildJsonObject { put("player_state", plState) }, "dev"))
        assertFalse(
            SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(
                buildJsonObject {
                    put("active_device_id", "")
                    put("player_state", plState)
                },
                "dev",
            ),
        )
        assertFalse(
            SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(
                buildJsonObject {
                    put("active_device_id", "gone")
                    put("devices", buildJsonObject { put("other", buildJsonObject {}) })
                    put("player_state", plState)
                },
                "dev",
            ),
        )
        assertFalse(
            SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(
                buildJsonObject {
                    put("active_device_id", "other")
                    put("devices", buildJsonObject { put("other", buildJsonObject {}) })
                    put(
                        "player_state",
                        buildJsonObject {
                            put("is_playing", true)
                            put("is_paused", true)
                            put("context_uri", "spotify:playlist:$first")
                        },
                    )
                },
                "dev",
            ),
        )
        assertFalse(
            SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(
                buildJsonObject {
                    put("active_device_id", "dev")
                    put("devices", buildJsonObject { put("dev", buildJsonObject {}) })
                    put("player_state", plState)
                },
                "dev",
            ),
        )
        assertTrue(
            SpotifyCanvasClient.isExternalSpotifyPlaylistPlaying(
                buildJsonObject {
                    put("active_device_id", "other")
                    put("devices", buildJsonObject { put("other", buildJsonObject {}) })
                    put("player_state", plState)
                },
                "dev",
            ),
        )
    }

    @Test fun binaryQueueMetadataDecodesDurationArtistAndExplicitFlag() {
        val track = byteArrayOf(
            0x12, 0x04, 'S'.code.toByte(), 'o'.code.toByte(), 'n'.code.toByte(), 'g'.code.toByte(),
            0x22, 0x05, 0x12, 0x03, 'A'.code.toByte(), 'c'.code.toByte(), 't'.code.toByte(),
            0x38, 0xc0.toByte(), 0xfc.toByte(), 0x15, 0x48, 0x01,
        )
        val song = assertNotNull(parseSpotifyQueueMetadata(first, track))
        assertEquals("spotify:track:$first", song.id)
        assertEquals("Song", song.title)
        assertEquals(listOf(Artist("Act")), song.artists)
        assertEquals(180, song.duration)
        assertTrue(song.explicit)
        assertEquals("0000000000000000000000000000000a", spotifyMetadataGid("000000000000000000000a"))
    }

    @Test fun publishedPlaybackStateConstructorAndCopyDescriptorsRemainAvailable() {
        val constructor =
            PlaybackState::class.java.getConstructor(
                Track::class.java,
                Boolean::class.javaPrimitiveType,
                Long::class.javaPrimitiveType,
                List::class.java,
            )
        assertNotNull(constructor)
        val value =
            PlaybackState(Track("id", "title", "artist", "album")).apply {
                currentIndex = 2
                playbackInstanceId = "occurrence"
            }
        val encoded = Json.encodeToJsonElement(value).jsonObject
        assertEquals(2, encoded["currentIndex"]!!.jsonPrimitive.int)
        assertEquals("occurrence", encoded["playbackInstanceId"]!!.jsonPrimitive.content)
        val replay =
            PlaybackState(value.track).apply {
                currentIndex = 2
                playbackInstanceId = "replay"
            }
        assertNotEquals(value, replay)
        assertNotEquals(value.hashCode(), replay.hashCode())
        assertNotNull(PlaybackState::class.java.methods.firstOrNull { it.name == "copy" && it.parameterCount == 4 })
    }

    @Test fun connectMarkersAreSkippedWhileMultiArtistAndAutoplayFallbackSurvive() = runBlocking {
        SpotifyCanvasClient.resetAccountState()
        val clusterWithMarkers =
            buildJsonObject {
                put(
                    "player_state",
                    buildJsonObject {
                        put(
                            "track",
                            buildJsonObject {
                                put("uri", "spotify:track:$first")
                                put(
                                    "metadata",
                                    buildJsonObject {
                                        put("name", "Trance")
                                        put("artist_name", "Metro Boomin")
                                        put("artist_uri", "spotify:artist:$first")
                                        put("artist_name:1", "Travis Scott")
                                        put("artist_uri:1", "spotify:artist:$second")
                                        put("image_url", "https://i.scdn.co/image/fixture")
                                        put("duration", "194000")
                                    },
                                )
                            },
                        )
                        put(
                            "next_tracks",
                            buildJsonArray {
                                add(track(second))
                                add(buildJsonObject { put("uri", "spotify:meta:page:1") })
                                add(buildJsonObject { put("uri", "spotify:delimiter") })
                            },
                        )
                    },
                )
            }
        assertTrue(SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(clusterWithMarkers, first))
        val cached = assertNotNull(SpotifyCanvasClient.cachedWebPlayerQueue(first))
        assertEquals(listOf(second), cached.map { it.id.substringAfterLast(':') })
        val currentAsSong =
            SpotifyCanvasClient.cacheSpotifyConnectClusterQueue(
                buildJsonObject {
                    put(
                        "player_state",
                        buildJsonObject {
                            put("track", track(second))
                            put("next_tracks", buildJsonArray { add(clusterWithMarkers.getValue("player_state").jsonObject.getValue("track")) })
                        },
                    )
                },
                second,
            )
        assertTrue(currentAsSong)
        val multi = assertNotNull(SpotifyCanvasClient.cachedWebPlayerQueue(second)).single()
        assertEquals(listOf("Metro Boomin", "Travis Scott"), multi.artists.map { it.name })
        SpotifyCanvasClient.resetAccountState()
    }

    @Test fun homeFeedParserExtractsTransformedLabelAndAttributeArtwork() {
        val home =
            Json.parseToJsonElement(
                """
                {
                  "data": {
                    "home": {
                      "sectionContainer": {
                        "sections": {
                          "items": [
                            {
                              "data": {
                                "__typename": "HomeGenericSectionData",
                                "title": { "transformedLabel": "Popular radio" }
                              },
                              "sectionItems": {
                                "items": [
                                  {
                                    "data": { "__typename": "HomeRecsItemData" },
                                    "content": {
                                      "__typename": "PlaylistResponseWrapper",
                                      "data": {
                                        "__typename": "Playlist",
                                        "uri": "spotify:playlist:$first",
                                        "name": "Daily Mix",
                                        "attributes": [
                                          { "key": "image_url", "value": "https://pickasso.spotifycdn.com/image/fixture" }
                                        ]
                                      }
                                    }
                                  }
                                ]
                              }
                            }
                          ]
                        }
                      }
                    }
                  }
                }
                """.trimIndent(),
            ).jsonObject
        val shelves = SpotifyHomeFeedParser.parse(home).shelves()
        assertEquals(1, shelves.size)
        assertEquals("Popular radio", shelves.single().title)
        val pl = assertNotNull(shelves.single().items.single().playlist)
        assertEquals("spotify:playlist:$first", pl.id)
        assertEquals("https://pickasso.spotifycdn.com/image/fixture", pl.artwork)
    }

    @Test fun dealerCommandQueueCancelsWaitersAndDrainsStaleCommands() = runBlocking {
        val queue = SpotifyCanvasClient.SpotifyDealerCommandQueue()
        val waiter1 = queue.nextCommand()
        waiter1.cancel()
        queue.cancelWaiter(waiter1)
        val cmd1 = buildJsonObject { put("id", "cmd1") }
        queue.offer(cmd1)
        assertEquals("cmd1", assertNotNull(queue.nextCommand().await())["id"]?.jsonPrimitive?.content)

        queue.offer(buildJsonObject { put("id", "stale1") })
        queue.offer(buildJsonObject { put("id", "stale2") })
        queue.drain()
        val cmd3 = buildJsonObject { put("id", "cmd3") }
        queue.offer(cmd3)
        assertEquals("cmd3", assertNotNull(queue.nextCommand().await())["id"]?.jsonPrimitive?.content)
        queue.close()
    }

    @Test fun listeningHistoryManagerDebouncesRapidSkipsWithoutFinalizingUnstartedTracks() = runBlocking {
        val scope = CoroutineScope(Dispatchers.Default + SupervisorJob())
        var cookieReads = 0
        val manager =
            SpotifyListeningHistoryManager(
                scope = scope,
                cookieProvider = {
                    cookieReads++
                    delay(25)
                    null
                },
                startDebounceMs = 50L,
            )
        try {
            repeat(10) { idx ->
                val trackId = (idx + 1).toString().padStart(22, '0')
                manager.onSongStart(
                    metadata = MediaMetadata("spotify:track:$trackId", "Track $idx", artists = listOf(Artist("Artist")), duration = 180),
                    duration = 180_000L,
                    newOccurrence = true,
                )
                delay(5)
            }
            delay(150)
            // First track started before rapidSkip triggered, then only the settled final track ran after debounce.
            assertTrue(cookieReads <= 3, "Expected coalesced cookie reads during rapid skip burst, got $cookieReads")
            manager.onSongStop()
        } finally {
            manager.destroy()
            scope.cancel()
        }
    }

    @Test fun homeFeedParserStructuresMobileShortcutsAndLayouts() {
        val idA = "1111111111111111111111"
        val idB = "2222222222222222222222"
        val idC = "3333333333333333333333"
        val idD = "4444444444444444444444"
        fun playlistJson(id: String, name: String) =
            """
            {
              "data": { "__typename": "HomeRecsItemData" },
              "content": {
                "__typename": "PlaylistResponseWrapper",
                "data": {
                  "__typename": "Playlist",
                  "uri": "spotify:playlist:$id",
                  "name": "$name",
                  "attributes": [{ "key": "image_url", "value": "https://i.scdn.co/image/$id" }]
                }
              }
            }
            """.trimIndent()
        fun trackJson(id: String, name: String) =
            """
            {
              "content": {
                "__typename": "TrackResponseWrapper",
                "data": {
                  "__typename": "Track",
                  "uri": "spotify:track:$id",
                  "name": "$name",
                  "trackDuration": { "totalMilliseconds": 180000 },
                  "artists": { "items": [{ "profile": { "name": "Artist" }, "uri": "spotify:artist:$idB" }] },
                  "albumOfTrack": { "uri": "spotify:album:$idB", "name": "Album", "coverArt": { "sources": [{ "url": "https://i.scdn.co/image/$id", "width": 640 }] } }
                }
              }
            }
            """.trimIndent()

        val home =
            Json.parseToJsonElement(
                """
                {
                  "data": {
                    "home": {
                      "greeting": { "transformedLabel": "Good afternoon" },
                      "sectionContainer": {
                        "sections": {
                          "items": [
                            {
                              "data": { "__typename": "HomeShortsSectionData" },
                              "sectionItems": { "items": [${playlistJson(idA, "Liked Mix")}, ${playlistJson(idB, "Focus")}] }
                            },
                            {
                              "data": { "__typename": "HomeGenericSectionData", "title": { "transformedLabel": "Chill" } },
                              "sectionItems": { "items": [${playlistJson(idC, "Chill Vibes")}, ${playlistJson(idD, "Sunday")}] }
                            },
                            {
                              "data": { "__typename": "HomeGenericSectionData", "title": { "transformedLabel": "To get you started" } },
                              "sectionItems": { "items": [${playlistJson(idA, "Liked Mix")}] }
                            },
                            {
                              "data": { "__typename": "HomeGenericSectionData", "title": { "transformedLabel": "Popular radio" } },
                              "sectionItems": { "items": [${playlistJson(idC, "Radio One")}, ${playlistJson(idD, "Radio Two")}] }
                            },
                            {
                              "data": { "__typename": "HomeGenericSectionData", "title": { "transformedLabel": "More like Focus" } },
                              "sectionItems": { "items": [${playlistJson(idB, "Deep Focus")}, ${playlistJson(idD, "Ambient")}] }
                            },
                            {
                              "data": { "__typename": "HomeGenericSectionData", "title": { "transformedLabel": "Heavy rotation tracks" } },
                              "sectionItems": { "items": [${trackJson(idA, "T1")}, ${trackJson(idB, "T2")}, ${trackJson(idC, "T3")}, ${trackJson(idD, "T4")}] }
                            },
                            {
                              "data": { "__typename": "HomeRecentlyPlayedSectionData", "title": { "transformedLabel": "Recently played" } },
                              "sectionItems": { "items": [${playlistJson(idB, "Focus")}, ${playlistJson(idC, "Last")}] }
                            }
                          ]
                        }
                      }
                    }
                  }
                }
                """.trimIndent(),
            ).jsonObject

        val shelves = SpotifyHomeFeedParser.parse(home).shelves()
        assertEquals(
            listOf(
                "Good afternoon" to HomeLayout.ROWS_GRID,
                "Recently played" to HomeLayout.CARDS,
                "More like Focus" to HomeLayout.CARDS,
                "Heavy rotation tracks" to HomeLayout.ROWS_GRID,
                "Popular radio" to HomeLayout.CARDS,
                "Chill" to HomeLayout.CARDS,
            ),
            shelves.map { it.title to it.layout },
        )
        assertTrue(shelves.first().items.size in 4..8)
    }

    @Test fun externalPlaylistCompletionAcceptsGenuineThirtySongAndCompletePages() = with(SpotifyCanvasClient) {
        val sampleSongs = (1..30).map { index ->
            SongItem(
                id = "spotify:track:${index.toString().padStart(22, '0')}",
                title = "Track $index",
                artists = listOf(Artist("Artist")),
                thumbnail = "https://i.scdn.co/image/cover",
            )
        }
        val genuineThirty = ExternalPlaylistPage(
            playlist = PlaylistItem("spotify:playlist:$first", "30 Songs", null, "30 songs", null),
            songs = sampleSongs,
            complete = false,
        )
        assertFalse(genuineThirty.isSuspiciousThirtySongSpotifyPlaylistPage())
        assertTrue(genuineThirty.isCompleteSpotifyPlaylistPage())

        val partialThirtyOfHundred = ExternalPlaylistPage(
            playlist = PlaylistItem("spotify:playlist:$first", "Big Playlist", null, "100 songs", null),
            songs = sampleSongs,
            complete = false,
        )
        assertTrue(partialThirtyOfHundred.isSuspiciousThirtySongSpotifyPlaylistPage())
        assertFalse(partialThirtyOfHundred.isCompleteSpotifyPlaylistPage())

        val completeWithSkippedUnavailable = ExternalPlaylistPage(
            playlist = PlaylistItem("spotify:playlist:$first", "Huge Playlist", null, "5295 songs", null),
            songs = sampleSongs,
            complete = true,
        )
        assertFalse(completeWithSkippedUnavailable.isSuspiciousThirtySongSpotifyPlaylistPage())
        assertTrue(completeWithSkippedUnavailable.isCompleteSpotifyPlaylistPage())
    }

    @Test fun catalogImplementsRecommendationProviderAndGeneratedQueueAllowsConnectSync() = runBlocking {
        val contextType = PluginContext::class.java
        val context = contextType.cast(
            Proxy.newProxyInstance(contextType.classLoader, arrayOf(contextType)) { _, method, _ ->
                error("Unexpected host call while signed out: ${method.name}")
            },
        )
        val catalog = SpotifyCatalog(SpotifyPlugin(), context)
        assertTrue(catalog is RecommendationProvider)
        val signedOutResult = catalog.recommendations(RecommendationRequest(TrackIdentity("spotify:track:$first")))
        assertTrue(signedOutResult.tracks.isEmpty())

        val current = Track("metrofuse:metrofuse.spotify:spotify:track:$first", "Current", "Artist", "Album", 180_000)
        val rec1 = Track("metrofuse:metrofuse.spotify:spotify:track:$second", "Rec 1", "Artist", "Album", 200_000)
        val manual = Track("metrofuse:metrofuse.spotify:spotify:track:${"3".repeat(22)}", "Manual", "Artist", "Album", 210_000)
        val generatedQueueState = PlaybackState(current, playing = true, position = 0, queue = listOf(current, rec1)).apply {
            currentIndex = 0
        }
        assertFalse(canImportSpotifyQueue(generatedQueueState, importedQueue = null))
        assertTrue(canImportSpotifyQueue(generatedQueueState, importedQueue = null, generatedTrackIds = setOf(rec1.id)))

        val manualQueueState = PlaybackState(current, playing = true, position = 0, queue = listOf(current, manual)).apply {
            currentIndex = 0
        }
        assertFalse(canImportSpotifyQueue(manualQueueState, importedQueue = null, generatedTrackIds = setOf(rec1.id)))
    }

    @Test fun connectBridgeAdblockerFiltersAdsAndBypassesAdStatesInStateMachineAndCluster() = runBlocking { with(SpotifyCanvasClient) {
        assertTrue(isBlockedSpotifyAdUrl("https://spclient.wg.spotify.com/ads/v1/targeting"))
        assertTrue(isBlockedSpotifyAdUrl("https://gew1-spclient.spotify.com/ad-logic/flash"))
        assertTrue(isBlockedSpotifyAdUrl("https://spclient.wg.spotify.com/gabo-receiver-service/v2/events"))
        assertFalse(isBlockedSpotifyAdUrl("https://gew1-spclient.spotify.com/track-playback/v1/devices"))

        val stringFlagAd = buildJsonObject {
            put("uri", "spotify:track:$first")
            put("metadata", buildJsonObject {
                put("is_advertisement", "true")
                put("ad_id", "ad-001")
            })
        }
        assertTrue(stringFlagAd.isSpotifyAdLike())

        val adPreRollMachine = buildJsonObject {
            put("state_machine_id", "sm-adblock")
            put("tracks", buildJsonArray {
                add(buildJsonObject {
                    put("uri", "spotify:ad:preroll")
                    put("type", "ad")
                    put("metadata", buildJsonObject { put("is_advertisement", "true"); put("duration", 15000) })
                })
                add(track(first))
                add(buildJsonObject {
                    put("uri", "spotify:ad:midroll")
                    put("metadata", buildJsonObject { put("ad_id", "mid-1"); put("duration", 12000) })
                })
                add(track(second))
            })
            put("states", buildJsonArray {
                add(buildJsonObject {
                    put("state_id", "ad0")
                    put("track", 0)
                    put("duration_override", 15000)
                    put("transitions", buildJsonObject {
                        put("advance", buildJsonObject { put("state_index", 1) })
                        put("show_next", buildJsonObject { put("state_index", 1) })
                    })
                })
                add(buildJsonObject {
                    put("state_id", "s1")
                    put("track", 1)
                    put("transitions", buildJsonObject { put("show_next", buildJsonObject { put("state_index", 2) }) })
                })
                add(buildJsonObject {
                    put("state_id", "ad1")
                    put("track", 2)
                    put("transitions", buildJsonObject { put("advance", buildJsonObject { put("state_index", 3) }) })
                })
                add(buildJsonObject {
                    put("state_id", "s2")
                    put("track", 3)
                    put("transitions", buildJsonObject { })
                })
            })
        }

        // Pre-roll ad state bypasses directly to target track and preserves post-ad upcoming track
        val parsed = spotifyPlaybackStateFromInternalRef(
            stateMachine = adPreRollMachine,
            internalStateRef = buildJsonObject { put("state_index", 0); put("paused", false) },
            expectedTrackId = first,
        )
        assertNotNull(parsed.playbackState)
        assertEquals("s1", parsed.playbackState?.stateId)
        assertEquals("sm-adblock", parsed.playbackState?.stateMachineId)
        assertEquals(listOf("ad0"), parsed.bypassedAds.map { it.stateId })
        assertEquals(listOf(second), cachedWebPlayerQueue(first)!!.map { it.id.substringAfterLast(':') })

        // Ad-only state_machine returns adOnlyState for immediate dismissal instead of stalling
        val adOnlyMachine = buildJsonObject {
            put("state_machine_id", "sm-only-ad")
            put("tracks", buildJsonArray {
                add(buildJsonObject {
                    put("uri", "spotify:ad:break")
                    put("metadata", buildJsonObject { put("is_advertisement", "true"); put("duration", 20000) })
                })
            })
            put("states", buildJsonArray {
                add(buildJsonObject {
                    put("state_id", "ad-only")
                    put("track", 0)
                    put("duration_override", 20000)
                })
            })
        }
        val adOnlyParsed = spotifyPlaybackStateFromInternalRef(
            stateMachine = adOnlyMachine,
            internalStateRef = buildJsonObject { put("state_index", 0) },
            expectedTrackId = first,
        )
        assertNull(adOnlyParsed.playbackState)
        assertTrue(adOnlyParsed.ignoredAd)
        assertEquals("ad-only", adOnlyParsed.adOnlyState?.stateId)
        assertEquals(20_000L, adOnlyParsed.adOnlyState?.durationMs)

        // Cluster queue strips ads in next_tracks and rejects ad current track without dropping valid queue
        val clusterWithAd = buildJsonObject {
            put("player_state", buildJsonObject {
                put("track", track(first))
                put("next_tracks", buildJsonArray {
                    add(stringFlagAd)
                    add(track(second))
                })
            })
        }
        assertTrue(cacheSpotifyConnectClusterQueue(clusterWithAd, first))
        assertEquals(listOf(second), cachedWebPlayerQueue(first)!!.map { it.id.substringAfterLast(':') })
        val adCluster = buildJsonObject { put("player_state", buildJsonObject { put("track", stringFlagAd); put("next_tracks", buildJsonArray { }) }) }
        assertFalse(cacheSpotifyConnectClusterQueue(adCluster))
        resetAccountState()
    } }
}
