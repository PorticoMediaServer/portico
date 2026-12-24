package tv.getportico.portico.native

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/**
 * `NativeModules.PorticoSystemMedia`: what JavaScript plays, in the system — the media session that
 * headset buttons, a television remote's transport keys, Bluetooth and other controllers talk to,
 * audio interruptions, and headphones being unplugged. A video has a session of its own, which ends
 * with it. Music and audiobooks (`kind` is `music` or `audiobook`) use the listening session, whose
 * service shows the media notification and keeps the app running while they play out of sight.
 *
 * Native never drives the player. Every press and every interruption arrives in JavaScript as a
 * `PorticoSystemMediaCommand`, which the player turns into its ordinary intent, so Watch
 * Together's rules and progress reporting stay in one place.
 */
class PorticoSystemMedia(context: ReactApplicationContext) : PorticoEventModule(context) {
  internal interface SessionHandle {
    val player: Player
    fun release()
  }

  private val main = Handler(Looper.getMainLooper())
  @Volatile private var invalidated = false
  private var session: SessionHandle? = null
  private var wrapped: Player? = null
  private var info: Map<String, Any?>? = null
  private var artwork: ByteArray? = null
  private var artworkCall: Call? = null
  private var noisy: BroadcastReceiver? = null
  /**
   * The system took the audio for a moment while this video was playing. JavaScript answers the
   * pause that is sent then by pausing the player, so `playWhenReady` no longer tells a film the
   * call stopped from one the viewer had paused. Main thread only.
   */
  private var interruptedWhilePlaying = false
  /** The listening session shows what is described here. */
  private var listening = false
  /**
   * A track has ended out of sight and JavaScript is choosing the next. The session is kept, because
   * a service that left the foreground there may not come back to it until the app is opened again.
   */
  private var betweenTracks = false
  private val endBetweenTracks = Runnable { if (betweenTracks) { betweenTracks = false; info = null; artwork = null; close() } }
  private val background = PorticoBackgroundScript(context)
  private val visibility: (Boolean) -> Unit = { visible ->
    if (visible) endBetweenTracks.run()
    background.visibilityChanged()
  }
  internal var sendCommand: (Map<String, Any?>) -> Unit = { emit("PorticoSystemMediaCommand", Arguments.makeNativeMap(it)) }
  internal var playerProvider: () -> Player? = { defaultActivePlayer() }
  internal var sessionFactory: (Context, Player, String) -> SessionHandle = { ctx, player, id ->
    val built = buildMediaSession(ctx, player, id)
    object : SessionHandle {
      override val player: Player get() = built.player
      override fun release() = built.release()
    }
  }

  /**
   * Disables Media3's periodic position-update broadcasts on the legacy MediaSession bridge.
   * System controllers extrapolate elapsed time from `(state, position, speed, updateTime)`, and
   * real state changes (play/pause/seek/buffering/rate/metadata) still notify immediately.
   */
  @OptIn(UnstableApi::class)
  internal fun buildMediaSession(ctx: Context, player: Player, id: String): MediaSession =
      MediaSession.Builder(ctx, player)
          .setId(id)
          .setPeriodicPositionUpdateEnabled(false)
          .build()
  /** The player that has the video changed (a lease taken or given up). */
  internal val reattach: () -> Unit = { main.post { if (!invalidated && info != null && (listening || activePlayer() !== wrapped)) publish() } }

  init {
    current = this
    main.post { if (!invalidated) PorticoAppVisibility.listeners.add(visibility) }
  }

  override fun getName(): String = "PorticoSystemMedia"

  @ReactMethod fun addListener(eventName: String) {}

  @ReactMethod fun removeListeners(count: Double) {}

  override fun invalidate() {
    invalidated = true
    if (current === this) current = null
    val teardown = {
      PorticoAppVisibility.listeners.remove(visibility)
      main.removeCallbacks(endBetweenTracks)
      betweenTracks = false
      info = null
      artwork = null
      close()
      if (current === this) current = null
    }
    if (Looper.myLooper() == Looper.getMainLooper()) teardown() else main.post(teardown)
    super.invalidate()
  }

  @ReactMethod
  fun setVideo(video: ReadableMap?) {
    if (invalidated) return
    val value = video?.toHashMap()
    setVideoMap(value)
  }

  internal fun setVideoMap(value: Map<String, Any?>?) {
    if (invalidated) return
    main.post {
      if (invalidated) return@post
      val previous = info
      main.removeCallbacks(endBetweenTracks)
      betweenTracks = false
      info = value
      PorticoPlaybackController.shared?.spokenAudio = value?.get("kind") == "audiobook"
      if (previous?.get("itemId") != value?.get("itemId") || previous?.get("sourceToken") != value?.get("sourceToken")) interruptedWhilePlaying = false
      if (previous?.get("itemId") != value?.get("itemId") || previous?.get("posterPath") != value?.get("posterPath")) loadArtwork()
      publish()
    }
  }

  @ReactMethod
  fun clear() {
    main.post {
      main.removeCallbacks(endBetweenTracks)
      if (listening && !PorticoAppVisibility.visible && PorticoPlaybackController.shared?.lease != null) {
        betweenTracks = true
        background.needed()
        main.postDelayed(endBetweenTracks, PorticoBackgroundScript.GRACE_MS)
        PorticoListeningSession.refresh(reactApplicationContext)
      } else {
        betweenTracks = false
        info = null
        artwork = null
        close()
      }
    }
  }

  /** What the listening session shows, and what its buttons ask of JavaScript. */
  private val sound = object : PorticoListeningSession.Source {
    override fun systemState(): PorticoListeningOwner.SystemState? {
      val item = info ?: return null
      val player = wrapped ?: return null
      val controller = PorticoPlaybackController.shared
      val playing = betweenTracks || controller?.paused == false
      val ended = !betweenTracks && player.playbackState == Player.STATE_ENDED
      val seconds = { name: String, fallback: Double -> PorticoPlaybackController.number(item[name]) ?: fallback }
      val duration = seconds("durationSeconds", 0.0).takeIf { it > 0 } ?: player.duration.takeIf { it != C.TIME_UNSET }?.let { it / 1000.0 } ?: 0.0
      val position = controller?.sourcePosition()?.takeIf { it.isFinite() && it >= 0 } ?: 0.0
      return PorticoListeningOwner.SystemState(
          sessionId = item["itemId"] as? String ?: return null, title = item["title"] as? String ?: "", artist = item["subtitle"] as? String ?: "",
          album = item["album"] as? String ?: "", artwork = artwork, durationMs = Math.round(duration * 1000), positionMs = Math.round(position * 1000),
          playing = playing, buffering = playing && !ended && player.playbackState != Player.STATE_READY, ended = ended,
          rate = player.playbackParameters.speed, queue = false, skipBackMs = Math.round(seconds("skipBackSeconds", 10.0) * 1000),
          skipForwardMs = Math.round(seconds("skipForwardSeconds", 30.0) * 1000), canNext = item["canNext"] == true,
          canPrevious = item["canPrevious"] == true, adjustableRate = false, spoken = item["kind"] == "audiobook")
    }

    override fun remote(action: String, value: Double?) {
      // The press may need the server (Next), and the app may be out of sight.
      background.needed()
      when (action) {
        "resume" -> command("play", "remote")
        // The viewer's own pause outlasts whatever has the audio now.
        "pause", "stop" -> { interruptedWhilePlaying = false; command("pause", "remote") }
        "next", "previous" -> command(action, "remote")
        "seek" -> if (value != null) command("seek", "remote", mapOf("positionSeconds" to value))
      }
    }
  }

  private fun refreshSound() {
    if (!listening) return
    val sounding = wrapped?.isPlaying == true
    background.playing(sounding)
    // Buffering, or ended with the next track still to be chosen.
    if (!sounding && PorticoPlaybackController.shared?.paused == false) background.needed()
    PorticoListeningSession.refresh(reactApplicationContext)
  }

  /** Android plays where the system sends audio; there is no external video route to name here. */
  @ReactMethod
  fun currentRoute(promise: Promise) {
    promise.resolve(Arguments.createMap().apply { putBoolean("external", false); putString("kind", "none"); putString("name", "") })
  }

  private fun command(name: String, reason: String, extra: Map<String, Any?> = emptyMap()) {
    if (invalidated) return
    val item = info?.get("itemId") as? String ?: return
    val body = HashMap<String, Any?>(extra)
    body["command"] = name
    body["itemId"] = item
    // A command belongs to the exact published source, even when a replacement
    // plays the same item. JavaScript refuses a token from an older fence/lease.
    (info?.get("sourceToken") as? String)?.let { body["sourceToken"] = it }
    body["reason"] = reason
    sendCommand(body)
  }

  /** The Picture in Picture window was closed: the film stops with it. */
  internal fun dismissed() {
    interruptedWhilePlaying = false
    command("pause", "route")
  }

  /** Requests playback of an online audio item chosen in Android Auto while the bridge is running. */
  internal fun requestCarPlayback(itemId: String): Boolean {
    if (invalidated || itemId.isEmpty()) return false
    sendCommand(mapOf("command" to "playItem", "itemId" to itemId, "reason" to "auto"))
    return true
  }

  /** The Media3 player that currently owns the video session. */
  private fun defaultActivePlayer(): Player? = PorticoPlaybackController.shared?.player

  private fun activePlayer(): Player? = playerProvider()

  private fun watch(on: Boolean) {
    val native = PorticoPlaybackController.shared?.attachmentListeners
    if (on) native?.add(reattach) else native?.remove(reattach)
  }

  private fun publish() {
    if (invalidated) {
      info = null
      artwork = null
      close()
      return
    }
    val video = info
    val controller = PorticoPlaybackController.shared
    val player = activePlayer()
    // Music and audiobooks have their own session (the listening owner's). While that owner holds
    // the player there is no video session: a second one, even for a moment, takes the headset
    // and lock-screen keys with it when it goes.
    if (video == null || player == null || controller?.listeningActive == true) {
      close(stopArtwork = video == null)
      if (video != null) watch(true)
      return
    }
    val sounds = video["kind"] == "music" || video["kind"] == "audiobook"
    if (wrapped !== player || listening != sounds) {
      close(stopArtwork = false, keepListening = sounds)
      // Release any previous module instance still holding the singleton "portico.video" session
      // before constructing the replacement, preventing duplicate session ID crashes on reload.
      val previousOwner = activeSessionOwner
      if (previousOwner != null && previousOwner !== this) previousOwner.close()
      watch(true)
      wrapped = player
      player.addListener(interruptions)
      if (!sounds) session = sessionFactory(reactApplicationContext, Proxy(player), "portico.video")
      activeSessionOwner = this
      val receiver = object : BroadcastReceiver() {
        // Headphones unplugged: never carry on through the speaker.
        override fun onReceive(context: Context?, intent: Intent?) {
          interruptedWhilePlaying = false
          if (!invalidated && player.playWhenReady) command("pause", "route")
        }
      }
      noisy = receiver
      reactApplicationContext.registerReceiver(receiver, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
    }
    if (sounds) {
      if (!listening) { listening = true; PorticoListeningSession.describe(reactApplicationContext, sound) }
      refreshSound()
      return
    }
    // The session reads the item's description from the player; say it changed.
    (session?.player as? Proxy)?.describe()
  }

  private fun close(stopArtwork: Boolean = true, keepListening: Boolean = false) {
    if (listening && !keepListening) {
      listening = false
      background.stop()
      PorticoListeningSession.withdraw(reactApplicationContext, sound)
    }
    if (stopArtwork) {
      artworkCall?.cancel()
      artworkCall = null
    }
    interruptedWhilePlaying = false
    wrapped?.removeListener(interruptions)
    wrapped = null
    session?.release()
    session = null
    if (activeSessionOwner === this) activeSessionOwner = null
    noisy?.let { try { reactApplicationContext.unregisterReceiver(it) } catch (_: Exception) {} }
    noisy = null
    watch(false)
  }

  private val interruptions = object : Player.Listener {
    override fun onEvents(player: Player, events: Player.Events) = refreshSound()

    // A call or another app took the audio for a moment, then gave it back.
    override fun onPlaybackSuppressionReasonChanged(reason: Int) {
      if (invalidated) return
      if (reason == Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS) {
        interruptedWhilePlaying = wrapped?.playWhenReady == true
        command("pause", "interruption")
      } else if (reason == Player.PLAYBACK_SUPPRESSION_REASON_NONE && interruptedWhilePlaying) {
        interruptedWhilePlaying = false
        command("play", "interruption")
      }
    }

    // A player that was stopped gives up its claim on the audio, so the end of the suppression no
    // longer means the audio came back.
    override fun onPlaybackStateChanged(playbackState: Int) {
      if (playbackState == Player.STATE_IDLE || playbackState == Player.STATE_ENDED) interruptedWhilePlaying = false
    }

    // Another app took the audio for good.
    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
      if (invalidated) return
      if (!playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) {
        interruptedWhilePlaying = false
        command("pause", "interruption")
      }
    }
  }

  /** For artwork: the viewer's server origin, bearer, and a protected poster path. */
  private fun loadArtwork() {
    artworkCall?.cancel()
    artworkCall = null
    artwork = null
    if (invalidated) return
    val video = info ?: return
    val origin = video["origin"] as? String ?: return
    val bearer = video["bearer"] as? String ?: return
    val path = video["posterPath"] as? String ?: return
    if (!artworkPath(path) || !(origin.startsWith("https://") || origin.startsWith("http://"))) return
    val item = video["itemId"]
    val call = try { artworkClient.newCall(Request.Builder().url(origin.trimEnd('/') + path + "?w=800").header("Authorization", "Bearer $bearer").build()) } catch (_: Exception) { return }
    artworkCall = call
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {}

      override fun onResponse(call: Call, response: Response) {
        val bytes = response.use {
          val body = it.body
          if (it.code != 200 || body == null || body.contentLength() > ARTWORK_LIMIT) null
          else try {
            val source = body.source()
            val buffer = okio.Buffer()
            while (source.read(buffer, 16384) != -1L) {
              if (buffer.size > ARTWORK_LIMIT) return@use null
            }
            buffer.readByteArray()
          } catch (_: IOException) { null }
        }
        if (bytes == null || bytes.size > ARTWORK_LIMIT) return
        main.post { if (!invalidated && info?.get("itemId") == item && artworkCall === call) { artwork = bytes; (session?.player as? Proxy)?.describe(); refreshSound() } }
      }
    })
  }

  /** The player as the system sees it: what it shows is real, what it asks for goes to JavaScript. */
  private inner class Proxy(player: Player) : ForwardingPlayer(player) {
    private var described = MediaMetadata.EMPTY
    private var publishedMetadata: MediaMetadata? = null
    private var publishedCommands: Player.Commands? = null
    private val observers = LinkedHashSet<Player.Listener>()

    fun describe() {
      val video = info ?: return
      val builder = MediaMetadata.Builder()
          .setTitle(video["title"] as? String)
          .setSubtitle(video["subtitle"] as? String)
          .setArtist(video["subtitle"] as? String)
          .setMediaType(MediaMetadata.MEDIA_TYPE_VIDEO)
      artwork?.let { builder.setArtworkData(it, MediaMetadata.PICTURE_TYPE_FRONT_COVER) }
      val nextMetadata = builder.build()
      val metadataChanged = nextMetadata != publishedMetadata
      if (metadataChanged) {
        described = nextMetadata
        publishedMetadata = nextMetadata
      }
      val nextCommands = availableCommands
      val commandsChanged = nextCommands != publishedCommands
      if (commandsChanged) {
        publishedCommands = nextCommands
      }
      if (metadataChanged || commandsChanged) {
        observers.toList().forEach {
          if (metadataChanged) it.onMediaMetadataChanged(described)
          if (commandsChanged) it.onAvailableCommandsChanged(nextCommands)
        }
      }
    }

    private fun flag(name: String) = info?.get(name) == true

    private fun seconds(name: String, fallback: Double) = PorticoPlaybackController.number(info?.get(name)) ?: fallback

    override fun addListener(listener: Player.Listener) { observers.add(listener); super.addListener(listener) }

    override fun removeListener(listener: Player.Listener) { observers.remove(listener); super.removeListener(listener) }

    override fun getMediaMetadata(): MediaMetadata = described

    override fun getAvailableCommands(): Player.Commands {
      // Only what this proxy answers is offered. The session hands anything else it is allowed
      // (replacing the item, preparing, choosing tracks) straight to the player underneath,
      // where neither JavaScript nor the server's session would know of it.
      //
      // COMMAND_GET_TIMELINE stays out so MediaSessionLegacyStub does not publish a synthetic single-item
      // legacy queue whose raw ExoPlayer media item lacks the proxy's MediaMetadata (which caused
      // Bluetooth AVRCP to time out waiting for current metadata to match QueueItem(0)).
      // Duration, position, metadata, and transport controls rely on COMMAND_GET_CURRENT_MEDIA_ITEM
      // and COMMAND_GET_METADATA, which remain enabled.
      val offered = super.getAvailableCommands()
      val builder = Player.Commands.Builder().add(Player.COMMAND_PLAY_PAUSE)
      for (command in PLAYER_COMMANDS) builder.addIf(command, offered.contains(command))
      if (!flag("live")) for (command in SEEK_COMMANDS) builder.addIf(command, offered.contains(command))
      if (flag("canNext")) builder.addAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
      if (flag("canPrevious")) builder.addAll(Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
      return builder.build()
    }

    override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)

    override fun getSeekBackIncrement(): Long = (seconds("skipBackSeconds", 10.0) * 1000).toLong()

    override fun getSeekForwardIncrement(): Long = (seconds("skipForwardSeconds", 30.0) * 1000).toLong()

    override fun play() = command("play", "remote")

    override fun pause() {
      // The viewer's own pause outlasts whatever has the audio now.
      interruptedWhilePlaying = false
      command("pause", "remote")
    }

    override fun setPlayWhenReady(playWhenReady: Boolean) = if (playWhenReady) play() else pause()

    override fun stop() = pause()

    override fun seekTo(positionMs: Long) = command("seek", "remote", mapOf("positionSeconds" to positionMs / 1000.0))

    override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
      if (positionMs != C.TIME_UNSET) seekTo(positionMs)
    }

    override fun seekBack() = command("skip", "remote", mapOf("deltaSeconds" to -seconds("skipBackSeconds", 10.0)))

    override fun seekForward() = command("skip", "remote", mapOf("deltaSeconds" to seconds("skipForwardSeconds", 30.0)))

    override fun seekToNext() = command("next", "remote")

    override fun seekToNextMediaItem() = command("next", "remote")

    override fun seekToPrevious() = command("previous", "remote")

    override fun seekToPreviousMediaItem() = command("previous", "remote")

    override fun setPlaybackSpeed(speed: Float) {}

    override fun setPlaybackParameters(playbackParameters: androidx.media3.common.PlaybackParameters) {}
  }

  companion object {
    /** Commands the proxy turns into the viewer's intent, and the readings the system draws from. */
    private val PLAYER_COMMANDS = intArrayOf(
        Player.COMMAND_STOP, Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA, Player.COMMAND_GET_AUDIO_ATTRIBUTES)
    /** Seeking, which a live channel does not offer. */
    private val SEEK_COMMANDS = intArrayOf(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD)
    private const val ARTWORK_LIMIT = 4L * 1024 * 1024
    private val STORED_PICTURE = Regex("/v1/images/[a-f0-9]{16,64}")
    private val TITLE_PICTURE = Regex("/v1/items/[A-Za-z0-9_-]{1,128}/art/(poster|backdrop|thumb)")
    /** The address of a picture the server stores: 16 to 64 lower-case hex digits, so it can name nothing else. */
    internal fun storedPicture(path: String): Boolean = STORED_PICTURE.matches(path)
    /** The only addresses the viewer's bearer is sent to for artwork: a stored picture, or a title's own on an older server. */
    internal fun artworkPath(path: String): Boolean = storedPicture(path) || TITLE_PICTURE.matches(path)
    private val artworkClient: OkHttpClient by lazy {
      OkHttpClient.Builder().porticoTrust().followRedirects(false).followSslRedirects(false).cache(null).callTimeout(15, TimeUnit.SECONDS).build()
    }

    /** The module of the running JavaScript, for the parts of the native layer that have a command to report. */
    @Volatile internal var current: PorticoSystemMedia? = null
    /** The instance currently owning the singleton `"portico.video"` MediaSession on the main thread. */
    internal var activeSessionOwner: PorticoSystemMedia? = null
  }
}
