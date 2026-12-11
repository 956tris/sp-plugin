package dev.metrofuse.spotify

import dev.metrofuse.api.PlaybackState
import dev.metrofuse.api.PluginContext
import dev.metrofuse.api.Track
import dev.metrofuse.api.UpcomingQueuePlayer
import dev.metrofuse.spotify.legacy.MediaMetadata
import dev.metrofuse.spotify.legacy.SpotifyCanvasClient
import dev.metrofuse.spotify.legacy.SpotifyListeningHistoryManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.abs

private val spotifyPlaylistContext =
    Regex("(?:metrofuse:[^:]+:)?(?:spotify:)?(?:(?:user:[^:]+:)?playlist:.+|playlist-format:.+|collection(?::.+)?)", RegexOption.IGNORE_CASE)
private val spotifyAlbumContext =
    Regex("(?:metrofuse:[^:]+:)?(?:spotify:)?album:.+", RegexOption.IGNORE_CASE)

internal fun isSpotifyPlaylistContext(uri: String?): Boolean = uri != null && spotifyPlaylistContext.matches(uri.trim())

internal fun isProtectedQueueContext(uri: String?): Boolean =
    isSpotifyPlaylistContext(uri) || (uri != null && spotifyAlbumContext.matches(uri.trim()))

private fun hasProtectedQueueExtras(track: Track): Boolean =
    isProtectedQueueContext(track.extras["spotify.contextUri"]) ||
        isProtectedQueueContext(track.extras["contextUri"]) ||
        isProtectedQueueContext(track.extras["queueContext"]) ||
        !track.extras["playlistId"].isNullOrBlank()

internal fun canImportSpotifyQueue(
    playback: PlaybackState,
    importedQueue: List<String>?,
    generatedTrackIds: Set<String> = emptySet(),
): Boolean {
    if (playback.track.id.isBlank() || hasProtectedQueueExtras(playback.track)) return false
    val queue = playback.queue
    if (queue.isEmpty()) return false
    val idx = playback.currentIndex
    if (idx != null) {
        if (idx !in queue.indices || queue[idx].id != playback.track.id || hasProtectedQueueExtras(queue[idx])) {
            return false
        }
    } else if (queue.none { it.id == playback.track.id }) {
        return false
    }
    if (queue.any {
            isSpotifyPlaylistContext(it.extras["spotify.contextUri"]) ||
                isSpotifyPlaylistContext(it.extras["contextUri"]) ||
                isSpotifyPlaylistContext(it.extras["queueContext"]) ||
                !it.extras["playlistId"].isNullOrBlank()
        }
    ) {
        return false
    }
    if (queue.size <= 1) return true
    if (importedQueue != null && queue.map(Track::id) == importedQueue) return true
    if (generatedTrackIds.isNotEmpty()) {
        val upcoming =
            if (idx != null) {
                queue.drop(idx + 1)
            } else {
                queue.filter { it.id != playback.track.id }
            }
        if (upcoming.isNotEmpty() && upcoming.all { it.id in generatedTrackIds }) {
            return true
        }
    }
    return false
}

internal interface HistoryActions {
    fun start(
        track: MediaMetadata,
        context: String?,
        initialPositionMs: Long = 0L,
    )

    fun state(
        playing: Boolean,
        track: MediaMetadata,
        context: String?,
    )

    fun seek(
        position: Long,
        playing: Boolean,
        track: MediaMetadata,
        context: String?,
    )

    fun stop()
}

/** Feed only real occurrence transitions and seeks to the legacy history protocol. */
internal class PlaybackHistoryObserver(
    private val actions: HistoryActions,
) {
    private var previous: PlaybackState? = null
    private var observedAt = 0L
    private var activeOccurrence: String? = null
    private var activeTrackId: String? = null
    private var activeQueueIndex: Int? = null

    fun accept(
        value: PlaybackState,
        enabled: Boolean,
        now: Long = System.currentTimeMillis(),
    ) {
        val last = previous
        val elapsed = (now - observedAt).coerceAtLeast(0)
        previous = value
        observedAt = now
        if (!enabled || value.track.id.isBlank()) {
            stop()
            return
        }
        val occurrence = value.playbackInstanceId
        val track = value.track.legacy()
        val context = value.track.extras["spotify.contextUri"]
        val trackChanged = activeTrackId != value.track.id
        val occurrenceChanged = occurrence != null && activeOccurrence != null && occurrence != activeOccurrence
        val indexChanged = occurrence == null && activeQueueIndex != null &&
            value.currentIndex != null && activeQueueIndex != value.currentIndex
        if (trackChanged || occurrenceChanged || indexChanged) {
            if (!value.playing) {
                stop()
                return
            }
            // Some host controllers omit occurrence IDs. Wait for the playback clock to
            // advance before starting a listen, and adopt a late ID on the same track.
            if (track.duration <= 0 ||
                (occurrence == null && (last == null || last.track.id != value.track.id || last.position >= value.position))
            ) {
                stop()
                return
            }
            activeTrackId = value.track.id
            activeQueueIndex = value.currentIndex
            activeOccurrence = occurrence
            actions.start(track, context, value.position.coerceAtLeast(0L))
            return
        }
        if (occurrence != null) activeOccurrence = occurrence
        if (value.currentIndex != null) activeQueueIndex = value.currentIndex
        if (last != null && last.track.id == value.track.id) {
            if (last.playing != value.playing) actions.state(value.playing, track, context)
            val expected = last.position + if (last.playing) elapsed else 0
            val stalledAtZero = last.position == 0L && value.position == 0L
            if (!stalledAtZero && abs(value.position - expected) >= 2000) {
                actions.seek(value.position, value.playing, track, context)
            }
        }
    }

    private fun stop() {
        if (activeTrackId != null) actions.stop()
        activeTrackId = null
        activeOccurrence = null
        activeQueueIndex = null
    }
}

internal class SpotifyPlaybackHistory(
    private val context: PluginContext,
    private val cookie: String,
    private val currentCookie: () -> String?,
) {
    private val accountScope = CoroutineScope(context.scope.coroutineContext + SupervisorJob(context.scope.coroutineContext[Job]))
    private var protocolScope: CoroutineScope? = null
    private var manager: SpotifyListeningHistoryManager? = null
    private var observer: PlaybackHistoryObserver? = null
    private val queueMutex = Mutex()
    @Volatile
    private var importedQueue: List<String>? = null
    private val generatedTrackLock = Any()
    private val generatedQueueTrackIds = LinkedHashSet<String>()

    fun noteGeneratedQueueTracks(trackIds: Collection<String>) {
        if (trackIds.isEmpty()) return
        synchronized(generatedTrackLock) {
            for (id in trackIds) {
                if (id.isNotBlank()) {
                    generatedQueueTrackIds.remove(id)
                    generatedQueueTrackIds.add(id)
                }
            }
            while (generatedQueueTrackIds.size > 500) {
                val iterator = generatedQueueTrackIds.iterator()
                if (!iterator.hasNext()) break
                iterator.next()
                iterator.remove()
            }
        }
    }

    private fun generatedTrackSnapshot(): Set<String> =
        synchronized(generatedTrackLock) {
            if (generatedQueueTrackIds.isEmpty()) emptySet() else generatedQueueTrackIds.toSet()
        }

    init {
        SpotifyCanvasClient.setClusterUpdateListener { trackId ->
            accountScope.launch {
                val snapshot = context.player.state.value
                val legacy = snapshot.track.legacy()
                val directId = legacy.id.substringAfterLast(':')
                val cachedId = SpotifyCanvasClient.cachedTrackUriFor(legacy)?.substringAfterLast(':')
                if (queueSyncEnabled() && (directId == trackId || cachedId == trackId)) {
                    synchronizeQueue(snapshot, refresh = false)
                }
            }
        }
        accountScope.launch {
            var lastTrackChangeAtMs = 0L
            combine(context.player.state, context.settings.values) { playback, settings ->
                if (!canImportSpotifyQueue(playback, importedQueue, generatedTrackSnapshot()) && playback.track.id.isNotBlank()) {
                    importedQueue = null
                }
                Triple(playback.track.id, playback.playbackInstanceId, settings["queueSyncEnabled"]?.jsonPrimitive?.booleanOrNull == true)
            }.distinctUntilChanged().collectLatest { (_, _, enabled) ->
                if (enabled) {
                    val now = System.currentTimeMillis()
                    val rapidSkip = lastTrackChangeAtMs > 0L && now - lastTrackChangeAtMs < 1_500L
                    lastTrackChangeAtMs = now
                    if (rapidSkip) delay(400L)
                    var misses = 0
                    while (currentCookie() === cookie) {
                        val synced = synchronizeQueue(context.player.state.value, refresh = true)
                        if (synced) {
                            misses = 0
                            delay(15_000)
                        } else {
                            misses++
                            delay(if (misses <= 3) 3_000 else 15_000)
                        }
                    }
                }
            }
        }
        accountScope.launch {
            combine(context.player.state, context.settings.values) { playback, settings ->
                playback to (settings["historyEnabled"]?.jsonPrimitive?.booleanOrNull == true)
            }.collect { (playback, enabled) ->
                if (!enabled || currentCookie() !== cookie) {
                    val wasActive = manager != null
                    stopProtocol()
                    if (wasActive &&
                        context.settings.values.value["queueSyncEnabled"]
                            ?.jsonPrimitive
                            ?.booleanOrNull != true
                    ) {
                        SpotifyCanvasClient.stopWebPlayerHistory()
                    }
                } else {
                    if (manager == null) startProtocol()
                    observer?.accept(playback, true)
                }
            }
        }
    }

    private fun startProtocol() {
        val scope =
            CoroutineScope(accountScope.coroutineContext + SupervisorJob(accountScope.coroutineContext[Job])).also {
                protocolScope =
                    it
            }
        val history =
            SpotifyListeningHistoryManager(scope, {
                cookie.takeIf {
                    currentCookie() === cookie &&
                        context.settings.values.value["historyEnabled"]
                            ?.jsonPrimitive
                            ?.booleanOrNull == true
                }
            }, onSpotifyAutoplayQueueReady = { metadata ->
                scope.launch {
                    val value = context.player.state.value
                    if (value.track.legacy().id == metadata.id) {
                        synchronizeQueue(value, refresh = false)
                        delay(1_500)
                        val latest = context.player.state.value
                        if (latest.track.legacy().id == metadata.id) {
                            synchronizeQueue(latest, refresh = true)
                        }
                    }
                }
            }).also { manager = it }
        observer =
            PlaybackHistoryObserver(
                object : HistoryActions {
                    override fun start(
                        track: MediaMetadata,
                        context: String?,
                        initialPositionMs: Long,
                    ) = history.onSongStart(track, playbackContextUri = context, newOccurrence = true, initialPositionMs = initialPositionMs)

                    override fun state(
                        playing: Boolean,
                        track: MediaMetadata,
                        context: String?,
                    ) = history.onPlayerStateChanged(playing, track, playbackContextUri = context)

                    override fun seek(
                        position: Long,
                        playing: Boolean,
                        track: MediaMetadata,
                        context: String?,
                    ) = history.onSeek(position, playing, track, playbackContextUri = context)

                    override fun stop() = history.onSongStop()
                },
            )
    }

    private suspend fun synchronizeQueue(
        snapshot: PlaybackState,
        refresh: Boolean = true,
    ): Boolean = queueMutex.withLock {
        val player = context.player as? UpcomingQueuePlayer ?: return@withLock false
        if ("replaceUpcomingQueue" !in player.capabilities || !queueSyncEnabled() || snapshot.track.id.isBlank()) {
            return@withLock false
        }
        if (!canImportSpotifyQueue(snapshot, importedQueue, generatedTrackSnapshot())) {
            importedQueue = null
            return@withLock false
        }
        val tracks =
            try {
                SpotifyCanvasClient.resolveWebPlayerQueue(snapshot.track.legacy(), cookie, refresh = refresh)
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: Exception) {
                null
            } ?: return@withLock false
        val value = context.player.state.value
        if (!queueSyncEnabled() || value.playbackInstanceId != snapshot.playbackInstanceId ||
            value.track.id != snapshot.track.id || value.currentIndex != snapshot.currentIndex
        ) return@withLock false
        if (!canImportSpotifyQueue(value, importedQueue, generatedTrackSnapshot())) {
            importedQueue = null
            return@withLock false
        }
        val current = value.currentIndex ?: return@withLock false
        val upcoming = tracks.map { it.track().owned() }
        val ids = upcoming.map(Track::id)
        if (value.queue.drop(current + 1).map(Track::id) != ids) {
            player.replaceUpcomingQueue(upcoming)
            importedQueue = value.queue.take(current + 1).map(Track::id) + ids
        }
        true
    }

    private fun queueSyncEnabled(): Boolean =
        currentCookie() === cookie && context.settings.values.value["queueSyncEnabled"]
            ?.jsonPrimitive
            ?.booleanOrNull == true

    private fun stopProtocol() {
        manager?.destroy()
        manager = null
        observer = null
        protocolScope?.cancel()
        protocolScope = null
    }

    fun close() {
        stopProtocol()
        synchronized(generatedTrackLock) {
            generatedQueueTrackIds.clear()
        }
        accountScope.cancel()
    }
}

internal fun Track.owned(): Track =
    copy(
        id = "metrofuse:metrofuse.spotify:$id",
        extras =
            extras + mapOf("pluginOwner" to "metrofuse.spotify", "providerTrackId" to id),
    )
