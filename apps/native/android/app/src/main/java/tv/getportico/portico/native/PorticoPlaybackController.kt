package tv.getportico.portico.native

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import android.hardware.display.DisplayManager
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.text.Cue
import androidx.media3.common.text.CueGroup
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.ts.TsExtractor
import android.os.Build
import android.view.Surface
import tv.getportico.portico.TelevisionDisplay
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import tv.getportico.portico.media.PorticoLibassController
import tv.getportico.portico.media.PorticoLibassExtractorFactory
import tv.getportico.portico.media.PorticoLibassSubtitleParserFactory

/**
 * The app's one video player: the Android counterpart of `Native/PorticoPlaybackController.m`,
 * on Media3 (ExoPlayer).
 *
 * JavaScript owns the playback session. It takes a lease, then sends commands (a binding, a
 * source, paused, a rate, a pending seek, the chosen audio and subtitles), each with a rising
 * revision. This validates a command in full before changing anything, and reports what the
 * engine did as numbered facts stamped with the last command it had seen, so nothing from a
 * superseded item, route or seek can be read as current.
 *
 * Main thread only.
 */
internal class PorticoPlaybackController(private val context: Context) {
  var onFact: ((WritableMap) -> Unit)? = null
  /** A fact in the form that crosses to JavaScript (made by native code, so a JVM test supplies its own). */
  internal var encodeFact: (Map<String, Any?>) -> WritableMap = { Arguments.makeNativeMap(it) }
  var onPictureInPicture: ((WritableMap) -> Unit)? = null
  /** The listening owner reads every fact before JavaScript does. */
  var onListeningFact: ((Map<String, Any?>) -> Unit)? = null
  /** Audio focus while a listening owner plays: `began`, `ended` (a call, another app for a moment) or `lost`. */
  var onInterruption: ((String) -> Unit)? = null

  /** The player view listens for these: the lease or player changed; the subtitle text changed; the picture's size changed. */
  val attachmentListeners = LinkedHashSet<() -> Unit>()
  val subtitleListeners = LinkedHashSet<() -> Unit>()
  val videoSizeListeners = LinkedHashSet<() -> Unit>()

  val instanceId: String = UUID.randomUUID().toString()
  var lease: String? = null
    private set
  var player: ExoPlayer? = null
    private set
  var subtitleCue = PorticoSubtitleSelection.Display("", italic = false, top = false)
    private set
  /** Active Media3 bitmap subtitle cues (PGS / VobSub / DVB) for [PorticoBitmapSubtitleView]. */
  var bitmapSubtitleCues: List<Cue> = emptyList()
    private set
  /** Native `libass` styled ASS/SSA subtitle controller for [tv.getportico.portico.media.PorticoLibassSubtitleView]. */
  val libass = PorticoLibassController(lowMemory = PorticoDeviceMemory.isLow(context))
  /** True while `libass` actively renders ASS/SSA subtitles (plain-text overlay MUST stay hidden). */
  val libassSubtitleActive: Boolean get() = libass.shouldSuppressPlainTextSubtitles
  /** Portico's caption style for the line the app draws ({scale, background}), from the subtitle command in force. */
  var subtitleStyle: Map<*, *>? = null
    private set
  /**
   * The picture's size as the player reported it for this title. It is kept across a reload of the
   * same title and forgotten when another is opened: the player itself goes on answering with the
   * previous title's size until the new one is decoded, and its picture would take that shape.
   */
  var videoSize: VideoSize = VideoSize.UNKNOWN
    private set
  private var videoSizeItem: Any? = null

  /** The chosen subtitles are drawn by the app (styled text overlay, Media3 bitmap overlay, or native libass). */
  val subtitleOverlayActive: Boolean get() = subtitles.overlayActive || bitmapSubtitleActive || libassSubtitleActive
  /** Current playback clock in milliseconds for `libass` frame synchronization. */
  fun libassPositionMs(): Long {
    val engine = player ?: return 0L
    if (engine.currentMediaItem == null) return 0L
    return if (downloadedParts.isEmpty()) engine.currentPosition.coerceAtLeast(0L)
    else Math.round(PorticoLocalParts.sourceTime(downloadedParts, sourcePosition()) * 1000.0).coerceAtLeast(0L)
  }
  fun isPlayingForSubtitles(): Boolean = player?.isPlaying == true
  val binding: Map<String, Any?>? get() = currentBinding
  val paused: Boolean get() = desiredPaused
  /** A picture is being decoded (music and audiobooks have none). */
  val hasVideo: Boolean get() = player?.currentTracks?.isTypeSelected(C.TRACK_TYPE_VIDEO) == true
  /** The item is not known to be sound alone, so the screen stays on for it. */
  val hasPicture: Boolean get() = player?.currentTracks?.let { !isAudioOnly(it) } ?: true
  val listeningActive: Boolean get() = listeningOwner != null

  /** Read-only capture fence. Private source/frame identity never crosses the bridge. */
  fun snapshotIdentity(expected: Map<String, Any?>): List<Any?>? {
    val engine = player ?: return null
    if (invalidated || lease.isNullOrEmpty() || !PorticoSnapshotBinding.matches(expected, currentBinding) ||
        expected["lease"] != lease || source.isNullOrEmpty() || !hasVideo || !hasPlayed || seeking || routeSuspended || routeSeeking ||
        firstFrameItem != itemInstanceId || itemInstanceId.isEmpty() || engine.currentMediaItem?.localConfiguration?.drmConfiguration != null) return null
    if (engine.currentTracks.groups.any { group -> (0 until group.length).any { group.getTrackFormat(it).drmInitData != null } }) return null
    val transfer = engine.videoFormat?.colorInfo?.colorTransfer
    if (transfer == C.COLOR_TRANSFER_ST2084 || transfer == C.COLOR_TRANSFER_HLG) return null
    return listOf(instanceId, lease, currentBinding?.toMap(), itemInstanceId, source, engine, firstFrameItem)
  }

  private val main = Handler(Looper.getMainLooper())
  private val subtitles = PorticoSubtitleSelection()
  private val libassParserFactory = PorticoLibassSubtitleParserFactory(libass)
  private val audioSelection = PorticoAudioSelection()
  private val localAudioSelection = PorticoLocalAudioSelection()
  private var owner: String? = null
  private var commandRevision = 0L
  private var factSequence = 0L
  private var currentBinding: Map<String, Any?>? = null
  private var command: Map<String, Any?>? = null
  private var source: String? = null
  private var downloadedParts = emptyList<PorticoLocalPart>()
  private var intentId = 0L
  private var itemInstanceId = ""
  private var desiredPaused = true
  private var passthroughPolicy = PorticoPassthroughPolicy()
  private var itemPassthroughDisabled = false
  private var passthroughFallbackTried = false
  private var reclaimRetryTried = false
  private var behindLiveRetryCount = 0
  private var lastBehindLiveRetryAt = 0L
  private var timelineOriginMs: Double? = null
  private var invalidated = false

  private var seeking = false
  /** A direct MP3 opened from its start before its seek index was read; the first seek once it is here reopens it. */
  private var unindexedMedia: String? = null
  private var seekRevision = -1L
  private var acceptedSeekRevision = -1L
  private var acceptedSeekTarget = 0.0
  private var seekRetired = false
  private var seekWait: SeekWait? = null
  /** The command in force when the last seek was answered. */
  private var seekAnsweredAt = 0L
  private var seekCoalesce: Runnable? = null
  private var handledAudioTrackRevision = 0L
  private var bitmapSubtitleActive = false
  private var pendingBitmapSubtitle: PorticoMedia3BitmapSubtitles.Request? = null
  private var appliedBitmapSubtitleKey: String? = null
  private var pendingAssSubtitle: PorticoMedia3AssSubtitles.Request? = null
  private var appliedAssSubtitleKey: String? = null
  private var assSsaFallbackActive = false
  private var assLocalReadGeneration = 0

  private var routeSuspended = false
  private var routeResume = false
  private var audioTrackUnmappedHold = false
  private var routeSeeking = false
  private var routeFailed = false
  private var routeEpoch = 0
  private var routePosition = 0.0

  private var hasPlayed = false
  private var previousProgress = Double.NaN
  private var readyAnnounced = false
  /** What the player last measured of the connection (bits a second), and when. */
  private var measuredBitrate = 0L
  private var measuredAt = 0L
  /** The player in use came out of a music crossfade: it was built for music, not for a film. */
  private var playerIsDeck = false
  /** Television: the title is held until the display has matched it (its rate, its HDR mode). */
  private var displayHold = false
  private var displayWait = 0
  private var displayMatchedItem = ""
  private var firstFrameItem = ""
  private var frameRateVoted = false
  private var votedFrameSurface: Surface? = null
  private var frameRateClear: Runnable? = null
  /** The surface the picture is drawn on, lent by the view that shows it (for the display's frame rate). */
  var displaySurface: (() -> Surface?)? = null
  /** The app is off the screen with a video that is not in a Picture in Picture window: it waits. */
  private var backgroundHold = false
  /** A paused video gave its memory back while the app was away: what it takes to prepare it again. */
  private var heldVideo: HeldVideo? = null
  /** A channel being prepared again: the place to go back to once its window is known. */
  private var heldLivePosition: Double? = null
  private val backgroundRelease = Runnable { releaseInBackground() }
  private val visibility: (Boolean) -> Unit = { visible -> if (visible) enteredForeground() else enteredBackground() }
  private var lastProgress = ""
  private var ticking = false
  private var subtitleTicking = false

  // The listening owner's hold on this player (music and audiobooks under Playback v1).
  private var listeningOwner: String? = null
  private var listeningAttachment: Map<String, Any?>? = null
  private var listeningState: Map<String, Any?>? = null
  private var listeningOrigin = ""
  private var listeningAllowed = false
  private var listeningSeek: Map<String, Any?>? = null
  private var listeningRender: Map<String, Any?>? = null
  private var listeningRouteRevision = 0L
  private var listeningRouteReady = true
  private var applyingListening = false

  // The version 2 audio plan being played, and the next one queued behind it (§18.2, §18.3).
  private var enginePlan: String? = null
  private var nextToken: String? = null
  private var nextPlan: Map<String, Any?>? = null
  private var nextQueuedAt = 0L
  private var preparedSent = false
  private var commitSent = false
  private var committedToken: String? = null
  private var crossfade = false
  private var heldAtEnd = false
  private var incoming: ExoPlayer? = null
  private var fadeStartedAt = 0L
  private var fadeSeconds = 0.0

  private class HeldVideo(val position: Double, val audio: PorticoLocalAudioSelection.Retained?)

  private class SeekWait(val revision: Long, val target: Double, val binding: Map<String, Any?>?, val intent: Long, val item: String)

  init {
    PorticoAppVisibility.listeners.add(visibility)
    subtitles.onText = { cue ->
      if (!libassSubtitleActive) {
        subtitleCue = cue
        subtitleListeners.toList().forEach { it() }
      }
    }
    subtitles.onStatus = { error -> emit("subtitleStatus", error) }
    libass.onStateChanged = { subtitleListeners.toList().forEach { it() } }
    // A downloaded title's plain subtitles are a WebVTT file beside it, inside Downloads.
    subtitles.allowsLocalFile = { url -> allowedLocalSource(url) }
    audioSelection.onFact = { fact ->
      if (source?.isNotEmpty() == true && (fact["audioBinding"] as? Map<*, *>)?.get("intentId")?.let { number(it) } == intentId.toDouble()) {
        val out = HashMap(fact)
        out["intentId"] = intentId.toDouble()
        out["instanceId"] = instanceId
        val position = sourcePosition()
        out["position"] = if (position.isFinite()) position else 0.0
        out["paused"] = isPaused()
        out.putAll(rateFacts())
        publish(out)
      }
    }
    localAudioSelection.onFact = { fact ->
      val type = fact["type"] as? String
      if (type != null && source?.startsWith("file://") == true && fact["localAudioItemInstanceId"] == itemInstanceId) {
        val extra = HashMap(fact).apply { remove("localAudioItemInstanceId") }
        emit(type, fact["error"] as? String, extra)
      }
    }
    localAudioSelection.onRestored = { item ->
      if (!invalidated && item == itemInstanceId && source?.startsWith("file://") == true && player?.playbackState == Player.STATE_READY) {
        if (!matchDisplay { becameReady() }) becameReady()
      }
    }
  }

  // --- lease -----------------------------------------------------------------------------

  fun acquire(owner: String?): Map<String, Any?>? {
    if (invalidated || owner.isNullOrEmpty() || owner.length > 128) return null
    if (lease != null && this.owner != owner) return null
    if (lease == null) {
      this.owner = owner
      lease = UUID.randomUUID().toString()
      commandRevision = 0
      seekAnsweredAt = 0
      factSequence = 0
      backgroundHold = !PorticoAppVisibility.visible
    }
    return mapOf("lease" to lease, "instanceId" to instanceId, "engine" to "native")
  }

  fun release(lease: String?) {
    if (lease == null || this.lease != lease) return
    subtitles.invalidate()
    clearBitmapSubtitles()
    clearAssSubtitles(releaseNativeHandle = true)
    libass.clearEmbeddedTracks()
    audioSelection.invalidate()
    resetItemRecoveryBudgets()
    unload()
    source = null
    currentBinding = null
    command = null
    timelineOriginMs = null
    this.lease = null
    owner = null
    seeking = false
    seekWait = null
    routeSuspended = false
    routeResume = false
    routeSeeking = false
    routeFailed = false
    routeEpoch++
    stopTicking()
    val retiring = player
    player = null
    playerIsDeck = false
    // Views detach while the player is still valid. Media3 release waits for its playback
    // thread to close the renderer and audio sink before the module resolves this release.
    attachmentListeners.toList().forEach { it() }
    retiring?.let { retirePlayer(it) }
  }

  private fun retirePlayer(old: ExoPlayer) {
    old.removeListener(listener)
    old.removeAnalyticsListener(bandwidth)
    audioSources.remove(old)
    audioGains.remove(old)
    audioPolicies.remove(old)
    old.release()
  }

  fun invalidate() {
    invalidated = true
    onFact = null
    PorticoAppVisibility.listeners.remove(visibility)
    release(lease)
    libass.release()
    player?.let { retirePlayer(it) }
    player = null
  }

  // --- commands --------------------------------------------------------------------------

  /** Null when the command is accepted; otherwise why it was refused. All validation precedes mutation. */
  fun accept(command: Map<String, Any?>?): String? {
    if (invalidated) return "Playback controller is closed."
    val binding = command?.get("binding") as? Map<*, *> ?: return "Invalid playback binding."
    @Suppress("UNCHECKED_CAST") val bound = binding as Map<String, Any?>
    if (command["matchFrameRate"] != null && command["matchFrameRate"] != "auto" && command["matchFrameRate"] != "off") return "Invalid display matching choice."
    if (!PorticoPassthroughPolicy.valid(command["passthrough"])) return "Invalid passthrough policy."
    if (!PorticoLocalAudioSelection.valid(command["localAudioTrack"])) return "Invalid local audio track."
    if (command["localAudioTrack"] != null && (command["source"] as? String)?.startsWith("file://") != true) return "Local audio selection requires a downloaded file."
    if (listeningOwner != null && !applyingListening) {
      // A delayed JavaScript command may attach the visual surface; it cannot undo a native pause,
      // a timer, an interruption or the end of the owner's authority.
      val media = listeningState?.get("media") as? Map<*, *> ?: return null
      if (command["listeningOwner"] != listeningOwner || bound["sessionId"] != listeningState?.get("playbackId") || number(bound["generation"]) != number(media["generation"])) return null
      if (lease == null || bound["lease"] != lease) return "Playback lease is no longer active."
      applyListeningCommand(command)
      return null
    }
    if (lease == null || bound["lease"] != lease) return "Playback lease is no longer active."
    if (command["paused"] !is Boolean) return "Invalid paused flag."
    val next = command["source"] as? String
    val nextParts = try { PorticoLocalParts.read(command["localParts"], next ?: "") { address ->
      parse(address)?.let { PorticoPlaybackSupport.allowedLocalSource(context, it) } == true
    } } catch (_: Exception) { return "Invalid downloaded files." }
    val rate = number(command["rate"])
    if (next == null || rate == null) return "Invalid playback command."
    for (field in listOf("intentId", "generation")) if (!positiveInteger(bound[field])) return "Invalid playback binding."
    if (!positiveInteger(command["commandRevision"])) return "Invalid playback revision."
    val revision = number(command["commandRevision"])!!.toLong()
    if (revision < commandRevision) return "Stale playback command."
    if (revision == commandRevision) return if (this.command == command) null else "Conflicting playback command."
    if (bound["sessionId"] !is String || bound["itemId"] !is String) return "Invalid playback binding."
    val clock = command["timelineOriginMs"]
    val linear = clock != null
    if (linear && (clock is Boolean || !positiveInteger(clock))) return "Invalid channel clock."
    val connection = command["connectionState"]
    val route = command["routeRevision"]
    if (connection != null && (connection !in CONNECTION_STATES || route is Boolean || !wholeNumber(route))) return "Invalid route transition."
    val previousRoute = number(this.command?.get("routeRevision"))
    val nextRoute = number(route)
    if (previousRoute != null && (nextRoute == null || nextRoute < previousRoute)) return "Stale route transition."
    val current = currentBinding
    if (current != null) {
      val intent = number(bound["intentId"])!!
      val old = number(current["intentId"])!!
      val sameBinding = current == bound
      val sameSource = source == next
      val oldUrl = source?.let { parse(it) }
      val nextUrl = parse(next)
      val sameResource = oldUrl != null && nextUrl != null && oldUrl.path == nextUrl.path && (oldUrl.encodedQuery ?: "") == (nextUrl.encodedQuery ?: "") &&
          nextUrl.userInfo == null && nextUrl.encodedFragment == null
      val routeChange = sameBinding && sameResource && nextRoute != null && nextRoute > (previousRoute ?: 0.0)
      val same = sameBinding && (sameSource || routeChange)
      // A channel's next window, or the session planned again in place, is a newer generation
      // of the same playback.
      val replanned = PorticoPlaybackSupport.replannedInPlace(current, bound)
      if (intent < old || (intent == old && !same && !replanned)) return "Stale playback binding."
      if (same && ((timelineOriginMs != null) != linear || (linear && timelineOriginMs != number(clock)))) return "Channel clock changed within a binding."
    }
    val pending = command["pendingSeek"]
    if (pending != null) {
      val seek = pending as? Map<*, *> ?: return "Invalid seek command."
      for (field in listOf("revision", "positionSeconds")) {
        val value = number(seek[field])
        if (value == null || Math.abs(value) > MAX_INTEGER || (value < 0 && (!linear || field == "revision"))) return "Invalid seek command."
      }
      if (!positiveInteger(seek["revision"])) return "Invalid seek revision."
    }
    val sameBinding = current == bound
    val seek = pending as? Map<*, *>
    val incoming = seek?.let { number(it["revision"])!!.toLong() } ?: -1
    val target = seek?.let { number(it["positionSeconds"])!! } ?: 0.0
    if (sameBinding && seek != null) {
      if (incoming < acceptedSeekRevision) return "Stale seek command."
      if (incoming == acceptedSeekRevision && (seekRetired || target != acceptedSeekTarget)) return "Conflicting or retired seek command."
    }
    // A version 2 audio plan comes only from the listening owner, and is checked in full.
    val render = command["audioRender"]
    if (render != null) {
      if (!applyingListening || render !is Map<*, *>) return "Unsupported audio render context."
      PorticoAudioPlan.validate(render, next)?.let { return it }
    }

    if (!sameBinding) { acceptedSeekRevision = -1; seekRetired = false }
    if (seek != null) { acceptedSeekRevision = incoming; acceptedSeekTarget = target; seekRetired = false }
    else if (acceptedSeekRevision >= 0) seekRetired = true
    timelineOriginMs = if (linear) number(clock) else null
    commandRevision = revision
    currentBinding = bound
    downloadedParts = nextParts
    apply(command)
    attachmentListeners.toList().forEach { it() }
    return null
  }

  private fun apply(next: Map<String, Any?>) {
    val sameBinding = command?.get("binding") == next["binding"]
    val verifying = next["connectionState"] == "verifying"
    val retrySource = command?.get("connectionState") == "verifying" && player?.playerError != null
    val nextId = number((next["binding"] as Map<*, *>)["intentId"])!!.toLong()
    val nextSource = next["source"] as String
    val policy = (next["passthrough"] as? Map<*, *>)?.let { PorticoPassthroughPolicy.read(it) } ?: passthroughPolicy
    val changed = source != nextSource
    if (!sameBinding || changed) resetItemRecoveryBudgets()
    else if (policy != passthroughPolicy) { itemPassthroughDisabled = false; passthroughFallbackTried = false }
    val effectivePolicy = if (itemPassthroughDisabled) PorticoPassthroughPolicy(disabled = true) else policy
    val outputChanged = player?.let { !audioGains.containsKey(it) && audioPolicies[it] != effectivePolicy } ?: false
    if (!sameBinding) { routeResume = false; routeSeeking = false; routeSuspended = false; routeFailed = false; routeEpoch++ }
    @Suppress("UNCHECKED_CAST") val localAudio = next["localAudioTrack"] as? Map<String, Any?>
    // A policy-only sink replacement keeps this session's exact native choice. A new source,
    // binding or engine never borrows a track identity from the old file.
    val retainedAudio = if (sameBinding && !changed && outputChanged && !verifying && nextSource.startsWith("file://"))
        localAudioSelection.retain(localAudio) else null
    // A transport rebind is not a new playback intent or a seek: keep the position it had.
    if (sameBinding && !verifying && (retrySource || changed || outputChanged) && !routeResume && !routeSuspended) {
      val position = if (routeFailed) routePosition else sourcePosition()
      if (position.isFinite() && (timelineOriginMs != null || position >= 0)) { routePosition = position; routeResume = true; routeFailed = false; routeEpoch++ }
    }
    command = next
    passthroughPolicy = policy
    clearDisabledFrameRate()
    desiredPaused = next["paused"] as Boolean
    if (verifying) {
      // Keep the accepted media and its buffer while the control route is checked.
      if (sameBinding && !changed && player?.currentMediaItem != null) {
        applyPendingSeek(); applyIntent(); startTicking()
        return
      }
      if (!routeSuspended) { subtitles.invalidate(); clearBitmapSubtitles(); clearAssSubtitles(); audioSelection.invalidate(); unload(); routeSeeking = false; seeking = false; seekWait = null }
      routeSuspended = true
      return
    }
    @Suppress("UNCHECKED_CAST") val render = next["audioRender"] as? Map<String, Any?>
    @Suppress("UNCHECKED_CAST") val plan = render?.get("plan") as? Map<String, Any?>
    // After a gapless or crossfaded edge the engine already plays the next plan: the new binding is
    // adopted without touching the sound.
    val adopted = plan != null && plan["id"] == enginePlan && !retrySource && !routeSuspended && !outputChanged && player?.currentMediaItem != null
    val reload = outputChanged || if (plan != null) !adopted else (retrySource || routeSuspended || nextId != intentId || changed || player?.currentMediaItem == null || enginePlan != null)
    routeSuspended = false
    if (adopted && (nextId != intentId || changed)) {
      intentId = nextId
      source = nextSource
      itemInstanceId = UUID.randomUUID().toString()
      seekRevision = -1
      readyAnnounced = false
      if (player?.playbackState == Player.STATE_READY) { readyAnnounced = true; emit("ready", null) }
    }
    if (reload) {
      routeEpoch++
      subtitles.invalidate()
      clearBitmapSubtitles()
      clearAssSubtitles()
      libass.clearEmbeddedTracks()
      audioSelection.invalidate()
      unload()
      seeking = false
      seekWait = null
      routeSeeking = false
      intentId = nextId
      source = nextSource
      seekRevision = -1
      val address = (plan?.get("url") as? String) ?: nextSource
      if (address.isNotEmpty()) {
        val url = parse(address)
        if (url == null || !PorticoPlaybackSupport.allowedSource(context, url)) { emit("error", "Invalid media address."); return }
        // A direct MP3 or ADTS file with a seek index from the server lands exactly (rendered or not).
        @Suppress("UNCHECKED_CAST") val indexed = PorticoSeekIndex.spec(plan ?: next["seekPlan"] as? Map<String, Any?>, url.toString())
        // N-A3: every source, not only a rendered audio plan, opens at its resume point, so
        // `ready` never describes 0:00 (PorticoOpeningSeek). The opening load is that seek:
        // finishSeek confirms it once ready (seekApplied, or the unseekable-file answer), and
        // applyPendingSeek does not issue it again.
        val opening = PorticoOpeningSeek.start(next["pendingSeek"] as? Map<*, *>, routeResume, timelineOriginMs != null)
        load(url, opening?.positionSeconds, indexed, retainedAudio, plan)
        if (opening != null) {
          seekRevision = opening.revision
          seeking = true
          seekWait = SeekWait(opening.revision, opening.positionSeconds, currentBinding, intentId, itemInstanceId)
        }
        enginePlan = plan?.get("id") as? String
        if (routeResume) {
          val epoch = routeEpoch
          val item = itemInstanceId
          main.postDelayed({
            if (!invalidated && routeEpoch == epoch && itemInstanceId == item && routeResume) {
              routeResume = false; routeSeeking = false; routeFailed = true; routeEpoch++
              player?.playWhenReady = false
              emit("error", "Connection restored, but the retained position is not available. Your playback session was not replaced.")
            }
          }, 10_000)
        }
      }
    }
    val pending = next["pendingSeek"] as? Map<*, *>
    if (pending != null && (routeResume || routeSeeking || routeFailed)) { routeResume = false; routeSeeking = false; routeFailed = false; routeEpoch++ }
    if (pending == null && seeking) { seeking = false; seekWait = null }
    localAudioSelection.apply(localAudio, player, itemInstanceId, source?.startsWith("file://") == true)
    audioSelection.apply(scoped(next["audio"]), player, itemInstanceId)
    applyAudioTrack(next["audioTrack"])
    val chosenSubtitles = scoped(next["subtitles"])
    val style = chosenSubtitles?.get("style") as? Map<*, *>
    if (style != subtitleStyle) { subtitleStyle = style; subtitleListeners.toList().forEach { it() } }
    applySubtitles(chosenSubtitles)
    applyRenderEdges(render)
    applyRouteResume()
    applyPendingSeek()
    applyIntent()
    startTicking()
  }

  /** The audio or subtitle part of a command, only when it names this binding. */
  private fun scoped(value: Any?): Map<String, Any?>? {
    @Suppress("UNCHECKED_CAST") val part = value as? Map<String, Any?> ?: return null
    val named = part["binding"] as? Map<*, *> ?: return null
    val bound = currentBinding ?: return null
    for (field in listOf("intentId", "sessionId", "generation")) if (named[field] != bound[field]) return null
    return part
  }

  // --- the engine ------------------------------------------------------------------------

  /** Listening players put a gain stage on decoded sound, so normalization can raise a quiet track as well as lower a loud one. */
  private val audioGains = java.util.WeakHashMap<ExoPlayer, PorticoAudioGain>()
  private val audioSources = java.util.WeakHashMap<ExoPlayer, PorticoAudioSourceTag>()
  private val audioPolicies = java.util.WeakHashMap<ExoPlayer, PorticoPassthroughPolicy>()

  /** Capture the validated binding at source creation, before any index/network await. */
  private fun originalAudioSource(): PorticoAudioSourceTag? {
    if (listeningOwner == null) return null
    val bound = currentBinding ?: return null
    val plan = planOf(command?.get("audioRender")) ?: return null
    val session = bound["sessionId"] as? String ?: return null
    val generation = number(bound["generation"])?.toLong() ?: return null
    val item = bound["itemId"] as? String ?: return null
    val planId = plan["id"] as? String ?: return null
    val originalLease = bound["lease"] as? String ?: return null
    val intent = number(bound["intentId"])?.toLong() ?: return null
    return PorticoAudioSourceTag(session, generation, item, planId, originalLease, intent)
  }
  private fun musicGain(engine: ExoPlayer, normalization: Float, fade: Double = 1.0, known: Boolean = false) {
    val processor = audioGains[engine]
    if (processor != null) {
      val original = audioSources[engine]?.takeIf { it.matches(currentBinding, planOf(command?.get("audioRender"))) }
      processor.components(normalization, fade, known, original)
      engine.volume = 1f
    }
    else engine.volume = (normalization * fade).toFloat().coerceIn(0f, 1f)
  }

  /**
   * One way to build a player, for the player itself and for the second one a music crossfade
   * starts under it (which then becomes the player): the same data source, the same memory limit
   * on a small device, the same cap at the screen's size, and no subtitles of the player's own.
   * The file listening renderer has the gain stage and decodes to PCM. Ordinary streams keep
   * the standard output, with the viewer's policy restricting its device/route-checked passthrough.
   */
  private fun build(music: Boolean, ownsFocus: Boolean, listening: Boolean = music): ExoPlayer {
    val http = OkHttpDataSource.Factory(mediaClient)
    val load = configureLoadControl(DefaultLoadControl.Builder(), PorticoDeviceMemory.isLow(context))
    // A transport stream is searched further for the time asked for, so a seek in one lands.
    // MP3 and ADTS files whose seek index has been read are placed by it (PorticoSeekIndex).
    val extractors = PorticoLibassExtractorFactory(
        PorticoSeekIndex.Factory(DefaultExtractorsFactory().setTsExtractorTimestampSearchBytes(1500 * TsExtractor.TS_PACKET_SIZE)),
        libass,
    )
    val gain = if (listening) PorticoAudioGain() else null
    val policy = effectivePassthroughPolicy()
    val renderers = if (gain != null) PorticoAudioRenderers(context, gain) else PorticoPassthroughRenderers(context, policy)
    val mediaSourceFactory = DefaultMediaSourceFactory(DefaultDataSource.Factory(context, http), extractors)
        .setSubtitleParserFactory(libassParserFactory)
    val made = ExoPlayer.Builder(context, renderers.setEnableDecoderFallback(true).setMediaCodecSelector(CODEC_SELECTOR))
        .setMediaSourceFactory(mediaSourceFactory)
        .setLoadControl(load.build())
        .setAudioAttributes(attributes(if (music) C.AUDIO_CONTENT_TYPE_MUSIC else C.AUDIO_CONTENT_TYPE_MOVIE), ownsFocus)
        .setHandleAudioBecomingNoisy(true)
        // Music goes on with the screen off: the processor and the network stay awake while it plays.
        .setWakeMode(C.WAKE_MODE_NETWORK)
        .build()
    // Device fit, not quality (the viewer's quality choice stays with the server's plan): never
    // an adaptive variant larger than the screen. The app draws subtitles itself.
    val screen = screenSize(context)
    made.trackSelectionParameters = made.trackSelectionParameters.buildUpon()
        .setMaxVideoSize(screen.first, screen.second)
        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
        .build()
    // On a television the app asks the display to match the title itself, and waits for it
    // (matchDisplay): the player's own request is only ever for a switch nobody sees.
    if (TelevisionDisplay.isTelevision) made.videoChangeFrameRateStrategy = C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF
    made.addAnalyticsListener(bandwidth)
    if (gain != null) audioGains[made] = gain
    else audioPolicies[made] = policy
    return made
  }

  private fun attributes(content: Int) = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(content).build()

  /** What JavaScript says is playing (`music` or `audiobook`); a file with no picture is music until it does. */
  var spokenAudio = false
    set(value) { if (field != value) { field = value; applyAudioAttributes() } }

  /**
   * The system mixes and routes sound by what it is announced as, and speech is paused by another
   * app's prompt where music is only turned down. One player plays every kind, so the kind is set
   * when the item's tracks are known, before it is played.
   */
  private fun applyAudioAttributes() {
    val engine = player ?: return
    val tracks = engine.currentTracks
    if (tracks.isEmpty || listeningOwner != null || playerIsDeck) return
    val content = if (!isAudioOnly(tracks)) C.AUDIO_CONTENT_TYPE_MOVIE else if (spokenAudio) C.AUDIO_CONTENT_TYPE_SPEECH else C.AUDIO_CONTENT_TYPE_MUSIC
    val next = attributes(content)
    if (engine.audioAttributes != next) engine.setAudioAttributes(next, true)
  }

  private fun isAudioOnly(tracks: Tracks): Boolean = tracks.isTypeSelected(C.TRACK_TYPE_AUDIO) && !tracks.containsType(C.TRACK_TYPE_VIDEO)

  private fun engine(): ExoPlayer {
    player?.let { return it }
    val made = build(music = false, ownsFocus = true, listening = listeningUsesPCM())
    made.addListener(listener)
    player = made
    playerIsDeck = false
    return made
  }

  /** A supported file plan keeps the precision/rate pipeline even with effects off. Only
   * known encoded delivery without such a plan uses the ordinary sink; absent facts keep
   * the existing PCM precision path. A delivery recipe is never an output observation. */
  private fun listeningUsesPCM(): Boolean {
    if (listeningOwner == null) return false
    val rendered = planOf(command?.get("audioRender"))
    @Suppress("UNCHECKED_CAST") val plain = command?.get("seekPlan") as? Map<String, Any?>
    val media = listeningState?.get("media") as? Map<*, *>
    return PorticoAudioPlan.usesPCM(rendered, plain, media?.get("audioCodec"))
  }

  /** What the player measures of the connection as it downloads, for Automatic quality. */
  private val bandwidth = object : AnalyticsListener {
    override fun onBandwidthEstimate(eventTime: AnalyticsListener.EventTime, totalLoadTimeMs: Int, totalBytesLoaded: Long, bitrateEstimate: Long) {
      if (bitrateEstimate > 0 && totalBytesLoaded > 0) { measuredBitrate = bitrateEstimate; measuredAt = SystemClock.elapsedRealtime() }
    }
  }

  /** Build a MediaItem for a version-2 audio plan, honoring plan.trim and observed X-Audio-Trim-* headers. */
  private fun buildAudioMediaItem(url: Uri, plan: Map<*, *>?, mediaId: String? = null, tag: Any? = null): MediaItem {
    val builder = MediaItem.Builder().setUri(url)
    if (mediaId != null) builder.setMediaId(mediaId)
    if (tag != null) builder.setTag(tag)
    if (plan != null) {
      val rate = number(plan["sampleRate"])?.takeIf { it > 0 }
      val durationFrames = number(plan["durationFrames"])?.toLong()?.takeIf { it > 0 }
      val trim = plan["trim"] as? Map<*, *>
      val headerTrim = observedAudioTrim[url.toString()]
      val startFrames = headerTrim?.first ?: (number(trim?.get("startFrames"))?.toLong() ?: 0L)
      val endFrames = headerTrim?.second ?: (number(trim?.get("endFrames"))?.toLong() ?: 0L)
      if (rate != null && (startFrames > 0L || endFrames > 0L || (plan["mode"] == "converted" && durationFrames != null))) {
        val clip = MediaItem.ClippingConfiguration.Builder()
        if (startFrames > 0L) clip.setStartPositionMs(Math.round(startFrames * 1000.0 / rate))
        if (durationFrames != null) clip.setEndPositionMs(Math.round((startFrames + durationFrames) * 1000.0 / rate))
        builder.setClippingConfiguration(clip.build())
      }
    }
    return builder.build()
  }

  private fun load(url: Uri, startSeconds: Double? = null, index: PorticoSeekIndex.Spec? = null, retainedAudio: PorticoLocalAudioSelection.Retained? = null, plan: Map<*, *>? = null) {
    // A player that came out of a music crossfade was built for music (its sound is announced to
    // the system as music). A title with a picture gets the app's own player again.
    if (playerIsDeck && listeningOwner == null) {
      player?.let { retirePlayer(it) }
      player = null
      playerIsDeck = false
      attachmentListeners.toList().forEach { it() }
    }
    // The accepted ordinary replacement may cross between file rendering and a plain stream.
    // unload() has already stopped/cleared the original; do not reuse its incompatible sink.
    player?.takeIf { audioGains.containsKey(it) != listeningUsesPCM() || (!audioGains.containsKey(it) && audioPolicies[it] != effectivePassthroughPolicy()) }?.let { old ->
      retirePlayer(old)
      player = null
      playerIsDeck = false
    }
    val engine = engine()
    val original = originalAudioSource()
    audioSources.remove(engine)
    if (original != null) audioSources[engine] = original
    val mediaItem = buildAudioMediaItem(url, plan, tag = original)
    val parts = downloadedParts
    handledAudioTrackRevision = 0L

    itemInstanceId = UUID.randomUUID().toString()
    val title = currentBinding?.get("itemId")
    if (title != videoSizeItem) {
      videoSizeItem = title
      if (videoSize != VideoSize.UNKNOWN) {
        videoSize = VideoSize.UNKNOWN
        videoSizeListeners.toList().forEach { it() }
      }
    }
    hasPlayed = false
    audioTrackUnmappedHold = false
    previousProgress = Double.NaN
    readyAnnounced = false
    measuredBitrate = 0
    measuredAt = 0
    displayHold = false
    displayWait++
    val start = if (routeResume && timelineOriginMs == null) (routePosition * 1000).toLong()
        else if (startSeconds != null && startSeconds > 0 && timelineOriginMs == null) (startSeconds * 1000).toLong() else C.TIME_UNSET
    engine.playWhenReady = false
    // Establish the hold before preparing the replacement; even a synchronous callback cannot
    // announce ready or start its default audio while the retained choice is unresolved.
    if (retainedAudio != null) localAudioSelection.restore(retainedAudio, engine, itemInstanceId)
    // The index is read before the file is opened when it will be used: a part-way start, a
    // resume, or any ADTS file (which Media3 cannot place at all without it).
    val address = url.toString()
    val resuming = (number(listeningSeek?.get("positionSeconds")) ?: 0.0) > 0
    val wanted = index != null && PorticoSeekIndex.cached(address) == null && (start != C.TIME_UNSET || routeResume || resuming || index.container == "adts")
    unindexedMedia = null
    if (parts.isNotEmpty()) {
      val items = parts.map { part ->
        val clip = MediaItem.ClippingConfiguration.Builder().setStartPositionMs((part.start * 1000).toLong())
        part.end?.let { clip.setEndPositionMs((it * 1000).toLong()) }
        MediaItem.Builder().setUri(part.url).setClippingConfiguration(clip.build()).build()
      }
      val (item, position) = PorticoLocalParts.target(parts, if (start == C.TIME_UNSET) 0.0 else start / 1000.0)
      engine.setMediaItems(items, item, position)
      engine.prepare()
      return
    }
    if (!wanted) {
      engine.setMediaItem(mediaItem, start)
      engine.prepare()
      // Started from the beginning, an MP3 plays at once; its index is read meanwhile, so a later
      // scrub lands exactly too (applyPendingSeek).
      if (index != null && PorticoSeekIndex.cached(address) == null) {
        unindexedMedia = address
        PorticoSeekIndex.load(mediaClient, address, index) {}
      }
      return
    }
    // Nothing is loaded meanwhile, so a seek waits for the file instead of moving the previous one.
    engine.stop()
    engine.clearMediaItems()
    val item = itemInstanceId
    PorticoSeekIndex.load(mediaClient, address, index!!) {
      if (invalidated || player !== engine || itemInstanceId != item || source == null || localAudioSelection.failed) return@load
      engine.setMediaItem(mediaItem, start)
      engine.prepare()
      applyRouteResume()
      applyPendingSeek()
      applyIntent()
    }
  }

  private fun unload() {
    main.removeCallbacks(backgroundRelease)
    heldVideo = null
    heldLivePosition = null
    seekCoalesce?.let { main.removeCallbacks(it) }
    seekCoalesce = null
    clearBitmapSubtitles()
    clearAssSubtitles()
    libass.clearEmbeddedTracks()
    localAudioSelection.invalidate()
    unindexedMedia = null
    hasPlayed = false
    audioTrackUnmappedHold = false
    previousProgress = Double.NaN
    closeIncoming()
    enginePlan = null
    nextToken = null
    nextPlan = null
    committedToken = null
    preparedSent = false
    commitSent = false
    heldAtEnd = false
    val engine = player ?: return
    engine.playWhenReady = false
    engine.pauseAtEndOfMediaItems = false
    audioSources.remove(engine)
    musicGain(engine, 1f)
    engine.stop()
    engine.clearMediaItems()
    readyAnnounced = false
    displayHold = false
    displayWait++
    scheduleFrameRateClear()
  }

  private val listener = object : Player.Listener {
    override fun onPlaybackStateChanged(state: Int) {
      when (state) {
        Player.STATE_READY -> {
          // A television is asked to match the title first; the rest happens when it has.
          if (matchDisplay { becameReady() }) return
          becameReady()
        }
        // The buffer ran dry while the item is still healthy.
        Player.STATE_BUFFERING -> if (readyAnnounced && !seeking && player?.playWhenReady == true) emit("stalled", null)
        Player.STATE_ENDED -> emit("ended", null)
        else -> {}
      }
    }

    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
      // The queued plan became the one heard, with no gap: the boundary of a committed edge.
      val token = nextToken ?: return
      if (mediaItem?.mediaId != token || reason == Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED) return
      val engine = player ?: return
      if (engine.currentMediaItemIndex > 0) engine.removeMediaItems(0, engine.currentMediaItemIndex)
      finishEdge(token)
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
      if (playWhenReady) return
      if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
        // The track ran out while the next one waits for the server's commit.
        heldAtEnd = true
        if (!commitSent || nextToken == null) dropNext()
      } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) {
        if (listeningOwner != null) onInterruption?.invoke("lost")
        else if (!desiredPaused) emit("systemPaused", null, mapOf("paused" to true, "reason" to if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) "becoming_noisy" else "audio_focus_loss"))
      }
    }

    override fun onPlaybackSuppressionReasonChanged(reason: Int) {
      if (listeningOwner == null) return
      onInterruption?.invoke(if (reason == Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS) "began" else "ended")
    }

    override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
      // A seek inside what is already buffered never leaves READY, so no state change announces it.
      if (reason == Player.DISCONTINUITY_REASON_SEEK) {
        syncPlainTextSubtitle()
        if (libassSubtitleActive) subtitleListeners.toList().forEach { it() }
        main.post { if (player?.playbackState == Player.STATE_READY) finishSeek() }
      }
    }

    override fun onPlayerError(error: PlaybackException) = handlePlayerError(error)

    override fun onRenderedFirstFrame() { hasPlayed = true; firstFrameItem = itemInstanceId; if (lease != null) emit("firstFrame", null) }

    override fun onTracksChanged(tracks: Tracks) {
      applyAudioAttributes()
      // A track that began to open while the app was away was held as a video until its tracks were known.
      if (backgroundHold && isAudioOnly(tracks)) { backgroundHold = false; applyIntent() }
      audioSelection.tracksChanged(tracks)
      localAudioSelection.tracksChanged(tracks)
      applyAudioTrack(command?.get("audioTrack"))
      applyPendingBitmapSubtitle()
      applyPendingAssSubtitle()
      updateSubtitleTick()
    }

    override fun onCues(cueGroup: CueGroup) {
      val visibleCues = libass.onPlaybackCues(cueGroup)
      if (libassSubtitleActive) {
        // libass owns rendering; never double-render via Media3 plain-text or bitmap cues.
        updateBitmapCues(emptyList())
        return
      }
      if (assSsaFallbackActive) {
        val text = visibleCues.mapNotNull { it.text?.toString()?.trim()?.takeIf { s -> s.isNotEmpty() } }.joinToString("\n")
        val nextCue = PorticoSubtitleSelection.Display(text, italic = false, top = false)
        if (nextCue != subtitleCue) {
          subtitleCue = nextCue
          subtitleListeners.toList().forEach { it() }
        }
        return
      }
      val next = if (bitmapSubtitleActive) PorticoMedia3BitmapSubtitles.filterBitmapCues(visibleCues) else emptyList()
      updateBitmapCues(next)
    }

    override fun onVideoSizeChanged(size: VideoSize) {
      if (size.width > 0 && size.height > 0) {
        videoSize = size
        libass.setStorageSize(size.width, size.height)
      }
      videoSizeListeners.toList().forEach { it() }
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
      lastProgress = ""
      syncPlainTextSubtitle()
      updateSubtitleTick()
      if (libassSubtitleActive) subtitleListeners.toList().forEach { it() }
    }
  }

  private fun becameReady() {
    if (player?.playbackState != Player.STATE_READY || localAudioSelection.failed) return
    restoreLivePosition()
    applyAudioTrack(command?.get("audioTrack"))
    applyPendingBitmapSubtitle()
    applyPendingAssSubtitle()
    applyRouteResume()
    if (!readyAnnounced && !routeResume && !routeFailed && !localAudioSelection.holdsPlayback) { readyAnnounced = true; emit("ready", null) }
    finishSeek()
    applyPendingSeek()
    applyIntent()
    syncPlainTextSubtitle()
    updateSubtitleTick()
    player?.let { localAudioSelection.tracksChanged(it.currentTracks) }
  }

  /** Switch embedded audio tracks directly inside ExoPlayer via audio-ordinal + metadata verification. */
  private fun applyAudioTrack(value: Any?) {
    val engine = player ?: return
    val track = value as? Map<*, *> ?: return
    val revision = number(track["revision"])?.toLong() ?: return
    val request = PorticoMedia3AudioMatch.parseRequest(track) ?: return
    if (revision <= handledAudioTrackRevision || engine.playbackState == Player.STATE_IDLE) return
    val audioGroups = engine.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
    if (audioGroups.isEmpty()) return
    handledAudioTrackRevision = revision
    val candidates = ArrayList<PorticoMedia3AudioMatch.Candidate<Pair<androidx.media3.common.TrackGroup, Int>>>()
    for (group in audioGroups) {
      for (i in 0 until group.length) {
        candidates.add(PorticoMedia3AudioMatch.Candidate.fromFormat(Pair(group.mediaTrackGroup, i), group.getTrackFormat(i)))
      }
    }
    when (val match = PorticoMedia3AudioMatch.match(candidates, request)) {
      is PorticoMedia3AudioMatch.Result.Matched -> {
        audioTrackUnmappedHold = false
        val chosen = match.payload
        engine.trackSelectionParameters = engine.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .addOverride(TrackSelectionOverride(chosen.first, listOf(chosen.second)))
            .build()
        emit("audioTrackApplied", null, mapOf(
            "audioTrackRevision" to revision.toDouble(),
            "streamIndex" to request.streamIndex.toDouble(),
            "matchStrategy" to match.strategy,
        ))
      }
      is PorticoMedia3AudioMatch.Result.Unmapped -> {
        android.util.Log.w("PorticoPlayback", "Media3 audio track unmapped (streamIndex=${request.streamIndex}, ordinal=${request.audioOrdinal}, reason=${match.reason})")
        audioTrackUnmappedHold = true
        engine.playWhenReady = false
        val localSource = source?.startsWith("file:", ignoreCase = true) == true
        if (!localSource && timelineOriginMs == null && listeningOwner == null) {
          // Non-fatal re-plan signal: use uncertain engine_error (6h, never 7-day certain
          // source_not_supported) so the server delivers the exact requested audio track
          // without poisoning direct play for all tracks for a week.
          val position = if (routeResume || routeFailed) routePosition else sourcePosition()
          val fact = HashMap<String, Any?>()
          fact["instanceId"] = instanceId
          fact["type"] = "error"
          fact["intentId"] = intentId.toDouble()
          fact["position"] = if (position.isFinite()) position else 0.0
          fact["paused"] = true
          fact["networkError"] = false
          fact["deliveryError"] = false
          fact["httpStatus"] = 0.0
          fact["hasPlayed"] = hasPlayed
          fact["uncertain"] = false
          fact["engineCode"] = "engine_error"
          fact["reason"] = "unmapped"
          fact["audioTrackRevision"] = revision.toDouble()
          fact["streamIndex"] = request.streamIndex.toDouble()
          fact["errorDetail"] = "media3 audio track unmapped: ${match.reason}"
          fact["error"] = "Audio track could not be matched in direct play."
          fact.putAll(rateFacts())
          publish(fact)
        } else {
          emit("audioTrackFailed", "Audio track is unavailable.", mapOf(
              "audioTrackRevision" to revision.toDouble(),
              "streamIndex" to request.streamIndex.toDouble(),
              "reason" to "unmapped",
          ))
        }
      }
    }
  }

  private fun applySubtitles(chosenSubtitles: Map<String, Any?>?) {
    try {
      applySubtitlesInternal(chosenSubtitles)
    } finally {
      syncPlainTextSubtitle()
      updateSubtitleTick()
    }
  }

  private fun applySubtitlesInternal(chosenSubtitles: Map<String, Any?>?) {
    val assRequest = PorticoMedia3AssSubtitles.parseRequest(chosenSubtitles)
    if (assRequest != null && assRequest.keepStyling) {
      clearBitmapSubtitles()
      if (libass.isAvailable()) {
        subtitles.invalidate()
        assSsaFallbackActive = false
        val scale = PorticoPlaybackSupport.styleScale(subtitleStyle) * PorticoPlaybackSupport.captionScale(context, subtitleStyle)
        libass.setFontScale(scale)
        libass.setSubtitleOffsetMs(assRequest.offsetMs)
        if (appliedAssSubtitleKey == assRequest.key && libassSubtitleActive) {
          return
        }
        clearAssSubtitles()
        pendingAssSubtitle = assRequest
        if (assRequest.embeddedPresent) {
          applyPendingAssSubtitle()
        } else {
          startSidecarAssSubtitle(assRequest)
        }
        return
      }
      // Graceful fallback when native libass is unavailable: use WebVTT documentUrl if provided,
      // otherwise let Media3's built-in SsaParser render embedded ASS tracks as text cues.
      clearAssSubtitles()
      val docUrl = chosenSubtitles?.get("documentUrl") as? String
      if (docUrl != null && !docUrl.substringBefore('?').lowercase().let { it.endsWith(".ass") || it.endsWith(".ssa") }) {
        subtitles.apply(chosenSubtitles, source)
        return
      }
      if (assRequest.embeddedPresent) {
        subtitles.invalidate()
        pendingAssSubtitle = assRequest
        applyPendingAssSubtitle()
        return
      }
      subtitles.invalidate()
      emit("subtitleStatus", "Styled ASS subtitles require native libass.")
      return
    }
    clearAssSubtitles()
    val bitmapRequest = PorticoMedia3BitmapSubtitles.parseRequest(chosenSubtitles)
    if (bitmapRequest != null && bitmapRequest.embeddedPresent) {
      subtitles.invalidate()
      if (appliedBitmapSubtitleKey != bitmapRequest.key || !bitmapSubtitleActive) {
        bitmapSubtitleActive = false
        player?.let { engine ->
          val params = engine.trackSelectionParameters
          val hasTextOverride = params.overrides.values.any { it.type == C.TRACK_TYPE_TEXT }
          if (!params.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT) || hasTextOverride) {
            engine.trackSelectionParameters = params.buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build()
          }
        }
        updateBitmapCues(emptyList())
        pendingBitmapSubtitle = bitmapRequest
        appliedBitmapSubtitleKey = null
        applyPendingBitmapSubtitle()
      }
      return
    }
    if (bitmapRequest != null) {
      clearBitmapSubtitles()
      if (chosenSubtitles?.get("documentUrl") is String) {
        subtitles.apply(chosenSubtitles, source)
      } else {
        subtitles.invalidate()
        emit("subtitleStatus", "Selected bitmap subtitle track is unavailable.")
      }
      return
    }
    clearBitmapSubtitles()
    subtitles.apply(chosenSubtitles, source)
  }

  private fun clearAssSubtitles(releaseNativeHandle: Boolean = false) {
    val hadState = libassSubtitleActive || pendingAssSubtitle != null || appliedAssSubtitleKey != null || assSsaFallbackActive
    assLocalReadGeneration++
    pendingAssSubtitle = null
    appliedAssSubtitleKey = null
    val wasFallback = assSsaFallbackActive
    assSsaFallbackActive = false
    libass.disable(releaseNativeHandle = releaseNativeHandle)
    if (hadState && !bitmapSubtitleActive) {
      player?.let { engine ->
        val params = engine.trackSelectionParameters
        val hasTextOverride = params.overrides.values.any { it.type == C.TRACK_TYPE_TEXT }
        if (!params.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT) || hasTextOverride) {
          engine.trackSelectionParameters = params.buildUpon()
              .clearOverridesOfType(C.TRACK_TYPE_TEXT)
              .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
              .build()
        }
      }
    }
    if (wasFallback && subtitleCue.text.isNotEmpty()) {
      subtitleCue = PorticoSubtitleSelection.Display("", italic = false, top = false)
    }
    if (hadState) {
      subtitleListeners.toList().forEach { it() }
    }
  }

  /** Enable and select an embedded ASS/SSA track in Media3 (via native libass or built-in SsaParser fallback). */
  private fun applyPendingAssSubtitle() {
    val request = pendingAssSubtitle ?: return
    if (!request.embeddedPresent) return
    val engine = player ?: return
    if (appliedAssSubtitleKey == request.key) return
    if (engine.playbackState == Player.STATE_IDLE) return
    val textGroups = engine.currentTracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
    if (textGroups.isEmpty() && engine.playbackState != Player.STATE_READY) return
    val candidates = ArrayList<PorticoMedia3AssSubtitles.Candidate<Triple<androidx.media3.common.TrackGroup, Int, androidx.media3.common.Format>>>()
    for (group in textGroups) {
      for (i in 0 until group.length) {
        val fmt = group.getTrackFormat(i)
        candidates.add(PorticoMedia3AssSubtitles.Candidate.fromFormat(Triple(group.mediaTrackGroup, i, fmt), fmt))
      }
    }
    when (val match = PorticoMedia3AssSubtitles.match(candidates, request)) {
      is PorticoMedia3AssSubtitles.Result.Matched -> {
        val (trackGroup, trackIndex, matchedFormat) = match.payload
        appliedAssSubtitleKey = request.key
        val (fonts, fontReader) = attachedFonts(request)
        val usingLibass = libass.isAvailable() && libass.activateEmbeddedTrack(matchedFormat, request.offsetMs, fonts, fontReader)
        assSsaFallbackActive = !usingLibass
        engine.trackSelectionParameters = engine.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .addOverride(TrackSelectionOverride(trackGroup, listOf(trackIndex)))
            .build()
        emit("subtitleStatus", "")
        subtitleListeners.toList().forEach { it() }
      }
      is PorticoMedia3AssSubtitles.Result.Unmapped -> {
        if (engine.playbackState != Player.STATE_READY) return
        if (libass.isAvailable() && request.sidecarUrl != null) {
          startSidecarAssSubtitle(request)
          return
        }
        appliedAssSubtitleKey = request.key
        assSsaFallbackActive = false
        emit("subtitleStatus", "Selected ASS subtitle track is unavailable.")
      }
    }
  }

  /**
   * The fonts the title's styled subtitles are drawn in, and what reads them: beside the media on
   * its own server for a stream, or beside the file for a download. An address anywhere else is
   * left out.
   */
  private fun attachedFonts(request: PorticoMedia3AssSubtitles.Request): Pair<List<Pair<String, String>>, DataSource.Factory> {
    val media = source?.let { parse(it) }
    if (media?.scheme?.lowercase() == "file") {
      val fonts = request.fonts.mapNotNull { ref -> parse(ref.url)?.takeIf { allowedLocalSource(it) }?.let { ref.name to it.toString() } }
      return fonts to FileDataSource.Factory()
    }
    val fonts = if (media == null) emptyList() else request.fonts.mapNotNull { ref ->
      PorticoPlaybackSupport.resolveUri(ref.url, media)?.takeIf { PorticoPlaybackSupport.subtitleFileBelongs(it, media) }?.let { ref.name to it.toString() }
    }
    return fonts to OkHttpDataSource.Factory(mediaClient)
  }

  /** Loads a sidecar `.ass`/`.ssa` URL (remote via authenticated OkHttp or local download file). */
  private fun startSidecarAssSubtitle(request: PorticoMedia3AssSubtitles.Request) {
    val rawUrl = request.sidecarUrl
    val mediaUri = source?.let { parse(it) }
    val targetUri = rawUrl?.let { if (mediaUri != null) PorticoPlaybackSupport.resolveUri(it, mediaUri) else parse(it) }
    if (targetUri == null || mediaUri == null) {
      appliedAssSubtitleKey = request.key
      emit("subtitleStatus", "The subtitle address does not belong to this playback session.")
      return
    }
    if (targetUri.scheme?.lowercase() == "file") {
      if (mediaUri.scheme?.lowercase() != "file" || !allowedLocalSource(targetUri) || !allowedLocalSource(mediaUri)) {
        appliedAssSubtitleKey = request.key
        emit("subtitleStatus", "The subtitle address does not belong to this playback session.")
        return
      }
      appliedAssSubtitleKey = request.key
      val generation = ++assLocalReadGeneration
      val path = targetUri.path ?: return
      val localFonts = request.fonts.mapNotNull { ref ->
        val fUri = parse(ref.url)
        if (fUri != null && allowedLocalSource(fUri) && fUri.path != null) ref.name to File(fUri.path!!) else null
      }
      Thread({
        val data = try {
          val file = File(path)
          if (file.length() in 1..(16L * 1024 * 1024)) file.readBytes() else null
        } catch (_: Exception) { null }
        val fonts = localFonts.mapNotNull { (name, file) ->
          try {
            if (file.length() in 1..(8L * 1024 * 1024)) PorticoLibassController.FontAttachment(name, file.readBytes()) else null
          } catch (_: Exception) { null }
        }
        main.post {
          if (invalidated || generation != assLocalReadGeneration) return@post
          if (data == null || !libass.loadSidecarData(data, fonts, request.offsetMs)) {
            emit("subtitleStatus", "Subtitles could not be read from this download.")
          } else {
            emit("subtitleStatus", "")
          }
        }
      }, "portico-libass-local").start()
      return
    }
    if (!PorticoPlaybackSupport.subtitleFileBelongs(targetUri, mediaUri)) {
      appliedAssSubtitleKey = request.key
      emit("subtitleStatus", "The subtitle address does not belong to this playback session.")
      return
    }
    val (fonts, reader) = attachedFonts(request)
    appliedAssSubtitleKey = request.key
    libass.loadSidecarUrl(
        url = targetUri.toString(),
        dataSourceFactory = reader,
        fontUrls = fonts,
        offsetMs = request.offsetMs,
        onStatus = { status -> emit("subtitleStatus", status) },
    )
  }

  private fun clearBitmapSubtitles() {
    val hadPendingOrActive = bitmapSubtitleActive || pendingBitmapSubtitle != null || appliedBitmapSubtitleKey != null
    bitmapSubtitleActive = false
    pendingBitmapSubtitle = null
    appliedBitmapSubtitleKey = null
    player?.let { engine ->
      val params = engine.trackSelectionParameters
      val hasTextOverride = params.overrides.values.any { it.type == C.TRACK_TYPE_TEXT }
      if (!params.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT) || hasTextOverride) {
        engine.trackSelectionParameters = params.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .build()
      }
    }
    if (bitmapSubtitleCues.isNotEmpty() || hadPendingOrActive) {
      updateBitmapCues(emptyList())
    }
  }

  private fun updateBitmapCues(next: List<Cue>) {
    if (next == bitmapSubtitleCues) return
    bitmapSubtitleCues = next
    subtitleListeners.toList().forEach { it() }
  }

  /** Enable and select an embedded PGS / VobSub / DVB track inside Media3 via ordinal + metadata matching. */
  private fun applyPendingBitmapSubtitle() {
    val request = pendingBitmapSubtitle ?: return
    val engine = player ?: return
    if (appliedBitmapSubtitleKey == request.key) return
    if (engine.playbackState == Player.STATE_IDLE) return
    val textGroups = engine.currentTracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
    if (textGroups.isEmpty() && engine.playbackState != Player.STATE_READY) return
    val candidates = ArrayList<PorticoMedia3BitmapSubtitles.Candidate<Pair<androidx.media3.common.TrackGroup, Int>>>()
    for (group in textGroups) {
      for (i in 0 until group.length) {
        candidates.add(PorticoMedia3BitmapSubtitles.Candidate.fromFormat(Pair(group.mediaTrackGroup, i), group.getTrackFormat(i)))
      }
    }
    when (val match = PorticoMedia3BitmapSubtitles.match(candidates, request)) {
      is PorticoMedia3BitmapSubtitles.Result.Matched -> {
        val chosen = match.payload
        bitmapSubtitleActive = true
        appliedBitmapSubtitleKey = request.key
        engine.trackSelectionParameters = engine.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .addOverride(TrackSelectionOverride(chosen.first, listOf(chosen.second)))
            .build()
        emit("subtitleStatus", "")
      }
      is PorticoMedia3BitmapSubtitles.Result.Unmapped -> {
        if (engine.playbackState != Player.STATE_READY) return
        android.util.Log.w("PorticoPlayback", "Media3 bitmap subtitle unmapped (kind=${request.kind}, ordinal=${request.ordinal}, reason=${match.reason})")
        bitmapSubtitleActive = false
        appliedBitmapSubtitleKey = request.key
        engine.trackSelectionParameters = engine.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .build()
        updateBitmapCues(emptyList())
        emit("subtitleStatus", "Selected bitmap subtitle track is unavailable.")
      }
    }
  }

  // --- matching the display (television) ---------------------------------------------------

  private fun clearDisabledFrameRate() {
    if (command?.get("matchFrameRate") != "off") return
    val target = votedFrameSurface
    frameRateClear?.let { main.removeCallbacks(it) }
    frameRateClear = null
    if (target == null || !target.isValid || Build.VERSION.SDK_INT < 30) {votedFrameSurface = null; frameRateVoted = false; return}
    try {
      target.setFrameRate(0f, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT)
      frameRateVoted = false
      votedFrameSurface = null
    } catch (_: Exception) {}
  }

  private fun voteFrameRate(target: Surface, fps: Float): Boolean {
    clearDisabledFrameRate()
    if (Build.VERSION.SDK_INT < 30 || command?.get("matchFrameRate") == "off") return false
    return try {
      val previous = votedFrameSurface
      if (previous != null && previous !== target && previous.isValid) previous.setFrameRate(0f, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT)
      if (Build.VERSION.SDK_INT >= 31) target.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE, Surface.CHANGE_FRAME_RATE_ALWAYS)
      else target.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE)
      frameRateVoted = true
      votedFrameSurface = target
      true
    } catch (_: Exception) { false }
  }

  /** The display goes back to its own rate a moment after playback is left, not between two episodes. */
  private fun scheduleFrameRateClear() {
    frameRateClear?.let { main.removeCallbacks(it) }
    if (votedFrameSurface == null) return
    val work = Runnable {
      frameRateClear = null
      val target = votedFrameSurface
      if (lease != null && player?.currentMediaItem != null) return@Runnable
      frameRateVoted = false
      votedFrameSurface = null
      if (target == null || !target.isValid || Build.VERSION.SDK_INT < 30) return@Runnable
      try { target.setFrameRate(0f, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT) } catch (_: Exception) {}
    }
    frameRateClear = work
    main.postDelayed(work, 2000)
  }

  /**
   * On a television, before a title is announced ready: the display is asked to match the
   * title's frame rate (the system's own request, so its "match content frame rate" setting
   * decides, Android 11 and later), and the title is held while the television may be changing
   * mode, so its opening seconds are not played into a screen that is renegotiating. An HDR title
   * on a television that shows HDR is held a moment after its first picture as well: that is when
   * the television changes to HDR. Bounded (10 s), once for each load, never for music, and never
   * on a phone or tablet, which change rate without a break. `done` runs when the wait is over;
   * false means there is nothing to wait for.
   */
  private fun matchDisplay(deadline: Long = SystemClock.elapsedRealtime() + 10_000, done: () -> Unit): Boolean {
    val engine = player ?: return false
    if (displayHold) return true
    val item = itemInstanceId
    if (!TelevisionDisplay.isTelevision || listeningOwner != null || displayMatchedItem == item) return false
    val format = engine.videoFormat ?: return false
    val displays = context.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager ?: return false
    val display = displays.getDisplay(Display.DEFAULT_DISPLAY) ?: return false
    val transfer = format.colorInfo?.colorTransfer
    val hdrTitle = transfer == C.COLOR_TRANSFER_ST2084 || transfer == C.COLOR_TRANSFER_HLG
    val hdrScreen = try { @Suppress("DEPRECATION") (display.hdrCapabilities?.supportedHdrTypes?.isNotEmpty() == true) } catch (_: Exception) { false }
    val hdrSwitch = hdrTitle && hdrScreen
    // The viewer's setting, where the system has one (Android 12): never, only when the picture
    // does not break, or always.
    val preference = if (Build.VERSION.SDK_INT >= 31) displays.matchContentFrameRateUserPreference else null
    val never = command?.get("matchFrameRate") == "off" || preference == DisplayManager.MATCH_CONTENT_FRAMERATE_NEVER
    val fps = format.frameRate.takeIf { it.isFinite() && it >= 1f && it <= 240f }
    val target = try { displaySurface?.invoke() } catch (_: Exception) { null }
    clearDisabledFrameRate()
    if (Build.VERSION.SDK_INT >= 30 && !never && fps != null && (target == null || !target.isValid) && !backgroundHold) {
      // READY can arrive before React has mounted the surface. Keep the opening frame until
      // there is somewhere to make the rate request, within the same bounded startup wait.
      val wait = ++displayWait
      val until = deadline
      displayHold = true
      engine.playWhenReady = false
      val poll = object : Runnable {
        override fun run() {
          if (invalidated || displayWait != wait || itemInstanceId != item || !displayHold) return
          val surface = try { displaySurface?.invoke() } catch (_: Exception) { null }
          if (surface?.isValid == true) {
            displayHold = false
            if (!matchDisplay(until, done)) done()
          } else if (SystemClock.elapsedRealtime() >= until || backgroundHold) {
            displayHold = false
            displayMatchedItem = item
            done()
          } else main.postDelayed(this, 50)
        }
      }
      main.postDelayed(poll, 50)
      return true
    }
    displayMatchedItem = item
    val before = display.mode
    val voted = !never && fps != null && target != null && target.isValid && voteFrameRate(target, fps)
    val mayBreak = voted && preference != DisplayManager.MATCH_CONTENT_FRAMERATE_SEAMLESSS_ONLY
    if (!mayBreak && !hdrSwitch) return false
    val wait = ++displayWait
    displayHold = true
    // Nothing plays while the television may be switching.
    engine.playWhenReady = false
    var settled = false
    var listener: DisplayManager.DisplayListener? = null
    val settle = {
      if (!settled) {
        settled = true
        listener?.let { displays.unregisterDisplayListener(it) }
        if (displayWait == wait && displayHold && itemInstanceId == item) {
          displayHold = false
          done()
        }
      }
    }
    var switching = false
    listener = object : DisplayManager.DisplayListener {
      override fun onDisplayAdded(displayId: Int) {}
      override fun onDisplayRemoved(displayId: Int) {}
      override fun onDisplayChanged(displayId: Int) {
        if (displayId != Display.DEFAULT_DISPLAY || switching) return
        val now = display.mode
        if (now.modeId == before.modeId && Math.abs(now.refreshRate - before.refreshRate) < 0.01f) return
        switching = true
        // A switch the television makes without renegotiating its connection shows no break;
        // any other needs a moment before its picture is steady.
        val seamless = Build.VERSION.SDK_INT >= 31 && before.alternativeRefreshRates.any { Math.abs(it - now.refreshRate) < 0.01f }
        main.postDelayed({ settle() }, if (seamless) 100 else 2000)
      }
    }
    displays.registerDisplayListener(listener, main)
    // No switch begins when the television is already in the right mode. An HDR title is given
    // its first picture first, and then the time a television takes to change to HDR.
    val quiet = object : Runnable {
      var waited = 0
      override fun run() {
        if (settled || switching) return
        waited += 250
        val shown = firstFrameItem == item
        if (hdrSwitch && !shown && waited < 3000) { main.postDelayed(this, 250); return }
        if (hdrSwitch && shown) { main.postDelayed({ if (!switching) settle() }, 1500); return }
        if (waited >= 1000) settle() else main.postDelayed(this, 250)
      }
    }
    main.postDelayed(quiet, 250)
    main.postDelayed({ settle() }, (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0))
    return true
  }

  /** Restore the retained position on this exact lease, session and presentation, then resume the desired state. */
  private fun applyRouteResume() {
    val engine = player ?: return
    if (!routeResume || routeSuspended || routeSeeking || routeFailed || localAudioSelection.failed || engine.playbackState != Player.STATE_READY) return
    val target = routePosition
    if (timelineOriginMs != null) {
      val position = linearTarget(target) ?: return
      routeSeeking = true
      engine.playWhenReady = false
      engine.seekTo(position)
      val epoch = routeEpoch
      main.postDelayed({ if (routeEpoch == epoch && routeSeeking) settleRoute(target) }, 1500)
      return
    }
    settleRoute(target)
  }

  private fun seekLandingTolerance(): Double {
    val hls = timelineOriginMs != null || source?.substringBefore('?')?.endsWith(".m3u8", ignoreCase = true) == true
    return if (hls) 4.0 else 2.5
  }

  private fun settleRoute(target: Double) {
    routeSeeking = false
    val actual = sourcePosition()
    val tolerance = if (timelineOriginMs != null) 5.0 else 3.0
    if (!actual.isFinite() || Math.abs(actual - target) > tolerance) {
      routeResume = false; routeFailed = true; routeEpoch++
      player?.playWhenReady = false
      emit("error", "The previous playback position is unavailable on this connection. Your position has been retained.")
      return
    }
    routeResume = false
    if (!localAudioSelection.holdsPlayback && !localAudioSelection.failed) { readyAnnounced = true; emit("ready", null) }
    applyIntent()
  }

  private fun applyPendingSeek() {
    val engine = player ?: return
    val pending = command?.get("pendingSeek") as? Map<*, *> ?: return
    if (routeSuspended || routeResume || routeSeeking || engine.playbackState == Player.STATE_IDLE || engine.currentMediaItem == null) return
    val revision = number(pending["revision"])!!.toLong()
    if (revision == seekRevision) repeatSeekAnswer(revision, pending)
    if (revision <= seekRevision) return
    val target = number(pending["positionSeconds"]) ?: return
    val position = if (timelineOriginMs != null) linearTarget(target) ?: return else { if (target < 0) return; (target * 1000).toLong() }
    if (seeking && seekCoalesce == null) {
      // Coalesce rapid scrub seeks while an earlier seek is still settling.
      val run = Runnable {
        seekCoalesce = null
        applyPendingSeek()
      }
      seekCoalesce = run
      main.postDelayed(run, 50)
      return
    }
    seekCoalesce?.let { main.removeCallbacks(it) }
    seekCoalesce = null
    seekRevision = revision
    seeking = true
    engine.playWhenReady = false
    seekWait = SeekWait(revision, target, currentBinding, intentId, itemInstanceId)
    // An MP3 opened before its seek index arrived is opened again at the position once it has:
    // Media3 alone only guesses an MP3's places, the index lands exactly. A queued next item
    // (gapless music) keeps the ordinary seek.
    val reopen = unindexedMedia
    if (reopen != null && timelineOriginMs == null && engine.mediaItemCount == 1 && PorticoSeekIndex.cached(reopen) != null) {
      unindexedMedia = null
      // Reopen the exact originally issued source tag; no tag is reconstructed after the index await.
      engine.setMediaItem(buildAudioMediaItem(Uri.parse(reopen), planOf(command?.get("audioRender")), tag = audioSources[engine]), position)
      engine.prepare()
      return
    }
    val parts = localParts()
    if (parts.isEmpty()) engine.seekTo(position)
    else { val (item, at) = PorticoLocalParts.target(parts, target); engine.seekTo(item, at) }
  }

  /**
   * JavaScript ignores every fact sent under a command older than its newest one while a seek is
   * pending. A command that crosses the answer on its way (subtitles or audio chosen while the
   * title is still starting) therefore loses `ready` and `seekApplied`, still names the seek, and
   * would hold the player paused for good, because this seek is never issued again. Such a command
   * is answered once more, under its own revision.
   */
  private fun repeatSeekAnswer(revision: Long, pending: Map<*, *>) {
    if (seeking || seekWait != null || !readyAnnounced || commandRevision <= seekAnsweredAt || player?.playbackState != Player.STATE_READY) return
    val target = number(pending["positionSeconds"]) ?: return
    emit("ready", null)
    seekWait = SeekWait(revision, target, currentBinding, intentId, itemInstanceId)
    finishSeek()
  }

  private fun localParts() = downloadedParts

  private fun finishSeek() {
    val wait = seekWait ?: return
    val current = command?.get("pendingSeek") as? Map<*, *>
    seekWait = null
    // The player has landed whoever asked. A session planned again in place answers under its own
    // binding (repeatSeekAnswer); leaving `seeking` set here would hold it paused with nothing to clear it.
    seeking = false
    if (currentBinding != wait.binding || intentId != wait.intent || itemInstanceId != wait.item || seekRevision != wait.revision ||
        current == null || number(current["revision"])?.toLong() != wait.revision) return
    seekAnsweredAt = commandRevision
    val observed = sourcePosition()
    val applied = observed.isFinite() && Math.abs(observed - wait.target) <= seekLandingTolerance()
    // A file the player cannot seek in at all (a Matroska file with no index, some transport
    // streams) lands at its start whatever is asked. That is the player being unable to play this
    // file as it was given, not a position that will be there in a moment: the server is told,
    // and delivers the title another way (repackaged, with a timeline that seeks) at the place
    // asked for. A download has no other way and keeps the plain answer.
    val engine = player
    if (!applied && engine != null && timelineOriginMs == null && listeningOwner == null && !engine.isCurrentMediaItemSeekable &&
        engine.playbackState == Player.STATE_READY && source?.startsWith("file:") != true) {
      val fact = HashMap<String, Any?>()
      fact["instanceId"] = instanceId
      fact["type"] = "error"
      fact["intentId"] = wait.intent.toDouble()
      fact["position"] = wait.target
      fact["paused"] = true
      fact["networkError"] = false
      fact["deliveryError"] = false
      fact["httpStatus"] = 0.0
      fact["hasPlayed"] = hasPlayed
      fact["uncertain"] = false
      fact["engineCode"] = "source_not_supported"
      fact["errorDetail"] = "The file has no index to seek by."
      fact["error"] = "This media could not be played. Check its format or try again."
      fact.putAll(rateFacts())
      engine.playWhenReady = false
      publish(fact)
      return
    }
    val fact = HashMap<String, Any?>()
    fact["instanceId"] = instanceId
    fact["type"] = if (applied) "seekApplied" else "seekFailed"
    fact["intentId"] = wait.intent.toDouble()
    fact["seekRevision"] = wait.revision.toDouble()
    fact["position"] = if (observed.isFinite()) observed else 0.0
    fact["paused"] = isPaused()
    fact["error"] = if (applied) "" else "That position is not available yet. Try seeking again."
    fact.putAll(rateFacts())
    publish(fact)
  }

  private fun applyIntent() {
    val engine = player ?: return
    val pending = command?.get("pendingSeek") is Map<*, *>
    if (desiredPaused || audioTrackUnmappedHold || seeking || pending || displayHold || localAudioSelection.holdsPlayback || localAudioSelection.failed || (!readyAnnounced && listeningOwner == null) || routeSuspended || routeResume || routeSeeking || routeFailed || (backgroundHold && listeningOwner == null) || (listeningOwner != null && !listeningAllowed)) {
      engine.playWhenReady = false
      incoming?.playWhenReady = false
    } else if (heldAtEnd) {
      // Waiting at the end of a track for the commit: nothing to play yet.
    } else if (engine.playbackState == Player.STATE_READY || engine.playbackState == Player.STATE_BUFFERING) {
      val rate = desiredRate()
      if (isSupportedRate(rate)) {
        if (Math.abs(engine.playbackParameters.speed - rate.toFloat()) > 0.0001f) engine.setPlaybackSpeed(rate.toFloat())
        engine.playWhenReady = true
        incoming?.let { it.setPlaybackSpeed(rate.toFloat()); it.playWhenReady = true }
      } else engine.playWhenReady = false
    }
    emit("rateStatus", null)
  }

  // --- leaving the screen ------------------------------------------------------------------

  /**
   * The app left the screen (Home on a television, the screen switched off) and the picture is
   * not in a Picture in Picture window, which would have kept the activity on screen. A video
   * stops: its sound must not carry on behind the launcher. JavaScript is told, so its intent
   * becomes "paused" and one press continues when the viewer comes back. Music and audiobooks
   * (the listening owner's, or a file with no picture) play on.
   */
  private fun enteredBackground() {
    val engine = player
    if (lease == null || listeningOwner != null || engine == null || engine.currentMediaItem == null) return
    val tracks = engine.currentTracks
    if (!tracks.isEmpty && !tracks.isTypeSelected(C.TRACK_TYPE_VIDEO)) return
    backgroundHold = true
    val wasPlaying = !desiredPaused
    engine.playWhenReady = false
    if (wasPlaying) emit("systemPaused", null, mapOf("paused" to true, "reason" to "background"))
    waitToRelease()
  }

  private fun enteredForeground() {
    if (!backgroundHold) return
    backgroundHold = false
    main.removeCallbacks(backgroundRelease)
    if (lease != null) { prepareHeldVideo(); applyIntent() }
  }

  private fun waitToRelease() {
    main.removeCallbacks(backgroundRelease)
    main.postDelayed(backgroundRelease, if (PorticoDeviceMemory.isLow(context)) LOW_MEMORY_BACKGROUND_GRACE_MS else BACKGROUND_GRACE_MS)
  }

  /**
   * A video waiting behind another app gives back its buffer, its decoders and the subtitle
   * renderer: after a while, or at once when the system asks for memory. Holding them makes this
   * app the one the system ends first, and then the whole app starts again and not only the film.
   * The item stays in the player at its place, so the position is still true and coming back
   * prepares the same source ([prepareHeldVideo]). Main thread.
   */
  fun releaseInBackground() {
    main.removeCallbacks(backgroundRelease)
    val engine = player ?: return
    if (!backgroundHold || heldVideo != null || lease == null || listeningOwner != null || engine.currentMediaItem == null) return
    if (engine.playbackState == Player.STATE_IDLE || engine.playbackState == Player.STATE_ENDED) return
    // A place still being sought, or a source still being opened, has no settled position to keep.
    if (!readyAnnounced || seeking || routeSuspended || routeResume || routeSeeking || routeFailed || displayHold ||
        localAudioSelection.holdsPlayback || localAudioSelection.failed || command?.get("pendingSeek") is Map<*, *>) { waitToRelease(); return }
    @Suppress("UNCHECKED_CAST") val localAudio = command?.get("localAudioTrack") as? Map<String, Any?>
    heldVideo = HeldVideo(sourcePosition(), if (source?.startsWith("file://") == true) localAudioSelection.retain(localAudio) else null)
    engine.stop()
    clearBitmapSubtitles()
    clearAssSubtitles(releaseNativeHandle = true)
    libass.clearEmbeddedTracks()
  }

  /** The app is back: the released video is prepared where it was, and stays paused until it is played. */
  private fun prepareHeldVideo() {
    val held = heldVideo ?: return
    heldVideo = null
    val engine = player ?: return
    if (engine.currentMediaItem == null || engine.playbackState != Player.STATE_IDLE) return
    held.audio?.let { localAudioSelection.restore(it, engine, itemInstanceId) }
    if (timelineOriginMs != null) {
      // The channel's window has moved on; its old place is looked for when the window is read.
      heldLivePosition = held.position.takeIf { it.isFinite() }
      engine.seekToDefaultPosition()
    } else if (held.position.isFinite()) seekEngine(engine, held.position)
    engine.prepare()
    applySubtitles(scoped(command?.get("subtitles")))
  }

  /** Back to the place a channel was left at, when its window still has it; otherwise it goes on from the live edge. */
  private fun restoreLivePosition() {
    val position = heldLivePosition ?: return
    heldLivePosition = null
    if (timelineOriginMs == null) return
    linearTarget(position)?.takeIf { it >= 0 }?.let { player?.seekTo(it) }
  }

  private fun seekEngine(engine: ExoPlayer, seconds: Double) {
    val parts = localParts()
    if (parts.isEmpty()) engine.seekTo((seconds * 1000).toLong())
    else { val (item, at) = PorticoLocalParts.target(parts, seconds); engine.seekTo(item, at) }
  }

  // --- gapless and crossfade (the version 2 audio plan) ------------------------------------

  private fun settings(): Map<*, *>? = (command?.get("audioRender") as? Map<*, *>)?.get("settings") as? Map<*, *>

  private fun planOf(part: Any?): Map<String, Any?>? {
    @Suppress("UNCHECKED_CAST") return (part as? Map<*, *>)?.get("plan") as? Map<String, Any?>
  }

  /** The same gain choice as PorticoAudioPlan.gain; a missing analysis value is unknown,
   * even though playback correctly uses unity in that case. This alone proves no output. */
  private fun normalizationKnown(plan: Map<*, *>?, effects: Map<*, *>?): Boolean {
    val mode = effects?.get("normalization")
    if (mode != "track" && mode != "album") return false
    val gain = plan?.get("gain") as? Map<*, *> ?: return false
    val db = number(if (mode == "album" && gain["albumDb"] != null) gain["albumDb"] else gain["trackDb"])
    return db != null && db >= -60 && db <= 30
  }

  /**
   * The next track, as the owner has it: prepared (the server reserved it) or committed (the server
   * moved the queue). A prepared track is queued behind the current one and held at the end of the
   * current one; only a commit lets the player cross into it.
   */
  private fun applyRenderEdges(render: Map<String, Any?>?) {
    val engine = player ?: return
    if (render == null || engine.currentMediaItem == null) { if (nextToken != null) dropNext(); return }
    if (incoming == null) {
      val activePlan = planOf(render)
      val effects = settings()
      musicGain(engine, PorticoAudioPlan.gain(activePlan, effects), known = normalizationKnown(activePlan, effects))
    }
    val committed = render["committed"] as? Map<*, *>
    val wanted = committed ?: render["prepared"] as? Map<*, *>
    val token = wanted?.get("token") as? String
    val plan = planOf(wanted)
    if (token == null || plan == null) { if (nextToken != null && committedToken == null) dropNext(); return }
    if (nextToken != token) {
      dropNext()
      engine.addMediaItem(buildAudioMediaItem(Uri.parse(plan["url"] as String), plan, mediaId = token))
      engine.pauseAtEndOfMediaItems = true
      nextToken = token
      nextPlan = plan
      nextQueuedAt = SystemClock.elapsedRealtime()
      preparedSent = false
      commitSent = false
    }
    if (committed != null && committedToken != token) {
      committedToken = token
      preparedSent = true
      commitSent = true
      val effects = settings()
      fadeSeconds = PorticoAudioPlan.transitionSeconds(planOf(render), plan,
          number(effects?.get("crossfadeSeconds")) ?: 0.0, wanted["sameAlbum"] == true,
          effects?.get("smoothTransitions") == true)
      // Consecutive tracks of one album are joined, never crossfaded.
      crossfade = fadeSeconds.isFinite() && fadeSeconds > 0
      if (!crossfade || heldAtEnd) {
        crossfade = false
        engine.pauseAtEndOfMediaItems = false
        // The commit came after the track had run out: cross now.
        if (heldAtEnd) { heldAtEnd = false; main.post { if (player === engine && nextToken == token) { engine.seekToNextMediaItem(); applyIntent() } } }
      }
    }
  }

  /** The reserved track goes: a pause, a seek, a queue change, or a commit that never came. */
  private fun dropNext() {
    val engine = player
    closeIncoming()
    val held = heldAtEnd
    nextToken = null
    nextPlan = null
    committedToken = null
    preparedSent = false
    commitSent = false
    heldAtEnd = false
    crossfade = false
    if (engine != null) {
      if (engine.mediaItemCount > 1) engine.removeMediaItems(1, engine.mediaItemCount)
      engine.pauseAtEndOfMediaItems = false
    }
    // The current track had already run out waiting: it ends now, and the queue moves as usual.
    if (held) emit("ended", null)
  }

  private fun closeIncoming() {
    incoming?.let { it.removeListener(incomingListener); it.release() }
    incoming = null
  }

  /** Twice a second: say when the next track is buffered, when it is time to commit, and start a crossfade. */
  private fun watchEdge() {
    val engine = player ?: return
    val token = nextToken ?: return
    if (engine.playbackState != Player.STATE_READY || seeking || routeResume || routeSuspended) return
    val duration = engine.duration
    if (duration == C.TIME_UNSET || duration <= 0) return
    val rate = Math.max(0.25, engine.playbackParameters.speed.toDouble())
    val remaining = (duration - engine.currentPosition) / 1000.0 / rate
    if (!preparedSent && (engine.bufferedPosition >= duration - 1000 || SystemClock.elapsedRealtime() - nextQueuedAt > 3000)) {
      preparedSent = true
      emit("audioPrepared", null, mapOf("token" to token))
    }
    val fade = number(settings()?.get("crossfadeSeconds")) ?: 0.0
    if (preparedSent && !commitSent && committedToken == null && engine.playWhenReady && remaining <= fade + 2) {
      commitSent = true
      emit("audioCommit", null, mapOf("token" to token))
    }
    if (committedToken == token && crossfade && incoming == null && engine.playWhenReady && remaining * rate <= fadeSeconds) startCrossfade(Math.max(0.2, remaining * rate))
  }

  /** The next track starts on a second player under the end of this one; when the fade is done it is the player. */
  private fun startCrossfade(seconds: Double) {
    val plan = nextPlan ?: return
    // Built like the player itself (the memory limit on a small device, the cap at the screen's
    // size): when the fade is done it is the player.
    val deck = build(music = true, ownsFocus = false)
    musicGain(deck, 0f)
    deck.addListener(incomingListener)
    deck.setMediaItem(buildAudioMediaItem(Uri.parse(plan["url"] as String), plan))
    deck.setPlaybackSpeed(player?.playbackParameters?.speed ?: 1f)
    deck.prepare()
    deck.playWhenReady = true
    incoming = deck
    fadeSeconds = seconds
    fadeStartedAt = 0L
    main.post(fadeTick)
  }

  private val incomingListener = object : Player.Listener {
    override fun onPlayerError(error: PlaybackException) {
      // The successor could not start under the fade: the owner starts it as an ordinary track.
      val token = nextToken
      closeIncoming()
      if (token != null) emit("audioPreparationFailed", "The next track could not be buffered.", mapOf("token" to token))
    }
  }

  private val fadeTick = object : Runnable {
    override fun run() {
      val deck = incoming ?: return
      val old = player ?: return
      if (deck.isPlaying && fadeStartedAt == 0L) fadeStartedAt = SystemClock.elapsedRealtime()
      val rate = Math.max(0.25, old.playbackParameters.speed.toDouble())
      val t = if (fadeStartedAt == 0L) 0.0 else Math.min(1.0, (SystemClock.elapsedRealtime() - fadeStartedAt) / 1000.0 * rate / fadeSeconds)
      val effects = settings()
      val outgoingPlan = planOf(command?.get("audioRender"))
      val arrivingPlan = nextPlan
      val outgoing = PorticoAudioPlan.gain(outgoingPlan, effects)
      val arriving = PorticoAudioPlan.gain(arrivingPlan, effects)
      musicGain(old, outgoing, Math.cos(t * Math.PI / 2), normalizationKnown(outgoingPlan, effects))
      musicGain(deck, arriving, Math.sin(t * Math.PI / 2), normalizationKnown(arrivingPlan, effects))
      val over = t >= 1 || (fadeStartedAt != 0L && (heldAtEnd || old.playbackState == Player.STATE_ENDED))
      if (!over) { main.postDelayed(this, 40); return }
      // The new track is the player from here: position, facts and the next edge are its own.
      val token = nextToken ?: return
      deck.removeListener(incomingListener)
      incoming = null
      old.removeListener(listener)
      old.release()
      musicGain(deck, arriving, known = normalizationKnown(arrivingPlan, effects))
      deck.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
      deck.addListener(listener)
      player = deck
      playerIsDeck = true
      finishEdge(token)
      attachmentListeners.toList().forEach { it() }
    }
  }

  private fun finishEdge(token: String) {
    enginePlan = nextPlan?.get("id") as? String
    nextToken = null
    nextPlan = null
    committedToken = null
    preparedSent = false
    commitSent = false
    heldAtEnd = false
    crossfade = false
    player?.pauseAtEndOfMediaItems = false
    lastProgress = ""
    emit("audioBoundary", null, mapOf("token" to token))
  }

  // --- the listening owner -------------------------------------------------------------------

  /** What the owner reports and decides from: the engine's clock and readiness under the current binding. */
  fun listeningSnapshot(): MutableMap<String, Any?> {
    val engine = player
    val position = sourcePosition()
    val loaded = engine != null && engine.currentMediaItem != null
    val state = engine?.playbackState ?: Player.STATE_IDLE
    val ready = loaded && (state == Player.STATE_READY || state == Player.STATE_ENDED)
    val rates = rateFacts()
    val snapshot = hashMapOf<String, Any?>(
        "binding" to currentBinding,
        "commandRevision" to commandRevision.toDouble(),
        "positionSeconds" to (if (position.isFinite()) Math.max(0.0, position) else 0.0),
        "observed" to (loaded && position.isFinite() && (ready || (state == Player.STATE_BUFFERING && readyAnnounced))),
        "ready" to ready,
        "seeking" to (seeking || command?.get("pendingSeek") is Map<*, *>),
        "effectiveRate" to rates["effectiveRate"],
        "supportedRates" to RATES,
        "rateWaiting" to rates["rateWaiting"],
        "rateError" to rates["rateError"],
        "rendering" to (enginePlan != null))
    // The source was stamped before decoding, and the coefficient was captured inside apply.
    // Current state is only a publication fence, never the producer of an accepted buffer's tag.
    val plan = planOf(command?.get("audioRender"))
    val witness = engine?.let { audioGains[it]?.currentWitness() }
    if (witness != null && witness.stream.source === audioSources[engine] &&
        witness.stream.source.matches(currentBinding, plan) && enginePlan == plan?.get("id") &&
        state == Player.STATE_READY && engine?.isPlaying == true && incoming == null &&
        !seeking && command?.get("pendingSeek") == null && !routeSuspended && !routeResume &&
        !routeSeeking && !routeFailed && listeningRouteReady && listeningAllowed) {
      val db = 20.0 * Math.log10(witness.coefficient.toDouble())
      if (db.isFinite() && db >= -60.0 && db <= 30.0) {
        snapshot["levelingApplied"] = true
        snapshot["levelingGainDb"] = db
      }
    }
    val sourceRate = number(plan?.get("sampleRate"))?.toInt()?.takeIf { it > 0 } ?: 0
    val openedRate = if (ready && engine != null) (engine.audioFormat?.sampleRate?.takeIf { it > 0 } ?: 0) else 0
    snapshot["audioPath"] = PorticoAudioSampleRate.facts(context, PorticoAudioSampleRate.mode, sourceRate, null, openedRate)
    return snapshot
  }

  /** The owner's whole intent for the engine: what plays, whether it may, where it starts, and its audio plan. */
  fun listeningOwner(owner: String, state: Map<String, Any?>, origin: String, allowed: Boolean, seek: Map<String, Any?>?, render: Map<String, Any?>?) {
    if (listeningOwner != owner) {
      player?.playWhenReady = false; incoming?.playWhenReady = false
      // A prior video player's sink cannot apply the listening PCM gain.
      player?.takeIf { !audioGains.containsKey(it) }?.let { old ->
        unload(); retirePlayer(old); player = null; source = null
      }
    }
    listeningOwner = owner
    listeningState = state
    listeningOrigin = origin
    listeningAllowed = allowed
    listeningSeek = seek
    listeningRender = render
    if (!allowed) { player?.playWhenReady = false; incoming?.playWhenReady = false }
    applyListeningCommand(null)
  }

  fun clearListeningOwner(owner: String) {
    if (listeningOwner != owner) return
    player?.playWhenReady = false
    listeningAllowed = false
    listeningOwner = null
    listeningAttachment = null
    listeningState = null
    listeningOrigin = ""
    listeningSeek = null
    listeningRender = null
    // Retire the transport too: a command kept from before the pause must not restart the player.
    lease?.let { release(it) }
    // A listening/crossfade sink must not become the next video's sink or buffer policy.
    player?.let { old -> retirePlayer(old) }
    player = null
    playerIsDeck = false
    attachmentListeners.toList().forEach { it() }
  }

  /** A clean engine under the same lease: a retry, or a committed track started as an ordinary one. */
  fun resetListeningEngine(owner: String) {
    if (listeningOwner != owner) return
    listeningAttachment = currentBinding?.let { mapOf("binding" to it) } ?: listeningAttachment
    subtitles.invalidate()
    clearBitmapSubtitles()
    clearAssSubtitles()
    libass.clearEmbeddedTracks()
    audioSelection.invalidate()
    resetItemRecoveryBudgets()
    unload()
    source = null
    currentBinding = null
    command = null
    seeking = false
    seekWait = null
    seekRevision = -1
    acceptedSeekRevision = -1
    seekRetired = false
    routeSuspended = false
    routeResume = false
    routeSeeking = false
    routeFailed = false
    attachmentListeners.toList().forEach { it() }
  }

  fun listeningRoute(owner: String, ready: Boolean, revision: Long) {
    if (listeningOwner != null && (listeningOwner != owner || revision < listeningRouteRevision)) return
    listeningRouteRevision = revision
    listeningRouteReady = ready
    if (!ready) { player?.playWhenReady = false; incoming?.playWhenReady = false }
  }

  /** The owner's state as the command JavaScript would have sent, under the lease JavaScript holds. */
  private fun applyListeningCommand(attachment: Map<String, Any?>?) {
    if (attachment != null) listeningAttachment = attachment
    val attached = listeningAttachment
    @Suppress("UNCHECKED_CAST") val media = listeningState?.get("media") as? Map<String, Any?>
    @Suppress("UNCHECKED_CAST") val attachedBinding = attached?.get("binding") as? Map<String, Any?>
    if (lease == null || (currentBinding == null && attachedBinding == null) || media == null) return
    @Suppress("UNCHECKED_CAST") val desired = listeningState?.get("desired") as Map<String, Any?>
    val bound = HashMap(currentBinding ?: attachedBinding!!)
    bound["lease"] = lease
    if (bound["sessionId"] != media["id"] || number(bound["generation"]) != number(media["generation"])) {
      bound["intentId"] = (number(bound["intentId"]) ?: 0.0) + 1
      bound["sessionId"] = media["id"]
      bound["generation"] = media["generation"]
      bound["itemId"] = (desired["context"] as Map<*, *>)["itemId"]
    }
    val next = HashMap<String, Any?>()
    next["binding"] = bound
    next["commandRevision"] = (commandRevision + 1).toDouble()
    next["source"] = listeningOrigin + (media["streamUrl"] as String)
    next["connectionState"] = if (listeningRouteReady) "ready" else "verifying"
    next["routeRevision"] = listeningRouteRevision.toDouble()
    next["paused"] = !listeningAllowed || desired["state"] != "playing"
    next["rate"] = number(desired["rate"]) ?: 1.0
    next["timelineOriginMs"] = null
    next["pendingSeek"] = listeningSeek
    next["audioRender"] = listeningRender
    next["seekPlan"] = media["seekPlan"]
    next["audio"] = attached?.get("audio") ?: command?.get("audio")
    next["subtitles"] = attached?.get("subtitles") ?: command?.get("subtitles")
    // Display metadata belongs to the validated attachment, never its playback intent.
    // Missing stays missing (Automatic), including after an earlier attachment chose Off.
    attached?.get("matchFrameRate")?.let { next["matchFrameRate"] = it }
    attached?.get("passthrough")?.let { next["passthrough"] = it }
    // The same command again changes nothing, and must not churn JavaScript's command barrier.
    val before = command?.let { HashMap(it).apply { remove("commandRevision") } }
    if (before == HashMap(next).apply { remove("commandRevision") }) return
    applyingListening = true
    val error = accept(next)
    applyingListening = false
    if (error != null) {
      player?.playWhenReady = false
      val fact = HashMap<String, Any?>()
      fact["instanceId"] = instanceId
      fact["type"] = "error"
      fact["intentId"] = intentId.toDouble()
      fact["error"] = error
      fact["position"] = sourcePosition().takeIf { it.isFinite() } ?: 0.0
      fact["paused"] = true
      publish(fact)
    }
  }

  // --- time ------------------------------------------------------------------------------

  /** The position in the media's own timeline: seconds from its start, or from the channel's origin. */
  fun sourcePosition(): Double {
    val engine = player ?: return Double.NaN
    if (engine.currentMediaItem == null) return Double.NaN
    val origin = timelineOriginMs
    if (origin != null) {
      val start = windowStartMs(engine) ?: return Double.NaN
      return (start + engine.currentPosition - origin) / 1000.0
    }
    return (localParts().getOrNull(engine.currentMediaItemIndex)?.offset ?: 0.0) + engine.currentPosition / 1000.0
  }

  private fun windowStartMs(engine: ExoPlayer): Long? {
    val timeline = engine.currentTimeline
    if (timeline.isEmpty) return null
    val start = timeline.getWindow(engine.currentMediaItemIndex, Timeline.Window()).windowStartTimeMs
    return if (start == C.TIME_UNSET) null else start
  }

  /** A position on the channel's timeline as a position in the player's window. */
  private fun linearTarget(seconds: Double): Long? {
    val engine = player ?: return null
    val start = windowStartMs(engine) ?: return null
    return (timelineOriginMs!! + seconds * 1000 - start).toLong()
  }

  private fun desiredRate(): Double = number(command?.get("rate")) ?: 1.0

  private fun isSupportedRate(rate: Double): Boolean {
    val engine = player
    if (engine == null || !(engine.playbackState == Player.STATE_READY || engine.playbackState == Player.STATE_BUFFERING)) return false
    if (timelineOriginMs != null) return Math.abs(rate - 1.0) < 0.0001
    if (!rate.isFinite() || rate < 0.5 - 0.0001 || rate > 3.0 + 0.0001) return false
    // Support standard 0.25x presets and 0.1x audiobook speed steps.
    return Math.abs(rate * 20.0 - Math.round(rate * 20.0)) < 0.001
  }

  private fun supportedRates(): List<Double> {
    val engine = player
    if (engine == null || !(engine.playbackState == Player.STATE_READY || engine.playbackState == Player.STATE_BUFFERING)) return emptyList()
    return if (timelineOriginMs != null) LINEAR_RATES else RATES
  }

  private fun isPaused(): Boolean = player?.playWhenReady != true && !seeking && !routeResume

  private fun rateFacts(): Map<String, Any?> {
    val engine = player
    val ready = engine != null && (engine.playbackState == Player.STATE_READY || engine.playbackState == Player.STATE_BUFFERING)
    val valid = isSupportedRate(desiredRate())
    return mapOf(
        "effectiveRate" to (if (engine?.isPlaying == true) engine.playbackParameters.speed.toDouble() else 0.0),
        "supportedRates" to supportedRates(),
        "rateReady" to ready,
        "rateWaiting" to (engine?.playWhenReady == true && engine.playbackState == Player.STATE_BUFFERING),
        "rateError" to (if (ready && !valid) "This speed is unavailable for this media. Choose a supported speed, then press Play." else ""),
        "monotonicSeconds" to SystemClock.elapsedRealtime() / 1000.0)
  }

  private fun startTicking() {
    if (!ticking) {
      ticking = true
      main.postDelayed(progressTick, 500)
    }
    updateSubtitleTick()
  }

  private fun stopTicking() {
    ticking = false
    main.removeCallbacks(progressTick)
    stopSubtitleTick()
  }

  private fun shouldRunSubtitleTick(): Boolean {
    val engine = player ?: return false
    val tracks = engine.currentTracks
    val hasVideoOrUnknown = tracks.isEmpty || tracks.isTypeSelected(C.TRACK_TYPE_VIDEO)
    return shouldRunSubtitleTick(
        ticking = ticking,
        overlayActive = subtitles.overlayActive,
        hasMediaItem = engine.currentMediaItem != null,
        isPlaying = engine.isPlaying,
        listeningActive = listeningOwner != null,
        hasVideoOrUnknown = hasVideoOrUnknown,
    )
  }

  private fun updateSubtitleTick() {
    if (shouldRunSubtitleTick()) {
      if (!subtitleTicking) {
        subtitleTicking = true
        main.postDelayed(subtitleTick, 50)
      }
    } else {
      stopSubtitleTick()
    }
  }

  private fun stopSubtitleTick() {
    if (!subtitleTicking) return
    subtitleTicking = false
    main.removeCallbacks(subtitleTick)
  }

  private fun syncPlainTextSubtitle() {
    val engine = player ?: return
    if (subtitles.overlayActive && engine.currentMediaItem != null) {
      subtitles.tick(
          if (downloadedParts.isEmpty()) engine.currentPosition * 1000
          else (PorticoLocalParts.sourceTime(downloadedParts, sourcePosition()) * 1_000_000).toLong()
      )
    }
  }

  private val progressTick = object : Runnable {
    override fun run() {
      if (!ticking) return
      applyRouteResume()
      applyPendingSeek()
      watchEdge()
      // While nothing moves there is nothing new to say.
      val position = sourcePosition()
      if (player?.isPlaying == true && !seeking && !routeResume && position.isFinite() && previousProgress.isFinite() && position > previousProgress + 0.05) hasPlayed = true
      previousProgress = position
      val signature = "${if (position.isFinite()) (position * 2).toLong() else -1}/${isPaused()}/${player?.playbackState}"
      if (player?.isPlaying == true || signature != lastProgress) { lastProgress = signature; emit("progress", null) }
      main.postDelayed(this, 500)
    }
  }

  private val subtitleTick = object : Runnable {
    override fun run() {
      subtitleTicking = false
      if (!shouldRunSubtitleTick()) return
      syncPlainTextSubtitle()
      updateSubtitleTick()
    }
  }

  // --- facts -----------------------------------------------------------------------------

  private fun emit(type: String, error: String?, extra: Map<String, Any?>? = null) {
    if (onFact == null || source.isNullOrEmpty()) return
    val position = if (routeResume || routeFailed) routePosition else sourcePosition()
    if (timelineOriginMs != null && !position.isFinite() && (type == "progress" || type == "ended")) return
    val fact = HashMap<String, Any?>()
    fact["instanceId"] = instanceId
    fact["type"] = type
    fact["intentId"] = intentId.toDouble()
    fact["position"] = if (position.isFinite()) position else 0.0
    fact["paused"] = isPaused()
    fact["error"] = error ?: ""
    fact.putAll(rateFacts())
    if (type == "progress") connectionFacts(fact)
    if (extra != null) fact.putAll(extra)
    publish(fact)
  }

  /**
   * What the player measured of the connection and how much it holds ahead of the picture, for
   * Automatic quality. A measurement is said only while it is fresh: with a full buffer nothing
   * is downloaded, and an old figure says nothing about the connection now.
   */
  private fun connectionFacts(fact: MutableMap<String, Any?>) {
    val engine = player ?: return
    if (timelineOriginMs != null || listeningOwner != null || source?.startsWith("file:") == true) return
    // A released video holds nothing ahead by choice; that is no sign of a slow connection.
    if (engine.playbackState == Player.STATE_IDLE) return
    if (measuredBitrate > 0 && SystemClock.elapsedRealtime() - measuredAt <= 15_000) fact["throughputKbps"] = Math.round(measuredBitrate / 1000.0).toDouble()
    val buffered = engine.totalBufferedDuration
    if (buffered >= 0) fact["bufferedSeconds"] = buffered / 1000.0
  }

  private fun publish(fact: MutableMap<String, Any?>) {
    val send = onFact ?: return
    val bound = currentBinding ?: return
    if (lease == null || routeSuspended || ((routeResume || routeSeeking || routeFailed) && fact["type"] != "error")) return
    fact["itemInstanceId"] = itemInstanceId
    fact["binding"] = bound
    fact["factSequence"] = (++factSequence).toDouble()
    fact["lastCommandRevision"] = commandRevision.toDouble()
    fact["seeking"] = seeking || command?.get("pendingSeek") is Map<*, *>
    fact["externalPresentationBinding"] = externalPresentationBinding()
    send(encodeFact(fact))
    // The owner may answer with a new command: it reads the fact after this call has unwound, so
    // nothing here is re-entered half way through.
    if (listeningOwner != null) main.post { onListeningFact?.invoke(fact) }
  }

  /**
   * The presentation another window could show at this moment, or null while none is settled.
   * JavaScript asks for Picture in Picture only for a presentation the engine has named here, so a
   * fact without it leaves the player's button waiting and then doing nothing.
   */
  internal fun externalPresentationBinding(): Map<String, Any?>? {
    val bound = currentBinding ?: return null
    val state = player?.playbackState
    if (invalidated || lease.isNullOrEmpty() || bound["lease"] != lease || listeningOwner != null || !readyAnnounced || displayHold ||
        routeSuspended || routeResume || routeSeeking || routeFailed || seeking || command?.get("pendingSeek") is Map<*, *> ||
        (state != Player.STATE_READY && state != Player.STATE_BUFFERING) || !PorticoSnapshotBinding.matches(bound, bound)) return null
    return PRESENTATION_FIELDS.associateWith { bound[it] }
  }

  private fun effectivePassthroughPolicy(): PorticoPassthroughPolicy =
      if (itemPassthroughDisabled) PorticoPassthroughPolicy(disabled = true) else passthroughPolicy

  private fun resetItemRecoveryBudgets() {
    itemPassthroughDisabled = false
    passthroughFallbackTried = false
    reclaimRetryTried = false
    behindLiveRetryCount = 0
    lastBehindLiveRetryAt = 0L
  }

  /**
   * Unified Media3 failure handler: attempt bounded in-engine recovery for passthrough/offload
   * audio sink errors (`5001`..`5004`), reclaimed MediaCodec (`4006`), and behind-live-window
   * (`1002`) before emitting a classified failure.
   */
  private fun handlePlayerError(error: PlaybackException) {
    val httpStatus = generateSequence<Throwable>(error) { it.cause }.take(4)
        .filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.responseCode ?: 0
    val engine = player
    val isLive = timelineOriginMs != null || engine?.isCurrentMediaItemLive == true
    val now = SystemClock.elapsedRealtime()
    val msSinceBehindLive = if (lastBehindLiveRetryAt > 0L) now - lastBehindLiveRetryAt else Long.MAX_VALUE
    when (PorticoPlaybackFailures.chooseRecovery(
        errorCode = error.errorCode,
        httpStatus = httpStatus,
        passthroughDisabled = effectivePassthroughPolicy().disabled,
        passthroughFallbackTried = passthroughFallbackTried,
        listeningActive = listeningOwner != null,
        reclaimRetryTried = reclaimRetryTried,
        isLive = isLive,
        behindLiveRetryCount = behindLiveRetryCount,
        msSinceLastBehindLiveRetry = msSinceBehindLive,
    )) {
      Media3RecoveryAction.PASSTHROUGH_PCM_FALLBACK -> {
        recoverWithPcmFallback(error, httpStatus)
        return
      }
      Media3RecoveryAction.RECLAIM_REPREPARE -> {
        recoverReclaimedDecoder(error, httpStatus)
        return
      }
      Media3RecoveryAction.BEHIND_LIVE_WINDOW_RECOVER -> {
        recoverBehindLiveWindow(error, httpStatus)
        return
      }
      Media3RecoveryAction.NONE -> {}
    }
    publishFailure(
        error,
        httpStatus = httpStatus,
        passthroughExhausted = error.errorCode in PorticoPlaybackFailures.AUDIO_OUTPUT_ERRORS && passthroughFallbackTried,
        reclaimExhausted = error.errorCode == PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED && reclaimRetryTried,
    )
  }

  /** 1-shot automatic PCM fallback when passthrough/offload AudioTrack init or write fails. */
  private fun recoverWithPcmFallback(error: PlaybackException, httpStatus: Int) {
    val activeCommand = command
    val currentSource = source
    if (activeCommand == null || currentSource.isNullOrEmpty()) {
      publishFailure(error, httpStatus = httpStatus, passthroughExhausted = true)
      return
    }
    @Suppress("UNCHECKED_CAST") val render = activeCommand["audioRender"] as? Map<String, Any?>
    @Suppress("UNCHECKED_CAST") val plan = render?.get("plan") as? Map<String, Any?>
    val address = (plan?.get("url") as? String) ?: currentSource
    val url = parse(address)
    if (url == null || !PorticoPlaybackSupport.allowedSource(context, url)) {
      publishFailure(error, httpStatus = httpStatus, passthroughExhausted = true)
      return
    }
    passthroughFallbackTried = true
    itemPassthroughDisabled = true
    val previousEnginePlan = enginePlan
    val resumeAt = (if (routeResume || routeFailed) routePosition else sourcePosition())
        .takeIf { it.isFinite() && (timelineOriginMs != null || it >= 0.0) }
    android.util.Log.w("PorticoPlayback", "Media3 audio output error (${error.errorCode} ${error.errorCodeName}); retrying once with PCM fallback at ${resumeAt ?: 0.0}s")
    @Suppress("UNCHECKED_CAST") val localAudio = activeCommand["localAudioTrack"] as? Map<String, Any?>
    val retainedAudio = if (currentSource.startsWith("file://")) localAudioSelection.retain(localAudio) else null
    if (resumeAt != null && (timelineOriginMs != null || resumeAt > 0.0) && activeCommand["pendingSeek"] !is Map<*, *>) {
      routePosition = resumeAt
      routeResume = true
      routeFailed = false
      routeEpoch++
    } else if (activeCommand["pendingSeek"] is Map<*, *>) {
      routeResume = false
    }
    subtitles.invalidate()
    clearBitmapSubtitles()
    clearAssSubtitles()
    libass.clearEmbeddedTracks()
    audioSelection.invalidate()
    unload()
    enginePlan = previousEnginePlan
    seeking = false
    seekWait = null
    routeSeeking = false
    seekRevision = -1
    @Suppress("UNCHECKED_CAST") val indexed = PorticoSeekIndex.spec(plan ?: activeCommand["seekPlan"] as? Map<String, Any?>, url.toString())
    load(url, null, indexed, retainedAudio, plan)
    applyRenderEdges(render)
    attachmentListeners.toList().forEach { it() }
    if (routeResume) {
      val epoch = routeEpoch
      val item = itemInstanceId
      main.postDelayed({
        if (!invalidated && routeEpoch == epoch && itemInstanceId == item && routeResume) {
          routeResume = false; routeSeeking = false; routeFailed = true; routeEpoch++
          player?.playWhenReady = false
          emit("error", "Audio fallback could not restore the retained playback position.")
        }
      }, 10_000)
    }
    localAudioSelection.apply(localAudio, player, itemInstanceId, currentSource.startsWith("file://"))
    audioSelection.apply(scoped(activeCommand["audio"]), player, itemInstanceId)
    applyAudioTrack(activeCommand["audioTrack"])
    val chosenSubtitles = scoped(activeCommand["subtitles"])
    applySubtitles(chosenSubtitles)
    applyRouteResume()
    applyPendingSeek()
    applyIntent()
    startTicking()
  }

  /** 1-shot bounded re-prepare when Android reclaims MediaCodec resources (4006). */
  private fun recoverReclaimedDecoder(error: PlaybackException, httpStatus: Int) {
    val engine = player
    if (engine == null) {
      publishFailure(error, httpStatus = httpStatus, reclaimExhausted = true)
      return
    }
    reclaimRetryTried = true
    val resumeAt = (if (routeResume || routeFailed) routePosition else sourcePosition())
        .takeIf { it.isFinite() && (timelineOriginMs != null || it >= 0.0) }
    android.util.Log.w("PorticoPlayback", "Media3 decoder resources reclaimed (${error.errorCode}); attempting 1-shot re-prepare at ${resumeAt ?: 0.0}s")
    engine.playWhenReady = false
    engine.stop()
    if (resumeAt != null && timelineOriginMs == null) seekEngine(engine, resumeAt)
    engine.prepare()
    applyIntent()
  }

  /** Bounded Media3 live-edge recovery on ERROR_CODE_BEHIND_LIVE_WINDOW (1002). */
  private fun recoverBehindLiveWindow(error: PlaybackException, httpStatus: Int) {
    val engine = player
    if (engine == null) {
      publishFailure(error, httpStatus = httpStatus)
      return
    }
    behindLiveRetryCount++
    lastBehindLiveRetryAt = SystemClock.elapsedRealtime()
    android.util.Log.w("PorticoPlayback", "Media3 behind live window (${error.errorCode}); seeking to live default position ($behindLiveRetryCount/${PorticoPlaybackFailures.MAX_BEHIND_LIVE_RETRIES})")
    engine.seekToDefaultPosition()
    engine.prepare()
    applyIntent()
  }

  /**
   * One failure, classified. A network failure is weather and is retried on the same route. An
   * engine failure (the decoder or the parser refusing what it was given) carries its class and
   * the underlying code, so the app can tell the server which route failed and ask for the next.
   */
  private fun publishFailure(
    error: PlaybackException,
    httpStatus: Int = generateSequence<Throwable>(error) { it.cause }.take(4)
        .filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.responseCode ?: 0,
    passthroughExhausted: Boolean = false,
    reclaimExhausted: Boolean = false,
  ) {
    val position = if (routeResume || routeFailed) routePosition else sourcePosition()
    val localSource = source?.startsWith("file:", ignoreCase = true) == true
    // Only flag transient startup timeouts before first frame so mid-stream codec errors
    // continue escalating via normal decode_error fallback paths.
    val transientTimeout = !hasPlayed && PorticoPlaybackFailures.isTransientDecoderTimeout(error)
    val fact = PorticoPlaybackFailures.classify(
        errorCode = error.errorCode,
        httpStatus = httpStatus,
        localSource = localSource,
        passthroughExhausted = passthroughExhausted,
        reclaimExhausted = reclaimExhausted,
    )
    fact["instanceId"] = instanceId
    fact["type"] = "error"
    fact["intentId"] = intentId.toDouble()
    fact["position"] = if (position.isFinite()) position else 0.0
    fact["paused"] = true
    fact["hasPlayed"] = hasPlayed
    val transientSuffix = if (transientTimeout) " [${PorticoPlaybackFailures.TRANSIENT_DECODER_TIMEOUT_MARKER}]" else ""
    fact["errorDetail"] = "media3 ${error.errorCode} ${error.errorCodeName}" + (error.cause?.let { " / ${it.javaClass.simpleName}" } ?: "") + transientSuffix
    fact["error"] = if (fact["networkError"] == true) "The media connection was interrupted. Verifying another route." else "This media could not be played. Check its format or try again."
    fact.putAll(rateFacts())
    publish(fact)
  }

  /**
   * A downloaded title plays here like a streamed one. A file is accepted only inside the app's
   * own Downloads folder, resolved after symlinks, and never from anywhere else on the device.
   */
  private fun allowedLocalSource(url: Uri): Boolean {
    if (url.scheme != "file" || url.encodedQuery != null || url.encodedFragment != null) return false
    return try {
      val root = File(context.noBackupFilesDir, "Downloads").canonicalPath
      val file = File(url.path ?: return false).canonicalFile
      file.path.startsWith("$root/") && file.isFile
    } catch (_: Exception) {
      false
    }
  }

  companion object {
    /** Filters out broken vendor hardware decoders (e.g. Amlogic MPEG-2) so ExoPlayer selects software fallback or fails over cleanly. */
    private val CODEC_SELECTOR = MediaCodecSelector { mimeType, requiresSecureDecoder, requiresTunnelingDecoder ->
      MediaCodecSelector.DEFAULT
          .getDecoderInfos(mimeType, requiresSecureDecoder, requiresTunnelingDecoder)
          .filterNot { PorticoVideoCodecs.isBrokenHardwareDecoder(it.name, mimeType) }
    }

    /** How long a paused video keeps its memory behind another app: long enough to answer a message and come back. */
    internal const val BACKGROUND_GRACE_MS = 60_000L
    internal const val LOW_MEMORY_BACKGROUND_GRACE_MS = 15_000L

    /** 32 MiB target buffer on <= 2.5 GiB devices: 75% below Media3's 131 MiB default while keeping headroom for 4K remuxes. */
    internal const val LOW_MEMORY_TARGET_BUFFER_BYTES = 32 * 1024 * 1024

    /** Configures Media3's buffer policy, capping low-RAM devices to 32 MiB so memory pressure does not starve hardware decoders. */
    internal fun configureLoadControl(builder: DefaultLoadControl.Builder, lowMemoryDevice: Boolean): DefaultLoadControl.Builder {
      if (lowMemoryDevice) {
        builder.setBufferDurationsMs(15_000, 30_000, 2_500, 5_000)
            .setTargetBufferBytes(LOW_MEMORY_TARGET_BUFFER_BYTES)
            .setPrioritizeTimeOverSizeThresholds(false)
      }
      return builder
    }

    /** Gate the 20 Hz plain-text subtitle poller to active, playing video with an enabled timed-text overlay. */
    internal fun shouldRunSubtitleTick(
      ticking: Boolean,
      overlayActive: Boolean,
      hasMediaItem: Boolean,
      isPlaying: Boolean,
      listeningActive: Boolean,
      hasVideoOrUnknown: Boolean,
    ): Boolean = ticking && overlayActive && hasMediaItem && isPlaying && !listeningActive && hasVideoOrUnknown

    private const val MAX_INTEGER = 9007199254740991.0
    private val CONNECTION_STATES = setOf("ready", "verifying")
    // 2.5x and 3x are for audiobooks (the menu offers them only there), as on web.
    private val RATES = listOf(0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0)
    private val LINEAR_RATES = listOf(1.0)

    /** Told when [shared] changes: a view can be mounted before the player's module has made the controller. */
    internal val sharedListeners = LinkedHashSet<() -> Unit>()
    /** The app's one playback controller, for the player view and the system media surfaces. Written on the main thread only. */
    @Volatile var shared: PorticoPlaybackController? = null
      set(value) {
        if (field === value) return
        field = value
        sharedListeners.toList().forEach { it() }
      }
    private val PRESENTATION_FIELDS = listOf("lease", "intentId", "sessionId", "generation", "itemId")

    /** Server-reported converted audio trim headers (`X-Audio-Trim-Start` / `X-Audio-Trim-End`), bounded LRU. */
    private val observedAudioTrim = java.util.Collections.synchronizedMap(
        object : LinkedHashMap<String, Pair<Long?, Long?>>(32, 0.75f, true) {
          override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Pair<Long?, Long?>>?): Boolean = size > 64
        }
    )

    /** Media addresses are capability URLs; one client keeps their connections warm. */
    private val mediaClient: OkHttpClient by lazy {
      OkHttpClient.Builder().porticoTrust().followRedirects(false).followSslRedirects(false)
          .connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
          .addNetworkInterceptor { chain ->
            val response = chain.proceed(chain.request())
            val start = response.header("X-Audio-Trim-Start")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
            val end = response.header("X-Audio-Trim-End")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
            if (start != null || end != null) observedAudioTrim[chain.request().url.toString()] = Pair(start, end)
            response
          }
          .build()
    }

    fun number(value: Any?): Double? = (value as? Number)?.toDouble()?.takeIf { it.isFinite() }

    private fun wholeNumber(value: Any?): Boolean {
      val n = number(value) ?: return false
      return n >= 0 && n <= MAX_INTEGER && Math.floor(n) == n
    }

    private fun positiveInteger(value: Any?): Boolean = wholeNumber(value) && number(value)!! >= 1

    private fun parse(value: String): Uri? = try { Uri.parse(value).takeIf { it.scheme != null } } catch (_: Exception) { null }

    /** The panel's real size, long side first. */
    private fun screenSize(context: Context): Pair<Int, Int> {
      val metrics = DisplayMetrics()
      val display = (context.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager)?.getDisplay(Display.DEFAULT_DISPLAY)
      @Suppress("DEPRECATION") display?.getRealMetrics(metrics)
      var width = maxOf(metrics.widthPixels, metrics.heightPixels)
      var height = minOf(metrics.widthPixels, metrics.heightPixels)
      // A television's interface is often 1080p on a 4K panel; video may use the panel.
      for (mode in display?.supportedModes ?: emptyArray()) {
        if (mode.physicalWidth.toLong() * mode.physicalHeight > width.toLong() * height) { width = maxOf(mode.physicalWidth, mode.physicalHeight); height = minOf(mode.physicalWidth, mode.physicalHeight) }
      }
      return Pair(if (width > 0) width else Int.MAX_VALUE, if (height > 0) height else Int.MAX_VALUE)
    }
  }
}
