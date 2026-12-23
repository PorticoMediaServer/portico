@file:OptIn(UnstableApi::class)

package tv.getportico.portico.native

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Music and audiobooks in the system: the lock screen, the media notification, a headset, a watch,
 * a car. The Android counterpart of the Now Playing and remote-command half of
 * `Native/PorticoListeningOwner.m`.
 *
 * The system talks to a player that plays nothing. It shows what its [Source] reports and turns
 * every press into that source's ordinary intent, so the timeline, the lease and the queue have one
 * author whether a press comes from the app, the lock screen or a steering wheel. The source is the
 * native listening owner while it holds a session, and otherwise the sound JavaScript is playing
 * and has described ([PorticoSystemMedia]).
 */
internal object PorticoListeningSession {
  /** What the system is shown, and where its presses go. */
  internal interface Source {
    fun systemState(): PorticoListeningOwner.SystemState?
    fun remote(action: String, value: Double?)
  }

  private var owner: PorticoListeningOwner? = null
  private var described: Source? = null
  private val source: Source? get() = owner?.takeIf { it.systemState() != null } ?: described
  private var facade: Facade? = null
  private var connection: ListenableFuture<MediaController>? = null
  private var lastState: PorticoListeningOwner.SystemState? = null
  private var lastPublishedAtMs: Long = 0L
  private const val CONNECT_RETRY_MS = 5_000L
  /** The owner reports twice a second while it plays; a refused connection waits this long between tries. */
  private var connectAfterMs = 0L
  private val main = Handler(Looper.getMainLooper())

  /** Opens the controller that starts the service. */
  internal var connect: (Context) -> ListenableFuture<MediaController> = { context ->
    MediaController.Builder(context, SessionToken(context, ComponentName(context, PorticoListeningService::class.java))).buildAsync()
  }

  private fun failed(future: ListenableFuture<MediaController>): Boolean =
      try { Futures.getDone(future); false } catch (_: Exception) { true }

  fun attach(context: Context, owner: PorticoListeningOwner) {
    this.owner = owner
    resetDedupeState()
    owner.onSystemChange = { changed(context) }
  }

  fun detach(context: Context, owner: PorticoListeningOwner) {
    if (this.owner !== owner) return
    this.owner = null
    changed(context)
  }

  /** Sound that JavaScript plays and describes takes the session, unless the listening owner has it. */
  fun describe(context: Context, source: Source) {
    described = source
    changed(context)
  }

  fun withdraw(context: Context, source: Source) {
    if (described !== source) return
    described = null
    changed(context)
  }

  /** What [describe]d sound reports may have changed. */
  fun refresh(context: Context) = changed(context)

  /** The player the service's media session is built on. */
  fun player(): Player = facade ?: Facade(Looper.getMainLooper()).also { facade = it }

  private fun resetDedupeState() {
    lastState = null
    lastPublishedAtMs = 0L
  }

  /**
   * MediaSession interpolates elapsed playback position from (state, position, rate, updateTime).
   * Only push a new MediaSession state on real transitions (item/metadata/artwork/command changes,
   * play/pause/buffering/ended/rate changes, or seeks/discontinuities) instead of every 500 ms tick.
   */
  internal fun shouldPublishState(
    previous: PorticoListeningOwner.SystemState?,
    next: PorticoListeningOwner.SystemState?,
    elapsedSincePreviousMs: Long,
  ): Boolean {
    if (previous == null || next == null) return previous !== next
    if (previous.sessionId != next.sessionId ||
        previous.title != next.title ||
        previous.artist != next.artist ||
        previous.album != next.album ||
        previous.durationMs != next.durationMs ||
        previous.playing != next.playing ||
        previous.buffering != next.buffering ||
        previous.ended != next.ended ||
        Math.abs(previous.rate - next.rate) > 0.0001f ||
        previous.queue != next.queue ||
        previous.canNext != next.canNext ||
        previous.canPrevious != next.canPrevious ||
        previous.adjustableRate != next.adjustableRate ||
        previous.spoken != next.spoken ||
        previous.skipBackMs != next.skipBackMs ||
        previous.skipForwardMs != next.skipForwardMs) {
      return true
    }
    val prevArt = previous.artwork
    val nextArt = next.artwork
    if (prevArt !== nextArt && (prevArt == null || nextArt == null || !prevArt.contentEquals(nextArt))) {
      return true
    }
    val moving = next.playing && !next.buffering && !next.ended
    if (moving) {
      val expectedMs = previous.positionMs + Math.round(elapsedSincePreviousMs.coerceAtLeast(0L) * previous.rate.toDouble())
      return Math.abs(next.positionMs - expectedMs) >= 1500L
    }
    return Math.abs(next.positionMs - previous.positionMs) >= 500L
  }

  private fun changed(context: Context) {
    val state = source?.systemState()
    val active = state != null
    val nowMs = SystemClock.elapsedRealtime()
    val needsRefresh = shouldPublishState(lastState, state, nowMs - lastPublishedAtMs)
    if (active && connection == null && nowMs >= connectAfterMs) {
      // Connecting a controller starts the service; the service then keeps itself in the
      // foreground for as long as something plays, which is what keeps music going with the
      // screen off and the app out of sight.
      val opened = try { connect(context) } catch (_: Exception) { null }
      connection = opened
      // A connection the service refused (another app had bound it before anything was playing)
      // is given up, so the owner's next report asks again.
      opened?.addListener({
        if (connection === opened && failed(opened)) {
          connection = null
          connectAfterMs = SystemClock.elapsedRealtime() + CONNECT_RETRY_MS
        }
      }, main::post)
    }
    if (needsRefresh) {
      lastState = state
      lastPublishedAtMs = nowMs
      facade?.refresh()
    }
    if (!active) {
      resetDedupeState()
      connection?.let { MediaController.releaseFuture(it) }
      connection = null
      connectAfterMs = 0L
    }
  }

  private class Facade(looper: Looper) : SimpleBasePlayer(looper) {
    fun refresh() = invalidateState()

    override fun getState(): State {
      val state = source?.systemState() ?: return State.Builder().setAvailableCommands(Player.Commands.EMPTY).setPlaybackState(Player.STATE_IDLE).build()
      val commands = Player.Commands.Builder().addAll(
          Player.COMMAND_PLAY_PAUSE, Player.COMMAND_STOP, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD,
          Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA, Player.COMMAND_GET_TIMELINE)
      if (state.adjustableRate) commands.add(Player.COMMAND_SET_SPEED_AND_PITCH)
      if (state.canNext) commands.addAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
      if (state.canPrevious) commands.addAll(Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
      val metadata = MediaMetadata.Builder().setTitle(state.title).setArtist(state.artist).setAlbumTitle(state.album)
          .setMediaType(if (state.spoken) MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER else MediaMetadata.MEDIA_TYPE_MUSIC)
      state.artwork?.let { metadata.setArtworkData(it, MediaMetadata.PICTURE_TYPE_FRONT_COVER) }
      val described = metadata.build()
      val current = MediaItemData.Builder(state.sessionId)
          .setMediaItem(MediaItem.Builder().setMediaId(state.sessionId).setMediaMetadata(described).build())
          .setMediaMetadata(described)
          .setDurationUs(if (state.durationMs > 0) state.durationMs * 1000 else C.TIME_UNSET)
          .setIsSeekable(true)
          .build()
      // The system only offers Next and Previous when the playlist has neighbours: the queue is
      // the server's, so the neighbours here are stand-ins and a press is the owner's "next".
      val playlist = listOfNotNull(if (state.canPrevious) neighbour("portico.previous") else null, current, if (state.canNext) neighbour("portico.next") else null)
      val moving = state.playing && !state.buffering && !state.ended
      return State.Builder()
          .setAvailableCommands(commands.build())
          .setPlayWhenReady(state.playing, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
          .setPlaybackState(if (state.ended) Player.STATE_ENDED else if (state.buffering) Player.STATE_BUFFERING else Player.STATE_READY)
          .setPlaylist(playlist)
          .setCurrentMediaItemIndex(if (state.canPrevious) 1 else 0)
          .setContentPositionMs(if (moving) PositionSupplier.getExtrapolating(state.positionMs, state.rate) else PositionSupplier.getConstant(state.positionMs))
          .setPlaybackParameters(PlaybackParameters(state.rate))
          .setSeekBackIncrementMs(state.skipBackMs)
          .setSeekForwardIncrementMs(state.skipForwardMs)
          .build()
    }

    private fun neighbour(id: String): MediaItemData =
        MediaItemData.Builder(id).setMediaItem(MediaItem.Builder().setMediaId(id).build()).setIsPlaceholder(true).build()

    private fun done(): ListenableFuture<*> = Futures.immediateVoidFuture()

    override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
      source?.remote(if (playWhenReady) "resume" else "pause", null)
      return done()
    }

    override fun handlePrepare(): ListenableFuture<*> = done()

    override fun handleStop(): ListenableFuture<*> {
      source?.remote("stop", null)
      return done()
    }

    override fun handleRelease(): ListenableFuture<*> = done()

    override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
      val current = if (source?.systemState()?.canPrevious == true) 1 else 0
      when {
        seekCommand == Player.COMMAND_SEEK_TO_NEXT || seekCommand == Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM || mediaItemIndex > current -> source?.remote("next", null)
        seekCommand == Player.COMMAND_SEEK_TO_PREVIOUS || seekCommand == Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM || mediaItemIndex < current -> source?.remote("previous", null)
        positionMs != C.TIME_UNSET -> source?.remote("seek", positionMs / 1000.0)
      }
      return done()
    }

    override fun handleSetPlaybackParameters(playbackParameters: PlaybackParameters): ListenableFuture<*> {
      source?.remote("rate", playbackParameters.speed.toDouble())
      return done()
    }
  }
}

/**
 * The service the system binds to for Portico's music and audiobooks. It holds the media session
 * and, while something plays, the foreground notification.
 */
class PorticoListeningService : MediaSessionService() {
  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    listeningSession()
  }

  /**
   * The session, made once there is a listening owner to speak for. The system or another app can
   * bind this service before anything has played, and the same instance then serves the owner that
   * comes later. After the process was killed there is no owner and nothing to resume.
   */
  private fun listeningSession(): MediaSession? {
    session?.let { return it }
    if (PorticoListeningOwner.shared == null) return null
    val builder = MediaSession.Builder(this, PorticoListeningSession.player())
        .setId("portico.listening")
        .setPeriodicPositionUpdateEnabled(false)
    packageManager.getLaunchIntentForPackage(packageName)?.let { open ->
      builder.setSessionActivity(PendingIntent.getActivity(this, 0, open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
    }
    return (try { builder.build() } catch (_: Exception) { null }).also { session = it }
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = listeningSession()

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val result = super.onStartCommand(intent, flags, startId)
    if (listeningSession() == null) stopSelf()
    return result
  }

  override fun onDestroy() {
    session?.release()
    session = null
    super.onDestroy()
  }
}
