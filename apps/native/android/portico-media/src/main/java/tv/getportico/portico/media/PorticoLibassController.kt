package tv.getportico.portico.media

import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import okio.Buffer

/**
 * Manages the native `libass` subtitle rendering session for Android Media3, supporting:
 * 1. **Sidecar ASS/SSA subtitle URLs** (fetched via Portico's authenticated `OkHttpClient` with
 *    optional attached fonts and subtitle offset).
 * 2. **Embedded MKV ASS/SSA subtitle tracks** (receiving `CodecPrivate` + timed Matroska chunks
 *    from [PorticoLibassSubtitleParser] and flushing cleanly on seek/track switch).
 *
 * Thread-safe: embedded extractor chunks arrive on Media3's loader thread while track selection,
 * sidecar fetch completion, rendering, and `release()` run on the main thread.
 */
class PorticoLibassController(
  private val backend: PorticoLibassNative.Backend = PorticoLibassNative.nativeBackend,
  private val mainPoster: ((Runnable) -> Unit)? = null,
) {
  data class FontAttachment(val name: String, val data: ByteArray)

  data class EmbeddedTrackKey(
    val id: String?,
    val language: String?,
    val label: String?,
    val forced: Boolean,
    val ordinal: Int,
  ) {
    companion object {
      fun fromFormat(format: Format, ordinal: Int): EmbeddedTrackKey = EmbeddedTrackKey(
          id = format.id,
          language = format.language,
          label = format.label,
          forced = (format.selectionFlags and C.SELECTION_FLAG_FORCED) != 0,
          ordinal = ordinal,
      )
    }
  }

  data class ParsedAssChunk(val chunk: ByteArray, val startTimeMs: Long, val durationMs: Long)

  private class EmbeddedTrackBuffer(
    val key: EmbeddedTrackKey,
    val codecPrivate: ByteArray?,
  ) {
    val chunks = ArrayList<ParsedAssChunk>()
    var totalBytes = 0
  }

  private val mainHandler: Handler? by lazy {
    try {
      Looper.getMainLooper()?.let { Handler(it) }
    } catch (_: Throwable) {
      null
    }
  }

  private val stateLock = Any()
  private var nativeHandle: Long = 0L
  private var released = false
  private var active = false
  private var loaded = false
  private var activeMode: Mode = Mode.NONE
  private var activeEmbeddedKey: EmbeddedTrackKey? = null
  private var frameWidth = 0
  private var frameHeight = 0
  private var storageWidth = 0
  private var storageHeight = 0
  private var fontScale = 1.0
  private var subtitleOffsetMs = 0L
  private var defaultFontPath: String? = findDefaultSystemFont()
  private var defaultFontFamily: String = "sans-serif"

  private val embeddedTracks = LinkedHashMap<EmbeddedTrackKey, EmbeddedTrackBuffer>()
  private var embeddedOrdinalCounter = 0

  private val fetchGeneration = AtomicInteger(0)
  private val activeCalls = CopyOnWriteArrayList<Call>()

  /** Notified on the main thread whenever active state, track content, or offset changes. */
  @Volatile var onStateChanged: (() -> Unit)? = null

  private enum class Mode { NONE, SIDECAR, EMBEDDED }

  fun isAvailable(): Boolean = !released && backend.isAvailable()

  /** True while an ASS/SSA track (sidecar or embedded) is actively owned by `libass`. */
  val isActive: Boolean
    get() = synchronized(stateLock) { !released && active }

  /** True when `libass` has loaded a track ready to composite frames. */
  val hasContent: Boolean
    get() = synchronized(stateLock) { !released && active && loaded }

  /**
   * True when `libass` is active and available, so Media3's plain-text `SubtitleView` /
   * `PorticoSubtitleSelection` MUST be suppressed to prevent double-rendered subtitles.
   */
  val shouldSuppressPlainTextSubtitles: Boolean
    get() = synchronized(stateLock) { !released && active && backend.isAvailable() }

  val currentOffsetMs: Long
    get() = synchronized(stateLock) { subtitleOffsetMs }

  fun setSubtitleOffsetMs(offsetMs: Long) {
    val clamped = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
    val changed = synchronized(stateLock) {
      if (subtitleOffsetMs == clamped) false
      else {
        subtitleOffsetMs = clamped
        true
      }
    }
    if (changed) notifyStateChanged()
  }

  fun setFontScale(scale: Double) {
    val clamped = if (scale.isFinite() && scale > 0.0) scale.coerceIn(0.5, 3.0) else 1.0
    synchronized(stateLock) {
      if (fontScale == clamped) return
      fontScale = clamped
      if (nativeHandle != 0L) backend.setFontScale(nativeHandle, clamped)
    }
    notifyStateChanged()
  }

  fun setStorageSize(width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    synchronized(stateLock) {
      if (storageWidth == width && storageHeight == height) return
      storageWidth = width
      storageHeight = height
      if (nativeHandle != 0L) backend.setStorageSize(nativeHandle, width, height)
    }
  }

  fun setFrameSize(width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    synchronized(stateLock) {
      if (frameWidth == width && frameHeight == height) return
      frameWidth = width
      frameHeight = height
      if (nativeHandle != 0L) backend.setFrameSize(nativeHandle, width, height)
    }
  }

  /**
   * Loads a complete sidecar `.ass`/`.ssa` document (and optional attached fonts) directly into
   * `libass`. Returns `true` iff `libass` initialized and parsed the track.
   */
  fun loadSidecarData(
    data: ByteArray,
    fonts: List<FontAttachment> = emptyList(),
    offsetMs: Long = subtitleOffsetMs,
  ): Boolean {
    if (data.isEmpty() || data.size > MAX_SUBTITLE_BYTES) return false
    cancelInFlightFetches()
    val ok = synchronized(stateLock) {
      if (released || !backend.isAvailable()) return false
      val handle = ensureHandleLocked(fonts)
      if (handle == 0L) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      activeMode = Mode.SIDECAR
      activeEmbeddedKey = null
      val parsed = backend.loadData(handle, data)
      active = parsed
      loaded = parsed
      parsed
    }
    notifyStateChanged()
    return ok
  }

  /**
   * Fetches a sidecar `.ass`/`.ssa` URL (and optional attached font URLs) using Portico's
   * authenticated [callFactory] (same TLS trust / timeout / no-redirect policy as VTT sidecars)
   * and loads the result into `libass`.
   */
  fun loadSidecarUrl(
    url: String,
    callFactory: Call.Factory,
    fontUrls: List<Pair<String, String>> = emptyList(),
    offsetMs: Long = 0L,
    onStatus: ((String) -> Unit)? = null,
  ): Boolean {
    if (!isAvailable()) return false
    cancelInFlightFetches()
    val generation = fetchGeneration.incrementAndGet()
    synchronized(stateLock) {
      if (released) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      activeMode = Mode.SIDECAR
      activeEmbeddedKey = null
      active = true
      loaded = false
    }
    notifyStateChanged()

    val request = try {
      Request.Builder().url(url).header("Accept", "text/x-ssa, text/plain, */*").build()
    } catch (_: Exception) {
      postMain {
        if (fetchGeneration.get() == generation) {
          disable()
          onStatus?.invoke("Selected ASS subtitle address is invalid.")
        }
      }
      return false
    }

    val subCall = callFactory.newCall(request)
    activeCalls.add(subCall)
    subCall.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        activeCalls.remove(call)
        postMain {
          if (fetchGeneration.get() == generation && !released) {
            disable()
            onStatus?.invoke("Subtitles could not be read. Check the server connection.")
          }
        }
      }

      override fun onResponse(call: Call, response: Response) {
        activeCalls.remove(call)
        val subtitleBytes = readBoundedBody(response, MAX_SUBTITLE_BYTES)
        if (subtitleBytes == null || subtitleBytes.isEmpty()) {
          postMain {
            if (fetchGeneration.get() == generation && !released) {
              disable()
              onStatus?.invoke("Subtitles are unavailable or access was revoked.")
            }
          }
          return
        }
        val cappedFonts = fontUrls.take(MAX_FONTS)
        if (cappedFonts.isEmpty()) {
          finishSidecarFetch(generation, subtitleBytes, emptyList(), onStatus)
          return
        }
        fetchFonts(generation, callFactory, cappedFonts) { fetchedFonts ->
          finishSidecarFetch(generation, subtitleBytes, fetchedFonts, onStatus)
        }
      }
    })
    return true
  }

  private fun fetchFonts(
    generation: Int,
    callFactory: Call.Factory,
    fontUrls: List<Pair<String, String>>,
    onDone: (List<FontAttachment>) -> Unit,
  ) {
    val remaining = AtomicInteger(fontUrls.size)
    val totalBytes = AtomicLong(0L)
    val collected = CopyOnWriteArrayList<FontAttachment>()
    val finishOne = {
      if (remaining.decrementAndGet() == 0) {
        onDone(collected.toList())
      }
    }
    for ((name, fontUrl) in fontUrls) {
      val req = try {
        Request.Builder().url(fontUrl).build()
      } catch (_: Exception) {
        finishOne()
        continue
      }
      val call = callFactory.newCall(req)
      activeCalls.add(call)
      call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
          activeCalls.remove(call)
          finishOne()
        }

        override fun onResponse(call: Call, response: Response) {
          activeCalls.remove(call)
          if (fetchGeneration.get() == generation && !released) {
            val remainingBudget = (MAX_FONT_BYTES - totalBytes.get()).coerceAtLeast(0L)
            val bytes = if (remainingBudget > 0L) readBoundedBody(response, remainingBudget) else {
              response.close(); null
            }
            if (bytes != null && bytes.isNotEmpty() && totalBytes.addAndGet(bytes.size.toLong()) <= MAX_FONT_BYTES) {
              collected.add(FontAttachment(name, bytes))
            }
          } else {
            response.close()
          }
          finishOne()
        }
      })
    }
  }

  private fun finishSidecarFetch(
    generation: Int,
    subtitleBytes: ByteArray,
    fonts: List<FontAttachment>,
    onStatus: ((String) -> Unit)?,
  ) {
    postMain {
      if (fetchGeneration.get() != generation || released) return@postMain
      val ok = synchronized(stateLock) {
        if (released || !backend.isAvailable() || activeMode != Mode.SIDECAR) return@synchronized false
        val handle = ensureHandleLocked(fonts)
        if (handle == 0L) return@synchronized false
        val parsed = backend.loadData(handle, subtitleBytes)
        active = parsed
        loaded = parsed
        parsed
      }
      notifyStateChanged()
      onStatus?.invoke(if (ok) "" else "Styled ASS subtitles could not be loaded.")
    }
  }

  /**
   * Registers an embedded MKV ASS/SSA subtitle track discovered by [PorticoLibassSubtitleParser]
   * and captures its `CodecPrivate` header from [format].
   */
  fun registerEmbeddedTrack(format: Format): EmbeddedTrackKey {
    val codecPrivate = extractCodecPrivate(format.initializationData)
    val shouldNotify = synchronized(stateLock) {
      val key = EmbeddedTrackKey.fromFormat(format, embeddedOrdinalCounter++)
      embeddedTracks[key] = EmbeddedTrackBuffer(key, codecPrivate)
      if (active && activeMode == Mode.EMBEDDED && activeEmbeddedKey == key && nativeHandle != 0L) {
        if (backend.createTrack(nativeHandle) && codecPrivate != null) {
          backend.processCodecPrivate(nativeHandle, codecPrivate)
        }
        loaded = true
        true
      } else {
        false
      }
    }
    if (shouldNotify) notifyStateChanged()
    return synchronized(stateLock) { embeddedTracks.keys.last() }
  }

  /**
   * Activates an embedded MKV ASS/SSA subtitle track matching [format] (or the first matching
   * registered embedded track by id/language/label/forced/ordinal) and replays its `CodecPrivate`
   * and any already-demuxed dialogue events into `libass`.
   */
  fun activateEmbeddedTrack(format: Format, offsetMs: Long = 0L): Boolean {
    cancelInFlightFetches()
    val ok = synchronized(stateLock) {
      if (released || !backend.isAvailable()) return false
      val handle = ensureHandleLocked(emptyList())
      if (handle == 0L) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      val buffer = findEmbeddedBufferLocked(format)
      val key = buffer?.key ?: EmbeddedTrackKey.fromFormat(format, 0)
      activeMode = Mode.EMBEDDED
      activeEmbeddedKey = key
      active = true
      if (!backend.createTrack(handle)) {
        active = false
        loaded = false
        return false
      }
      val codecPrivate = buffer?.codecPrivate ?: extractCodecPrivate(format.initializationData)
      if (codecPrivate != null && codecPrivate.isNotEmpty()) {
        backend.processCodecPrivate(handle, codecPrivate)
      }
      if (buffer != null) {
        for (event in buffer.chunks) {
          backend.processChunk(handle, event.chunk, event.startTimeMs, event.durationMs)
        }
      }
      loaded = true
      true
    }
    notifyStateChanged()
    return ok
  }

  /** Feeds a timed Matroska ASS/SSA dialogue chunk from Media3's extractor thread. */
  fun onEmbeddedChunk(key: EmbeddedTrackKey, chunk: ByteArray, startTimeMs: Long, durationMs: Long) {
    if (chunk.isEmpty()) return
    val fedActive = synchronized(stateLock) {
      if (released) return
      val buffer = embeddedTracks[key]
      if (buffer != null && buffer.chunks.size < MAX_BUFFERED_EVENTS &&
          buffer.totalBytes + chunk.size <= MAX_BUFFERED_EVENT_BYTES) {
        buffer.chunks.add(ParsedAssChunk(chunk, startTimeMs, durationMs))
        buffer.totalBytes += chunk.size
      }
      if (active && activeMode == Mode.EMBEDDED && activeEmbeddedKey == key && nativeHandle != 0L) {
        backend.processChunk(nativeHandle, chunk, startTimeMs, durationMs)
        loaded = true
        true
      } else {
        false
      }
    }
    if (fedActive) notifyStateChanged()
  }

  /** Flushes queued ASS dialogue events on seek or track reset. */
  fun onEmbeddedReset(key: EmbeddedTrackKey? = null) {
    val flushedActive = synchronized(stateLock) {
      if (released) return
      if (key != null) {
        embeddedTracks[key]?.let {
          it.chunks.clear()
          it.totalBytes = 0
        }
      } else {
        for (buf in embeddedTracks.values) {
          buf.chunks.clear()
          buf.totalBytes = 0
        }
      }
      val matches = key == null || activeEmbeddedKey == key
      if (active && activeMode == Mode.EMBEDDED && matches && nativeHandle != 0L) {
        backend.flushEvents(nativeHandle)
        true
      } else {
        false
      }
    }
    if (flushedActive) notifyStateChanged()
  }

  /** Clears embedded track buffers when loading a new media source. */
  fun clearEmbeddedTracks() {
    synchronized(stateLock) {
      embeddedTracks.clear()
      embeddedOrdinalCounter = 0
    }
  }

  /**
   * Composites subtitles for [playbackPositionMs] into [bitmap], applying `subtitleOffsetMs`.
   * Returns one of [PorticoLibassNative.RENDER_UNCHANGED], [PorticoLibassNative.RENDER_DRAWN],
   * [PorticoLibassNative.RENDER_EMPTY], or [PorticoLibassNative.RENDER_ERROR].
   */
  fun renderFrame(playbackPositionMs: Long, bitmap: Bitmap, forceRender: Boolean = false): Int {
    synchronized(stateLock) {
      if (released || !active || !loaded || nativeHandle == 0L) {
        return PorticoLibassNative.RENDER_EMPTY
      }
      val effectiveMs = (playbackPositionMs - subtitleOffsetMs).coerceAtLeast(0L)
      return backend.renderFrame(nativeHandle, effectiveMs, bitmap, forceRender)
    }
  }

  /**
   * Deactivates ASS/SSA rendering and flushes active events. When [releaseNativeHandle] is `true`,
   * frees the underlying native `libass` handle immediately while keeping this controller reusable
   * for future playback sessions.
   */
  fun disable(releaseNativeHandle: Boolean = false) {
    cancelInFlightFetches()
    val wasActive = synchronized(stateLock) {
      val prev = active || loaded
      active = false
      loaded = false
      activeMode = Mode.NONE
      activeEmbeddedKey = null
      if (nativeHandle != 0L) {
        if (releaseNativeHandle) {
          val handle = nativeHandle
          nativeHandle = 0L
          backend.release(handle)
        } else {
          backend.flushEvents(nativeHandle)
        }
      }
      prev
    }
    if (wasActive) notifyStateChanged()
  }

  /** Deterministically frees native `libass` handles and cancels any pending fetches. */
  fun release() {
    cancelInFlightFetches()
    synchronized(stateLock) {
      released = true
      active = false
      loaded = false
      activeMode = Mode.NONE
      activeEmbeddedKey = null
      embeddedTracks.clear()
      embeddedOrdinalCounter = 0
      val handle = nativeHandle
      nativeHandle = 0L
      if (handle != 0L) {
        backend.release(handle)
      }
    }
    notifyStateChanged()
  }

  private fun ensureHandleLocked(fonts: List<FontAttachment>): Long {
    // Re-create handle when new attached fonts arrive so libass picks up every font cleanly.
    if (nativeHandle != 0L && fonts.isNotEmpty()) {
      backend.release(nativeHandle)
      nativeHandle = 0L
    }
    if (nativeHandle == 0L) {
      val created = backend.create()
      if (created == 0L) return 0L
      nativeHandle = created
      backend.setFontsDir(created, SYSTEM_FONTS_DIR)
      for (font in fonts) {
        if (font.data.isNotEmpty()) {
          backend.addFont(created, font.name, font.data)
        }
      }
      backend.configureFonts(created, defaultFontPath, defaultFontFamily)
      if (frameWidth > 0 && frameHeight > 0) {
        backend.setFrameSize(created, frameWidth, frameHeight)
      }
      if (storageWidth > 0 && storageHeight > 0) {
        backend.setStorageSize(created, storageWidth, storageHeight)
      }
      backend.setFontScale(created, fontScale)
    }
    return nativeHandle
  }

  private fun findEmbeddedBufferLocked(format: Format): EmbeddedTrackBuffer? {
    if (embeddedTracks.isEmpty()) return null
    val id = format.id
    if (!id.isNullOrEmpty()) {
      embeddedTracks.values.firstOrNull { it.key.id == id }?.let { return it }
    }
    val lang = format.language?.trim()?.lowercase(Locale.ROOT)
    val label = format.label?.trim()
    val forced = (format.selectionFlags and C.SELECTION_FLAG_FORCED) != 0
    val matches = embeddedTracks.values.filter { buf ->
      (lang == null || buf.key.language?.trim()?.lowercase(Locale.ROOT) == lang) &&
          (label == null || buf.key.label?.trim()?.equals(label, ignoreCase = true) == true) &&
          buf.key.forced == forced
    }
    if (matches.size == 1) return matches[0]
    return embeddedTracks.values.firstOrNull()
  }

  private fun cancelInFlightFetches() {
    fetchGeneration.incrementAndGet()
    val snapshot = activeCalls.toList()
    activeCalls.clear()
    for (call in snapshot) {
      try {
        call.cancel()
      } catch (_: Throwable) {
      }
    }
  }

  private fun notifyStateChanged() {
    val listener = onStateChanged ?: return
    postMain { listener() }
  }

  private fun postMain(action: () -> Unit) {
    val poster = mainPoster
    if (poster != null) {
      poster(Runnable(action))
      return
    }
    val handler = mainHandler
    if (handler != null && Looper.myLooper() != Looper.getMainLooper()) {
      handler.post(action)
    } else {
      action()
    }
  }

  companion object {
    private const val SYSTEM_FONTS_DIR = "/system/fonts"
    private const val MAX_SUBTITLE_BYTES = 16L * 1024 * 1024
    private const val MAX_FONT_BYTES = 24L * 1024 * 1024
    private const val MAX_FONTS = 16
    private const val MAX_OFFSET_MS = 86_400_000L
    private const val MAX_BUFFERED_EVENTS = 16_384
    private const val MAX_BUFFERED_EVENT_BYTES = 4 * 1024 * 1024

    private val DEFAULT_FONT_CANDIDATES = listOf(
        "/system/fonts/Roboto-Regular.ttf",
        "/system/fonts/NotoSans-Regular.ttf",
        "/system/fonts/DroidSans.ttf",
    )

    private val TIMECODE_REGEX = Regex("^(\\d+):(\\d{1,2}):(\\d{1,2})[:.](\\d{1,3})$")

    /**
     * True iff [sampleMimeType] (or Media3's transcoded [codecs]) identifies an ASS/SSA subtitle
     * track (`text/x-ssa`, `text/ass`, `text/x-ass`).
     */
    fun isAssOrSsaFormat(sampleMimeType: String?, codecs: String? = null): Boolean {
      val sample = sampleMimeType?.trim()?.lowercase(Locale.ROOT)
      val effective = if (sample == MimeTypes.APPLICATION_MEDIA3_CUES) {
        codecs?.trim()?.lowercase(Locale.ROOT)
      } else {
        sample
      }
      return effective == MimeTypes.TEXT_SSA ||
          effective == "text/x-ssa" ||
          effective == "text/ass" ||
          effective == "text/x-ass"
    }

    /**
     * Extracts the raw Matroska ASS/SSA `CodecPrivate` header from Media3's
     * `Format.initializationData`.
     *
     * Media3's `MatroskaExtractor` places its synthetic `"Format: Start, End, ReadOrder, ..."`
     * line in `initializationData[0]` and the real Matroska `CodecPrivate` (`[Script Info]` +
     * `[V4+ Styles]` + `[Events]`) in `initializationData[1]`.
     */
    fun extractCodecPrivate(initializationData: List<ByteArray>): ByteArray? {
      if (initializationData.isEmpty()) return null
      if (initializationData.size >= 2) {
        val first = String(initializationData[0], Charsets.UTF_8)
        if (first.startsWith("Format:", ignoreCase = true) && initializationData[1].isNotEmpty()) {
          return initializationData[1]
        }
      }
      return initializationData[0].takeIf { it.isNotEmpty() }
    }

    /**
     * Parses Media3's Matroska SSA/ASS sample bytes (`Dialogue: Start,End,<MatroskaChunk>`) into
     * `(chunk, startTimeMs, durationMs)` tuples suitable for `ass_process_chunk`.
     */
    fun parseMedia3SsaSample(data: ByteArray, offset: Int = 0, length: Int = data.size - offset): List<ParsedAssChunk> {
      if (length <= 0 || offset < 0 || offset + length > data.size) return emptyList()
      val text = String(data, offset, length, Charsets.UTF_8)
      val results = ArrayList<ParsedAssChunk>(1)
      for (rawLine in text.split('\n')) {
        val line = rawLine.trimEnd('\r')
        if (!line.startsWith("Dialogue:", ignoreCase = true)) continue
        val payload = line.substring("Dialogue:".length).trimStart()
        val firstComma = payload.indexOf(',')
        if (firstComma <= 0) continue
        val secondComma = payload.indexOf(',', firstComma + 1)
        if (secondComma <= firstComma + 1 || secondComma + 1 >= payload.length) continue
        val startMs = parseSsaTimecodeMs(payload.substring(0, firstComma).trim()) ?: continue
        val endMs = parseSsaTimecodeMs(payload.substring(firstComma + 1, secondComma).trim()) ?: continue
        val matroskaChunk = payload.substring(secondComma + 1)
        val durationMs = (endMs - startMs).coerceAtLeast(0L)
        results.add(ParsedAssChunk(matroskaChunk.toByteArray(Charsets.UTF_8), startMs, durationMs))
      }
      return results
    }

    internal fun parseSsaTimecodeMs(value: String): Long? {
      val match = TIMECODE_REGEX.matchEntire(value) ?: return null
      val h = match.groupValues[1].toLongOrNull() ?: return null
      val m = match.groupValues[2].toLongOrNull() ?: return null
      val s = match.groupValues[3].toLongOrNull() ?: return null
      val fracRaw = match.groupValues[4]
      val fracVal = fracRaw.toLongOrNull() ?: return null
      val ms = when (fracRaw.length) {
        1 -> fracVal * 100L
        2 -> fracVal * 10L
        else -> fracVal
      }
      return ((h * 3600L) + (m * 60L) + s) * 1000L + ms
    }

    private fun findDefaultSystemFont(): String? =
        DEFAULT_FONT_CANDIDATES.firstOrNull { File(it).isFile }

    private fun readBoundedBody(response: Response, maxBytes: Long): ByteArray? = response.use { res ->
      if (res.code != 200) return@use null
      val body = res.body ?: return@use null
      val declared = body.contentLength()
      if (declared > maxBytes) return@use null
      val source = body.source()
      try {
        val buffer = Buffer()
        while (source.read(buffer, 16_384) != -1L) {
          if (buffer.size > maxBytes) return@use null
        }
        buffer.readByteArray()
      } catch (_: IOException) {
        null
      }
    }
  }
}
