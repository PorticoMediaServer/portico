@file:OptIn(UnstableApi::class)

package tv.getportico.portico.native

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import java.io.File

/**
 * Native offline audio player for verified downloaded audiobooks and music started from Android Auto.
 *
 * Works completely offline (even when the React Native UI has not started or there is no cellular
 * signal), preserves audiobook resume position, multi-part offsets, and playback speed, and
 * automatically yields whenever [PorticoListeningOwner] or [PorticoSystemMedia] takes over the
 * listening session.
 */
internal class PorticoCarOfflinePlayer(private val context: Context) : PorticoListeningSession.Source {
  private val app = context.applicationContext
  private val main = Handler(Looper.getMainLooper())
  private var player: ExoPlayer? = null
  private var current: PorticoCarAudioCatalog.Entry? = null
  private var artwork: ByteArray? = null
  private var parts: List<PartSpan> = emptyList()
  private var rate: Float = 1.0f
  private var lastSavedAtMs: Long = 0L

  private data class PartSpan(
      val uri: Uri,
      val offsetMs: Long,
      val durationMs: Long,
  )

  private val listener = object : Player.Listener {
    override fun onEvents(player: Player, events: Player.Events) {
      maybeSaveProgress(force = !player.isPlaying || player.playbackState == Player.STATE_ENDED)
      PorticoListeningSession.refresh(app)
    }
  }

  fun play(entry: PorticoCarAudioCatalog.Entry): Boolean {
    val fileUri = entry.localFileUri ?: return false
    val parsedUri = try { Uri.parse(fileUri) } catch (_: Exception) { return false }
    if (parsedUri.scheme != "file") return false
    val primaryPath = parsedUri.path ?: return false
    if (!File(primaryPath).isFile) return false

    stopInternal(persist = true)

    val spoken = entry.kind == PorticoCarAudioCatalog.AudioKind.AUDIOBOOK
    val resolvedParts = buildPartSpans(entry, parsedUri)
    if (resolvedParts.isEmpty()) return false

    val attributes = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(if (spoken) C.AUDIO_CONTENT_TYPE_SPEECH else C.AUDIO_CONTENT_TYPE_MUSIC)
        .build()

    val exo = ExoPlayer.Builder(app)
        .setAudioAttributes(attributes, true)
        .setHandleAudioBecomingNoisy(true)
        .build()

    current = entry
    parts = resolvedParts
    rate = if (spoken) entry.playbackRate.coerceIn(0.5f, 3.0f) else 1.0f
    artwork = entry.artworkBytes ?: entry.artworkFile?.let(::readArtworkBytes)
    player = exo

    val mediaItems = resolvedParts.map { MediaItem.fromUri(it.uri) }
    val (startIndex, startOffsetMs) = locatePosition(resolvedParts, entry.resumePositionMs)
    exo.addListener(listener)
    exo.setMediaItems(mediaItems, startIndex, startOffsetMs)
    exo.setPlaybackParameters(PlaybackParameters(rate))
    exo.prepare()
    exo.playWhenReady = true

    PorticoListeningSession.attachCarOffline(app, this)
    PorticoCarAudioCatalog.recordRecent(
        context = app,
        itemId = entry.itemId,
        title = entry.title,
        subtitle = entry.subtitle,
        album = entry.album,
        spoken = spoken,
        durationMs = entry.durationMs,
        positionMs = entry.resumePositionMs,
        rate = rate,
    )
    PorticoListeningSession.refresh(app)
    return true
  }

  fun stop() {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      stopInternal(persist = true)
    } else {
      main.post { stopInternal(persist = true) }
    }
  }

  private fun stopInternal(persist: Boolean) {
    if (persist) maybeSaveProgress(force = true)
    player?.let {
      it.removeListener(listener)
      it.stop()
      it.release()
    }
    player = null
    current = null
    parts = emptyList()
    artwork = null
    PorticoListeningSession.detachCarOffline(app, this)
  }

  override fun systemState(): PorticoListeningOwner.SystemState? {
    val entry = current ?: return null
    val exo = player ?: return null
    val spoken = entry.kind == PorticoCarAudioCatalog.AudioKind.AUDIOBOOK
    val totalDurationMs = computeTotalDurationMs(entry, exo)
    val positionMs = computeGlobalPositionMs(exo)
    val ended = exo.playbackState == Player.STATE_ENDED
    val playing = exo.playWhenReady && !ended
    val buffering = playing && exo.playbackState == Player.STATE_BUFFERING
    return PorticoListeningOwner.SystemState(
        sessionId = entry.mediaId,
        title = entry.title,
        artist = entry.subtitle,
        album = entry.album,
        artwork = artwork,
        durationMs = totalDurationMs,
        positionMs = positionMs,
        playing = playing,
        buffering = buffering,
        ended = ended,
        rate = rate,
        queue = parts.size > 1,
        skipBackMs = if (spoken) 15_000L else 10_000L,
        skipForwardMs = 30_000L,
        canNext = parts.size > 1 && exo.hasNextMediaItem(),
        canPrevious = parts.size > 1 && exo.hasPreviousMediaItem(),
        adjustableRate = spoken,
        spoken = spoken,
    )
  }

  override fun remote(action: String, value: Double?) {
    val exo = player ?: return
    val entry = current ?: return
    val spoken = entry.kind == PorticoCarAudioCatalog.AudioKind.AUDIOBOOK
    when (action) {
      "resume", "play" -> {
        if (exo.playbackState == Player.STATE_ENDED) exo.seekTo(0, 0L)
        exo.playWhenReady = true
      }
      "pause" -> {
        exo.playWhenReady = false
        maybeSaveProgress(force = true)
      }
      "stop" -> {
        stopInternal(persist = true)
        return
      }
      "seek" -> {
        val targetMs = Math.round((value ?: 0.0).coerceAtLeast(0.0) * 1000.0)
        val (index, offsetMs) = locatePosition(parts, targetMs)
        exo.seekTo(index, offsetMs)
        maybeSaveProgress(force = true)
      }
      "skip" -> {
        val deltaMs = Math.round((value ?: 0.0) * 1000.0)
        val targetMs = (computeGlobalPositionMs(exo) + deltaMs).coerceAtLeast(0L)
        val (index, offsetMs) = locatePosition(parts, targetMs)
        exo.seekTo(index, offsetMs)
        maybeSaveProgress(force = true)
      }
      "next" -> {
        if (exo.hasNextMediaItem()) exo.seekToNextMediaItem()
        else if (spoken) remote("skip", 30.0)
      }
      "previous" -> {
        if (exo.currentPosition > 3_000L) exo.seekTo(0L)
        else if (exo.hasPreviousMediaItem()) exo.seekToPreviousMediaItem()
        else if (spoken) remote("skip", -15.0)
      }
      "rate" -> {
        if (spoken && value != null && value.isFinite() && value in 0.5..3.0) {
          rate = value.toFloat()
          exo.setPlaybackParameters(PlaybackParameters(rate))
          maybeSaveProgress(force = true)
        }
      }
    }
    PorticoListeningSession.refresh(app)
  }

  private fun computeGlobalPositionMs(exo: ExoPlayer): Long {
    val idx = exo.currentMediaItemIndex
    val span = parts.getOrNull(idx) ?: return exo.currentPosition.coerceAtLeast(0L)
    return (span.offsetMs + exo.currentPosition.coerceAtLeast(0L)).coerceAtLeast(0L)
  }

  private fun computeTotalDurationMs(entry: PorticoCarAudioCatalog.Entry, exo: ExoPlayer): Long {
    if (entry.durationMs > 0L) return entry.durationMs
    val last = parts.lastOrNull()
    if (last != null && last.durationMs > 0L) return last.offsetMs + last.durationMs
    val d = exo.duration
    return if (d != C.TIME_UNSET && d > 0L) d else 0L
  }

  private fun maybeSaveProgress(force: Boolean) {
    val entry = current ?: return
    val exo = player ?: return
    val now = System.currentTimeMillis()
    if (!force && now - lastSavedAtMs < 5_000L) return
    lastSavedAtMs = now
    val posMs = computeGlobalPositionMs(exo)
    PorticoCarAudioCatalog.saveOfflineResume(app, entry.itemId, entry.downloadId, posMs, rate)
  }

  private fun buildPartSpans(entry: PorticoCarAudioCatalog.Entry, fallbackUri: Uri): List<PartSpan> {
    if (entry.localParts.isEmpty()) {
      return listOf(PartSpan(fallbackUri, 0L, entry.durationMs))
    }
    val out = ArrayList<PartSpan>(entry.localParts.size)
    for (part in entry.localParts) {
      val rawUrl = part["url"] as? String ?: continue
      val uri = try { Uri.parse(rawUrl) } catch (_: Exception) { continue }
      if (uri.scheme != "file") continue
      val offsetMs = Math.round(((part["offsetSeconds"] as? Number)?.toDouble() ?: 0.0) * 1000.0).coerceAtLeast(0L)
      val durationMs = Math.round(((part["durationSeconds"] as? Number)?.toDouble() ?: 0.0) * 1000.0).coerceAtLeast(0L)
      out.add(PartSpan(uri, offsetMs, durationMs))
    }
    return if (out.isEmpty()) listOf(PartSpan(fallbackUri, 0L, entry.durationMs)) else out
  }

  private fun locatePosition(spans: List<PartSpan>, targetMs: Long): Pair<Int, Long> {
    if (spans.size <= 1 || targetMs <= 0L) return 0 to targetMs.coerceAtLeast(0L)
    for (i in spans.indices) {
      val span = spans[i]
      val end = if (span.durationMs > 0L) span.offsetMs + span.durationMs else Long.MAX_VALUE
      if (targetMs < end || i == spans.lastIndex) {
        return i to (targetMs - span.offsetMs).coerceAtLeast(0L)
      }
    }
    return 0 to 0L
  }

  private fun readArtworkBytes(file: File): ByteArray? = try {
    if (file.isFile && file.length() in 1L..(4L * 1024 * 1024)) file.readBytes() else null
  } catch (_: Exception) {
    null
  }

  companion object {
    @Volatile private var instance: PorticoCarOfflinePlayer? = null

    fun shared(context: Context): PorticoCarOfflinePlayer =
        instance ?: synchronized(this) {
          instance ?: PorticoCarOfflinePlayer(context.applicationContext).also { instance = it }
        }
  }
}
