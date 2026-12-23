package tv.getportico.portico.media

import android.graphics.Bitmap
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.text.Cue
import androidx.media3.common.text.CueGroup
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Manages the native `libass` subtitle rendering session for Android Media3, supporting:
 * 1. **Sidecar ASS/SSA subtitle URLs** (fetched via Media3's authenticated [DataSource.Factory]
 *    with optional attached fonts and subtitle offset).
 * 2. **Embedded MKV ASS/SSA subtitle tracks** (receiving `CodecPrivate` from
 *    [PorticoLibassSubtitleParser] and real presentation timestamps from `Player.Listener.onCues`
 *    via [onPlaybackCues], flushing cleanly on seek/track switch).
 *
 * Design & performance guarantees:
 * - Never scans `/system/fonts` into heap (which can exceed 90 MB on modern Android devices).
 *   Instead configures a single deliberate default font matched to the subtitle track's script
 *   (Latin/Cyrillic/Greek, CJK, Arabic, Hebrew, Devanagari, Thai) alongside attached fonts.
 * - Every native call runs on the background [workerExecutor] or the view's render thread, under
 *   [nativeLock]. A render or a large script can hold that lock for many milliseconds, so the main
 *   thread and ExoPlayer's loader thread never take it: they touch only the state behind
 *   [stateLock], which is held for a few field accesses, or read the volatile flags. The two locks
 *   nest in one order, native then state.
 * - On a [lowMemory] device the renderer's glyph caches are capped; `libass` otherwise lets them
 *   grow to 192 MB, several times the media buffer such a device is given.
 */
class PorticoLibassController(
  private val backend: PorticoLibassNative.Backend = PorticoLibassNative.nativeBackend,
  private val mainPoster: ((Runnable) -> Unit)? = null,
  workerExecutor: Executor? = null,
  private val fontFileExists: (String) -> Boolean = { path -> File(path).isFile },
  private val readFontFile: (String) -> ByteArray? = ::readSystemFont,
  private val lowMemory: Boolean = false,
) {
  data class FontAttachment(val name: String, val data: ByteArray)

  data class EmbeddedTrackKey(
    val id: String?,
    val language: String?,
    val label: String?,
    val forced: Boolean,
    val ordinal: Int,
  ) {
    fun matchesIdentity(other: EmbeddedTrackKey): Boolean =
        id == other.id &&
            language == other.language &&
            label == other.label &&
            forced == other.forced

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

  private data class ExtractedAssChunk(
    val chunkId: Long,
    val chunk: ByteArray,
    val startMs: Long,
    val durationMs: Long,
    val contentHash: Int,
  )

  private class EmbeddedTrackBuffer(
    val key: EmbeddedTrackKey,
    var codecPrivate: ByteArray?,
    val extractedChunks: ArrayList<ExtractedAssChunk> = ArrayList(),
    val extractedDedupeKeys: HashSet<Long> = HashSet(),
  )

  private data class PendingCueChunk(
    val id: Long,
    val trackKey: EmbeddedTrackKey,
    val chunk: ByteArray,
    val durationMs: Long,
    @Volatile var extractedStartMs: Long = C.TIME_UNSET,
  )

  private val ownedExecutor: ExecutorService? = if (workerExecutor == null) {
    Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "portico-libass").apply { isDaemon = true }
    }
  } else {
    null
  }
  private val worker: Executor = workerExecutor ?: ownedExecutor!!

  private val mainHandler: Handler? by lazy {
    try {
      Looper.getMainLooper()?.let { Handler(it) }
    } catch (_: Throwable) {
      null
    }
  }

  /** Guards the native handle and what has been given to it: fonts, and the events of the current track. */
  private val nativeLock = Any()
  private var nativeHandle: Long = 0L
  private var configuredFontPath: String? = null
  /** System fonts added to the handle beside its default one. */
  private val addedSystemFonts = HashSet<String>()
  /** The attached fonts the handle was made with, or null when some of them could not be read. */
  private var handleFontKey: List<Any>? = null

  private val stateLock = Any()
  @Volatile private var released = false
  @Volatile private var active = false
  @Volatile private var loaded = false
  private var activeMode: Mode = Mode.NONE
  private var activeEmbeddedKey: EmbeddedTrackKey? = null
  private var activeEmbeddedFormat: Format? = null
  private var frameWidth = 0
  private var frameHeight = 0
  private var storageWidth = 0
  private var storageHeight = 0
  private var fontScale = 1.0
  @Volatile private var subtitleOffsetMs = 0L
  private var defaultFontFamily: String = "sans-serif"

  private val embeddedTracks = LinkedHashMap<EmbeddedTrackKey, EmbeddedTrackBuffer>()
  private var embeddedOrdinalCounter = 0

  // Bounded LRU-like map from parser-issued chunkId -> raw Matroska ASS chunk + duration.
  // Populated at extraction time and timestamped synchronously when Media3 emits the transcoded
  // sample's real `timeUs` (with `onPlaybackCues` as a fallback when no extractor wrapper is used).
  private val pendingCueChunks = LinkedHashMap<Long, PendingCueChunk>(256, 0.75f, false)
  private val nextCueChunkId = AtomicLong(1L)

  // Guarded by nativeLock. Per-active-track-epoch deduplication so overlapping cues never re-feed with shifted
  // presentation times and MKVs with duplicate/zero ReadOrder never have cues dropped by libass.
  private val fedChunkIds = HashSet<Long>()
  private val usedReadOrders = HashMap<Int, String>()
  private val fedContentKeys = HashSet<String>()
  private var nextSyntheticReadOrder = 0

  // Guarded by stateLock.
  private var activeCodecPrivateLoaded = false
  private var activeFonts = NO_FONTS
  /**
   * The active track has taken the chunks extracted so far, so a later one is fed as it arrives.
   * Set in the same step that copies the extracted chunks for replay: none falls between the two.
   */
  private var acceptsChunks = false

  // Thread-local staging queue connecting PorticoLibassSubtitleParser.parse() to the synchronous
  // delegate TrackOutput.sampleMetadata(sampleTimeUs, ...) call inside SubtitleTranscodingTrackOutput.
  private val stagedExtractedChunkIds = object : ThreadLocal<ArrayDeque<Long>>() {
    override fun initialValue(): ArrayDeque<Long> = ArrayDeque(2)
  }

  private val fetchGeneration = AtomicInteger(0)

  /** Existence of a system font file does not change while the app runs, and is asked for once per character. */
  private val knownFontFiles = ConcurrentHashMap<String, Boolean>()

  /** Notified on the main thread when a track becomes active, finishes loading, fails or is turned off. */
  @Volatile var onStateChanged: (() -> Unit)? = null

  private val renderListeners = CopyOnWriteArraySet<() -> Unit>()
  private val renderRequested = AtomicBoolean(false)

  /**
   * [listener] runs on the main thread after the picture for the current position may have changed
   * without the state changing: dialogue arrived, or the offset, scale or size did. `libass`
   * compares each frame with its last, so an ordinary render is enough. Requests are merged.
   */
  fun addRenderListener(listener: () -> Unit) { renderListeners.add(listener) }

  fun removeRenderListener(listener: () -> Unit) { renderListeners.remove(listener) }

  private enum class Mode { NONE, SIDECAR, EMBEDDED }

  fun isAvailable(): Boolean = !released && backend.isAvailable()

  /** True while an ASS/SSA track (sidecar or embedded) is actively owned by `libass` (lock-free for UI vsync). */
  val isActive: Boolean
    get() = !released && active

  /** True when `libass` has loaded a track ready to composite frames (lock-free for UI vsync). */
  val hasContent: Boolean
    get() = !released && active && loaded

  /**
   * True when `libass` is active and available, so Media3's plain-text `SubtitleView` /
   * `PorticoSubtitleSelection` MUST be suppressed to prevent double-rendered subtitles. Read on
   * every subtitle and player-view update, so it takes no lock.
   */
  val shouldSuppressPlainTextSubtitles: Boolean
    get() = !released && active && backend.isAvailable()

  val currentOffsetMs: Long
    get() = subtitleOffsetMs

  fun setSubtitleOffsetMs(offsetMs: Long) {
    val clamped = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
    synchronized(stateLock) {
      if (subtitleOffsetMs == clamped) return
      subtitleOffsetMs = clamped
    }
    requestRender()
  }

  fun setFontScale(scale: Double) {
    val clamped = if (scale.isFinite() && scale > 0.0) scale.coerceIn(0.5, 3.0) else 1.0
    synchronized(stateLock) {
      if (fontScale == clamped) return
      fontScale = clamped
    }
    applyGeometry()
  }

  fun setStorageSize(width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    synchronized(stateLock) {
      if (storageWidth == width && storageHeight == height) return
      storageWidth = width
      storageHeight = height
    }
    applyGeometry()
  }

  fun setFrameSize(width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    synchronized(stateLock) {
      if (frameWidth == width && frameHeight == height) return
      frameWidth = width
      frameHeight = height
    }
    applyGeometry()
  }

  /** Gives the current sizes and scale to the renderer. A handle made later is given them when it is made. */
  private fun applyGeometry() = onWorker {
    val applied = synchronized(nativeLock) {
      if (nativeHandle != 0L) setGeometryNative(nativeHandle)
      nativeHandle != 0L
    }
    if (applied) requestRender()
  }

  private fun setGeometryNative(handle: Long) {
    val frame: Pair<Int, Int>
    val storage: Pair<Int, Int>
    val scale: Double
    synchronized(stateLock) {
      frame = frameWidth to frameHeight
      storage = storageWidth to storageHeight
      scale = fontScale
    }
    if (frame.first > 0 && frame.second > 0) backend.setFrameSize(handle, frame.first, frame.second)
    if (storage.first > 0 && storage.second > 0) backend.setStorageSize(handle, storage.first, storage.second)
    backend.setFontScale(handle, scale)
  }

  /**
   * Loads a complete sidecar `.ass`/`.ssa` document (and optional attached fonts) into `libass`
   * on the background worker thread. Returns `true` iff the load was accepted.
   */
  fun loadSidecarData(
    data: ByteArray,
    fonts: List<FontAttachment> = emptyList(),
    offsetMs: Long = subtitleOffsetMs,
  ): Boolean {
    if (data.isEmpty() || data.size > MAX_SUBTITLE_BYTES) return false
    val generation = fetchGeneration.incrementAndGet()
    synchronized(stateLock) {
      if (released || !backend.isAvailable()) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      activeMode = Mode.SIDECAR
      activeEmbeddedKey = null
      activeEmbeddedFormat = null
      activeFonts = NO_FONTS
      acceptsChunks = false
      active = true
      loaded = false
    }
    onWorker {
      if (loadSidecarOnWorker(generation, data, fonts, fonts.map { Triple(it.name, it.data.size, it.data.contentHashCode()) }) != null) {
        notifyStateChanged()
      }
    }
    return true
  }

  /**
   * Gives a whole script to the renderer. Answers whether it is ready to draw, or null when
   * another track was chosen meanwhile. A script that could not be loaded leaves nothing active,
   * so the plain-text subtitles are no longer held back for it.
   */
  private fun loadSidecarOnWorker(generation: Int, data: ByteArray, fonts: List<FontAttachment>, fontKey: List<Any>?): Boolean? {
    val sample = String(data, 0, minOf(data.size, 65_536), Charsets.UTF_8)
    synchronized(nativeLock) {
      if (!isCurrent(generation, Mode.SIDECAR)) return null
      val handle = ensureHandleNative(fonts, fontKey, selectSystemFontForText(sample))
      var parsed = false
      if (handle != 0L) {
        for (path in systemFontsForText(sample)) keepSystemFontNative(path)
        resetTrackEpochNative()
        parsed = backend.loadData(handle, data)
      }
      return synchronized(stateLock) {
        if (!isCurrent(generation, Mode.SIDECAR)) return@synchronized null
        active = parsed
        loaded = parsed
        parsed
      }
    }
  }

  /** Whether the load that took [generation] is still the one wanted. */
  private fun isCurrent(generation: Int, mode: Mode): Boolean = synchronized(stateLock) {
    !released && active && fetchGeneration.get() == generation && activeMode == mode && backend.isAvailable()
  }

  /**
   * Fetches a sidecar `.ass`/`.ssa` URL (and optional attached font URLs) using Media3's
   * authenticated [dataSourceFactory] on the background worker thread and loads the result into
   * `libass`.
   */
  fun loadSidecarUrl(
    url: String,
    dataSourceFactory: DataSource.Factory,
    fontUrls: List<Pair<String, String>> = emptyList(),
    offsetMs: Long = 0L,
    onStatus: ((String) -> Unit)? = null,
  ): Boolean {
    if (!isAvailable()) return false
    val generation = fetchGeneration.incrementAndGet()
    val parsedUri = try {
      Uri.parse(url).takeIf { !it.scheme.isNullOrBlank() }
    } catch (_: Exception) {
      null
    }
    if (parsedUri == null) {
      postMain {
        if (fetchGeneration.get() == generation) {
          disable()
          onStatus?.invoke("Selected ASS subtitle address is invalid.")
        }
      }
      return false
    }
    synchronized(stateLock) {
      if (released) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      activeMode = Mode.SIDECAR
      activeEmbeddedKey = null
      activeEmbeddedFormat = null
      activeFonts = NO_FONTS
      acceptsChunks = false
      active = true
      loaded = false
    }
    notifyStateChanged()

    val fonts = FontRequest(fontUrls.take(MAX_FONTS), dataSourceFactory)
    onWorker {
      if (fetchGeneration.get() != generation || released) return@onWorker
      val subtitleBytes = readFromDataSource(
          dataSourceFactory = dataSourceFactory,
          uri = parsedUri,
          maxBytes = MAX_SUBTITLE_BYTES,
          headers = mapOf("Accept" to "text/x-ssa, text/plain, */*"),
          isCancelled = { fetchGeneration.get() != generation || released },
      )
      if (fetchGeneration.get() != generation || released) return@onWorker
      if (subtitleBytes == null || subtitleBytes.isEmpty()) {
        postMain {
          if (fetchGeneration.get() == generation && !released) {
            disable()
            onStatus?.invoke("Subtitles are unavailable or access was revoked.")
          }
        }
        return@onWorker
      }
      val fetched = fetchFonts(fonts, generation) ?: return@onWorker
      val ok = loadSidecarOnWorker(generation, subtitleBytes, fetched.fonts, fetched.key) ?: return@onWorker
      notifyStateChanged()
      postMain {
        if (fetchGeneration.get() == generation && !released) {
          onStatus?.invoke(if (ok) "" else "Styled ASS subtitles could not be loaded.")
        }
      }
    }
    return true
  }

  private class FontRequest(val urls: List<Pair<String, String>>, val dataSourceFactory: DataSource.Factory?)

  /** [key] names the fonts when every one of them was read, so a handle that is missing some is not kept for the next track. */
  private class FetchedFonts(val fonts: List<FontAttachment>, val key: List<Any>?)

  /**
   * Reads a track's attached fonts on the worker thread, within [MAX_FONT_BYTES] in all. A font
   * that cannot be read is left out: its text is drawn in another. Null when no longer wanted.
   */
  private fun fetchFonts(request: FontRequest, generation: Int): FetchedFonts? {
    val factory = request.dataSourceFactory
    if (request.urls.isEmpty() || factory == null) return FetchedFonts(emptyList(), emptyList())
    val isCancelled = { fetchGeneration.get() != generation || released }
    val fonts = ArrayList<FontAttachment>(request.urls.size)
    var total = 0L
    for ((name, fontUrl) in request.urls) {
      if (isCancelled()) return null
      val remaining = MAX_FONT_BYTES - total
      if (remaining <= 0L) break
      val uri = try {
        Uri.parse(fontUrl).takeIf { !it.scheme.isNullOrBlank() }
      } catch (_: Exception) {
        null
      } ?: continue
      val bytes = readFromDataSource(factory, uri, remaining, emptyMap(), isCancelled)
      if (bytes != null && bytes.isNotEmpty()) {
        total += bytes.size
        fonts.add(FontAttachment(name, bytes))
      }
    }
    if (isCancelled()) return null
    return FetchedFonts(fonts, request.urls.takeIf { fonts.size == it.size })
  }

  /**
   * Registers an embedded MKV ASS/SSA subtitle track discovered by [PorticoLibassSubtitleParser]
   * and captures its `CodecPrivate` header from [format]. Reuses an existing key when the parser
   * is recreated for the same track format.
   */
  fun registerEmbeddedTrack(format: Format): EmbeddedTrackKey {
    val codecPrivate = extractCodecPrivate(format.initializationData)
    val result: Pair<EmbeddedTrackKey, Boolean> = synchronized(stateLock) {
      val existing = findMatchingRegisteredTrackLocked(format)
      val hadCodecPrivate = existing?.codecPrivate?.isNotEmpty() == true
      val key = existing?.key ?: EmbeddedTrackKey.fromFormat(format, embeddedOrdinalCounter++)
      if (existing != null) {
        if (codecPrivate != null) existing.codecPrivate = codecPrivate
      } else {
        embeddedTracks[key] = EmbeddedTrackBuffer(key, codecPrivate)
      }

      var shouldInit = false
      if (active && activeMode == Mode.EMBEDDED) {
        val pendingFormat = activeEmbeddedFormat
        if (activeEmbeddedKey == null && pendingFormat != null && findEmbeddedBufferLocked(pendingFormat)?.key == key) {
          activeEmbeddedKey = key
        }
        if (activeEmbeddedKey == key && (!loaded || (!activeCodecPrivateLoaded && !hadCodecPrivate && codecPrivate != null && codecPrivate.isNotEmpty()))) {
          shouldInit = true
        }
      }
      key to shouldInit
    }
    val (key, shouldInit) = result
    if (shouldInit) {
      initializeEmbeddedTrackAsync()
    }
    return key
  }

  /**
   * Stores a raw Matroska ASS/SSA dialogue chunk parsed by [PorticoLibassSubtitleParser] and
   * returns a unique ID carried inside Media3's cue pipeline.
   */
  fun registerPendingCueChunk(trackKey: EmbeddedTrackKey, chunk: ByteArray, durationMs: Long): Long {
    val id = nextCueChunkId.getAndIncrement()
    synchronized(stateLock) {
      if (pendingCueChunks.size >= MAX_PENDING_CUE_CHUNKS) {
        val oldest = pendingCueChunks.entries.iterator()
        if (oldest.hasNext()) {
          oldest.next()
          oldest.remove()
        }
      }
      pendingCueChunks[id] = PendingCueChunk(id, trackKey, chunk, durationMs)
    }
    return id
  }

  /**
   * Stages [chunkId] on the current extractor thread immediately before
   * `SubtitleTranscodingTrackOutput` writes the transcoded sample to its delegate `TrackOutput`.
   */
  fun stageExtractedChunk(chunkId: Long) {
    stagedExtractedChunkIds.get()?.addLast(chunkId)
  }

  /** Removes [chunkId] from the current thread's staging queue if it was not consumed. */
  fun unstageExtractedChunk(chunkId: Long) {
    val queue = stagedExtractedChunkIds.get() ?: return
    if (queue.isNotEmpty() && queue.last() == chunkId) {
      queue.removeLast()
    } else {
      queue.remove(chunkId)
    }
  }

  /**
   * Captures Media3's real extraction-time [sampleTimeUs] for the ASS chunk(s) just emitted by
   * [PorticoLibassSubtitleParser] on the current extractor thread, buffers them on the track, and
   * feeds them directly into `libass` when that embedded track is active.
   */
  fun commitExtractedSampleTime(sampleTimeUs: Long) {
    val queue = stagedExtractedChunkIds.get() ?: return
    if (queue.isEmpty()) return
    val chunkId = queue.removeFirst()
    if (sampleTimeUs == C.TIME_UNSET) return
    val startMs = (sampleTimeUs / 1000L).coerceAtLeast(0L)

    // This runs on ExoPlayer's loader thread: only the metadata is touched here, and the native
    // track is fed on the worker.
    val feedSpec: Pair<PendingCueChunk, Int>? = synchronized(stateLock) {
      if (released) return
      val pending = pendingCueChunks[chunkId] ?: return
      pending.extractedStartMs = startMs
      val buffer = embeddedTracks[pending.trackKey]
      if (buffer != null && pending.chunk.isNotEmpty()) {
        val contentHash = pending.chunk.contentHashCode()
        val dedupeKey = (startMs shl 20) xor (pending.durationMs shl 8) xor contentHash.toLong()
        if (buffer.extractedDedupeKeys.add(dedupeKey)) {
          if (buffer.extractedChunks.size >= MAX_PENDING_CUE_CHUNKS) {
            val removed = buffer.extractedChunks.removeAt(0)
            val removedKey = (removed.startMs shl 20) xor (removed.durationMs shl 8) xor removed.contentHash.toLong()
            buffer.extractedDedupeKeys.remove(removedKey)
          }
          buffer.extractedChunks.add(ExtractedAssChunk(chunkId, pending.chunk, startMs, pending.durationMs, contentHash))
        }
      }
      if (!active || activeMode != Mode.EMBEDDED || !backend.isAvailable()) {
        null
      } else {
        if (activeEmbeddedKey == null && activeEmbeddedFormat != null) {
          val resolved = findEmbeddedBufferLocked(activeEmbeddedFormat!!)
          if (resolved != null) activeEmbeddedKey = resolved.key
        }
        if ((activeEmbeddedKey == null || activeEmbeddedKey == pending.trackKey) && acceptsChunks) {
          pending to fetchGeneration.get()
        } else {
          null
        }
      }
    }

    if (feedSpec != null) {
      val (pending, generation) = feedSpec
      onWorker {
        val fed = synchronized(nativeLock) {
          isCurrent(generation, Mode.EMBEDDED) && feedChunkNative(pending.id, pending.chunk, startMs, pending.durationMs)
        }
        if (fed) requestRender()
      }
    }
  }

  /**
   * Activates an embedded MKV ASS/SSA subtitle track matching [format] and initializes `libass`
   * on the background worker thread using the track's `CodecPrivate` header.
   *
   * Media3's `MatroskaExtractor` does not read a file's attachments, so the fonts the track is
   * styled with come from [fontUrls], fetched through [dataSourceFactory] before the renderer is
   * made. Dialogue extracted meanwhile is kept and replayed.
   */
  fun activateEmbeddedTrack(
    format: Format,
    offsetMs: Long = 0L,
    fontUrls: List<Pair<String, String>> = emptyList(),
    dataSourceFactory: DataSource.Factory? = null,
  ): Boolean {
    fetchGeneration.incrementAndGet()
    synchronized(stateLock) {
      if (released || !backend.isAvailable()) return false
      subtitleOffsetMs = offsetMs.coerceIn(-MAX_OFFSET_MS, MAX_OFFSET_MS)
      activeMode = Mode.EMBEDDED
      activeEmbeddedKey = findEmbeddedBufferLocked(format)?.key
      activeEmbeddedFormat = format
      activeFonts = if (dataSourceFactory == null) NO_FONTS else FontRequest(fontUrls.take(MAX_FONTS), dataSourceFactory)
      active = true
      loaded = false
      acceptsChunks = false
      activeCodecPrivateLoaded = false
    }
    initializeEmbeddedTrackAsync()
    notifyStateChanged()
    return true
  }

  private fun initializeEmbeddedTrackAsync() {
    val generation = fetchGeneration.get()
    onWorker {
      val request = synchronized(stateLock) { if (isCurrent(generation, Mode.EMBEDDED)) activeFonts else null } ?: return@onWorker
      // Turning a track off and on again finds its fonts still in the renderer.
      val held = synchronized(nativeLock) { nativeHandle != 0L && handleFontKey == request.urls }
      val fonts = if (held) FetchedFonts(emptyList(), request.urls) else fetchFonts(request, generation) ?: return@onWorker
      val ready = synchronized(nativeLock) { initializeEmbeddedNative(generation, fonts) } ?: return@onWorker
      synchronized(stateLock) {
        if (!isCurrent(generation, Mode.EMBEDDED)) return@onWorker
        active = ready
        loaded = ready
      }
      notifyStateChanged()
    }
  }

  /** Makes the track and replays what was extracted ahead of it. Null when another track was chosen meanwhile. */
  private fun initializeEmbeddedNative(generation: Int, fonts: FetchedFonts): Boolean? {
    val codecPrivate: ByteArray?
    val language: String?
    synchronized(stateLock) {
      if (!isCurrent(generation, Mode.EMBEDDED)) return null
      val format = activeEmbeddedFormat
      val buffer = activeEmbeddedKey?.let { embeddedTracks[it] } ?: format?.let { findEmbeddedBufferLocked(it) }
      if (activeEmbeddedKey == null) activeEmbeddedKey = buffer?.key
      codecPrivate = buffer?.codecPrivate ?: format?.let { extractCodecPrivate(it.initializationData) }
      language = buffer?.key?.language ?: format?.language
    }
    val header = codecPrivate?.let { String(it, 0, minOf(it.size, 8192), Charsets.UTF_8) } ?: ""
    val handle = ensureHandleNative(fonts.fonts, fonts.key, selectSystemFontForText(header, languageHint = language))
    if (handle == 0L || !backend.createTrack(handle)) return false
    resetTrackEpochNative()
    if (codecPrivate != null && codecPrivate.isNotEmpty()) backend.processCodecPrivate(handle, codecPrivate)
    // Replay any chunks already extracted ahead of activation so playback at t=0 or after
    // track switching renders immediately without waiting for the next cue boundary.
    val extracted = synchronized(stateLock) {
      if (!isCurrent(generation, Mode.EMBEDDED)) return null
      activeCodecPrivateLoaded = codecPrivate != null && codecPrivate.isNotEmpty()
      acceptsChunks = true
      extractedChunksLocked()
    }
    for (chunk in extracted) feedChunkNative(chunk.chunkId, chunk.chunk, chunk.startMs, chunk.durationMs)
    return true
  }

  private fun extractedChunksLocked(): List<ExtractedAssChunk> =
      activeEmbeddedKey?.let { embeddedTracks[it]?.extractedChunks?.toList() } ?: emptyList()

  /**
   * Processes a Media3 [CueGroup] at playback time:
   * - Strips all hidden `libass` marker cues (`\u0000PORTICO_ASS:<id>`) so they can never be drawn
   *   as plain text.
   * - When `libass` is active in [Mode.EMBEDDED], feeds any marker chunk not already ingested at
   *   extraction time using its extracted timestamp or `cueGroup.presentationTimeUs / 1000L`, and
   *   returns an empty list to suppress plain-text fallback cues (no double-rendering).
   * - When `libass` is NOT active, returns the remaining visible plain-text/bitmap cues untouched.
   */
  fun onPlaybackCues(cueGroup: CueGroup): List<Cue> {
    val visible = ArrayList<Cue>(cueGroup.cues.size)
    val markerIds = ArrayList<Long>(2)
    for (cue in cueGroup.cues) {
      val id = decodeEmbeddedCueToken(cue.text)
      if (id != null) {
        markerIds.add(id)
      } else {
        visible.add(cue)
      }
    }

    val fallbackStartMs = if (cueGroup.presentationTimeUs != C.TIME_UNSET) {
      (cueGroup.presentationTimeUs / 1000L).coerceAtLeast(0L)
    } else {
      0L
    }

    val toFeed: List<PendingCueChunk>
    val suppressPlainText = shouldSuppressPlainTextSubtitles
    synchronized(stateLock) {
      if (!suppressPlainText || activeMode != Mode.EMBEDDED || markerIds.isEmpty()) {
        toFeed = emptyList()
      } else {
        val matched = ArrayList<PendingCueChunk>(markerIds.size)
        for (id in markerIds) {
          val pending = pendingCueChunks[id] ?: continue
          if (activeEmbeddedKey == null && activeEmbeddedFormat != null) {
            val resolved = findEmbeddedBufferLocked(activeEmbeddedFormat!!)
            if (resolved != null) activeEmbeddedKey = resolved.key
          }
          if ((activeEmbeddedKey == null || activeEmbeddedKey == pending.trackKey)) {
            matched.add(pending)
          }
        }
        toFeed = matched
      }
    }

    if (toFeed.isNotEmpty()) {
      val generation = fetchGeneration.get()
      onWorker {
        val fed = synchronized(nativeLock) {
          if (!isCurrent(generation, Mode.EMBEDDED)) return@synchronized false
          var any = false
          for (item in toFeed) {
            val startMs = if (item.extractedStartMs != C.TIME_UNSET) item.extractedStartMs else fallbackStartMs
            // One already fed when it was extracted is left alone.
            if (feedChunkNative(item.id, item.chunk, startMs, item.durationMs)) any = true
          }
          any
        }
        if (fed) requestRender()
      }
    }

    return if (suppressPlainText) emptyList() else visible
  }

  /** Flushes queued ASS dialogue events on seek or track reset and replays cached extracted chunks. */
  fun onEmbeddedReset(key: EmbeddedTrackKey? = null) {
    val shouldFlush = synchronized(stateLock) {
      if (released) return
      val matches = key == null || activeEmbeddedKey == null || activeEmbeddedKey == key
      active && activeMode == Mode.EMBEDDED && matches && acceptsChunks
    }
    if (shouldFlush) {
      val generation = fetchGeneration.get()
      onWorker {
        val flushed = synchronized(nativeLock) {
          val extracted = synchronized(stateLock) { if (isCurrent(generation, Mode.EMBEDDED)) extractedChunksLocked() else null }
          if (extracted == null || nativeHandle == 0L) return@synchronized false
          backend.flushEvents(nativeHandle)
          resetTrackEpochNative()
          for (chunk in extracted) feedChunkNative(chunk.chunkId, chunk.chunk, chunk.startMs, chunk.durationMs)
          true
        }
        if (flushed) requestRender()
      }
    }
  }

  /** Clears embedded track metadata and cached cue chunks when loading a new media source. */
  fun clearEmbeddedTracks() {
    synchronized(stateLock) {
      embeddedTracks.clear()
      embeddedOrdinalCounter = 0
      pendingCueChunks.clear()
      activeEmbeddedKey = null
      activeEmbeddedFormat = null
      activeCodecPrivateLoaded = false
    }
    onWorker { synchronized(nativeLock) { resetTrackEpochNative() } }
  }

  private fun resetTrackEpochNative() {
    fedChunkIds.clear()
    usedReadOrders.clear()
    fedContentKeys.clear()
    nextSyntheticReadOrder = 0
  }

  private fun feedChunkNative(chunkId: Long, chunk: ByteArray, startMs: Long, durationMs: Long): Boolean {
    if (chunk.isEmpty() || nativeHandle == 0L) return false
    if (!fedChunkIds.add(chunkId)) return false
    val chunkText = String(chunk, Charsets.UTF_8)
    val prepared = deduplicateMatroskaReadOrderNative(chunk, startMs, durationMs) ?: return false
    for (path in systemFontsForText(chunkText)) keepSystemFontNative(path)
    backend.processChunk(nativeHandle, prepared, startMs, durationMs)
    return true
  }

  /**
   * Preserves `libass` duplicate suppression across backward seeks (Media3 `MatroskaExtractor`
   * re-extracts chunks without resetting the subtitle parser) while still rewriting genuinely
   * distinct events that collide on a duplicate/zero `ReadOrder`. Returns `null` when the exact
   * same timed event was already fed in the current track epoch so it is never drawn twice.
   */
  private fun deduplicateMatroskaReadOrderNative(chunk: ByteArray, startMs: Long, durationMs: Long): ByteArray? {
    var commaIndex = -1
    for (i in chunk.indices) {
      if (chunk[i] == ','.code.toByte()) {
        commaIndex = i
        break
      }
    }
    if (commaIndex <= 0) {
      val key = "$startMs:$durationMs:${String(chunk, Charsets.UTF_8)}"
      return if (fedContentKeys.add(key)) chunk else null
    }
    val payload = String(chunk, commaIndex, chunk.size - commaIndex, Charsets.UTF_8)
    val contentKey = "$startMs:$durationMs:$payload"
    if (!fedContentKeys.add(contentKey)) {
      return null
    }
    val parsedOrder = String(chunk, 0, commaIndex, Charsets.UTF_8).trim().toIntOrNull() ?: return chunk
    if (!usedReadOrders.containsKey(parsedOrder)) {
      usedReadOrders[parsedOrder] = contentKey
      if (parsedOrder >= nextSyntheticReadOrder) {
        nextSyntheticReadOrder = parsedOrder + 1
      }
      return chunk
    }
    while (usedReadOrders.containsKey(nextSyntheticReadOrder)) {
      nextSyntheticReadOrder++
    }
    val replacement = nextSyntheticReadOrder++
    usedReadOrders[replacement] = contentKey
    val prefix = replacement.toString().toByteArray(Charsets.UTF_8)
    val tailLen = chunk.size - commaIndex
    val rewritten = ByteArray(prefix.size + tailLen)
    System.arraycopy(prefix, 0, rewritten, 0, prefix.size)
    System.arraycopy(chunk, commaIndex, rewritten, prefix.size, tailLen)
    return rewritten
  }

  /**
   * Composites subtitles for [playbackPositionMs] into [bitmap], applying `subtitleOffsetMs`.
   * Returns one of [PorticoLibassNative.RENDER_UNCHANGED], [PorticoLibassNative.RENDER_DRAWN],
   * [PorticoLibassNative.RENDER_EMPTY], [PorticoLibassNative.RENDER_INACTIVE], or
   * [PorticoLibassNative.RENDER_ERROR]. Called on the view's render thread, never on the main one.
   */
  fun renderFrame(playbackPositionMs: Long, bitmap: Bitmap, forceRender: Boolean = false): Int {
    synchronized(nativeLock) {
      if (!hasContent || nativeHandle == 0L) {
        return PorticoLibassNative.RENDER_INACTIVE
      }
      val effectiveMs = (playbackPositionMs - subtitleOffsetMs).coerceAtLeast(0L)
      return backend.renderFrame(nativeHandle, effectiveMs, bitmap, forceRender)
    }
  }

  /**
   * Deactivates ASS/SSA rendering and flushes active events. When [releaseNativeHandle] is `true`,
   * frees the underlying native `libass` handle while keeping this controller reusable for future
   * playback sessions. The state changes at once; the native half follows on the worker, ahead of
   * whatever is loaded next.
   */
  fun disable(releaseNativeHandle: Boolean = false) {
    fetchGeneration.incrementAndGet()
    val wasActive = synchronized(stateLock) {
      val prev = active || loaded
      active = false
      loaded = false
      activeMode = Mode.NONE
      activeEmbeddedKey = null
      activeEmbeddedFormat = null
      activeCodecPrivateLoaded = false
      activeFonts = NO_FONTS
      acceptsChunks = false
      prev
    }
    onWorker {
      synchronized(nativeLock) {
        resetTrackEpochNative()
        if (releaseNativeHandle) releaseHandleNative() else if (nativeHandle != 0L) backend.flushEvents(nativeHandle)
      }
    }
    if (wasActive) notifyStateChanged()
  }

  /** Cancels any pending loads and frees the native `libass` handle on the worker, after a frame being drawn. */
  fun release() {
    fetchGeneration.incrementAndGet()
    synchronized(stateLock) {
      released = true
      active = false
      loaded = false
      activeMode = Mode.NONE
      activeEmbeddedKey = null
      activeEmbeddedFormat = null
      embeddedTracks.clear()
      embeddedOrdinalCounter = 0
      pendingCueChunks.clear()
      activeCodecPrivateLoaded = false
      activeFonts = NO_FONTS
      acceptsChunks = false
    }
    onWorker {
      synchronized(nativeLock) {
        resetTrackEpochNative()
        releaseHandleNative()
      }
    }
    // Not shutdownNow(), which would drop the release that was just queued.
    ownedExecutor?.shutdown()
    notifyStateChanged()
  }

  private fun releaseHandleNative() {
    val handle = nativeHandle
    nativeHandle = 0L
    configuredFontPath = null
    addedSystemFonts.clear()
    handleFontKey = null
    if (handle != 0L) backend.release(handle)
  }

  private fun ensureHandleNative(fonts: List<FontAttachment>, fontKey: List<Any>?, defaultFontPath: String?): Long {
    // A font cannot be taken out of a handle: one made with other attached fonts is replaced, so
    // no track is drawn in the fonts of another.
    if (nativeHandle != 0L && (fontKey == null || handleFontKey != fontKey)) releaseHandleNative()
    if (nativeHandle == 0L) {
      val created = backend.create()
      if (created == 0L) return 0L
      nativeHandle = created
      if (lowMemory) backend.setCacheLimits(created, LOW_MEMORY_GLYPHS, LOW_MEMORY_BITMAP_CACHE_MB)
      // Deliberately DO NOT pass "/system/fonts" to setFontsDir: libass's load_fonts_from_dir
      // reads every file in that directory into heap (65-95 MB on Android). Instead register
      // only explicit track font attachments and configure one deliberate script-matched font.
      for (font in fonts) {
        if (font.data.isNotEmpty()) {
          backend.addFont(created, font.name, font.data)
        }
      }
      handleFontKey = fontKey
      backend.configureFonts(created, defaultFontPath, defaultFontFamily)
      configuredFontPath = defaultFontPath
      setGeometryNative(created)
    } else if (defaultFontPath != null) {
      keepSystemFontNative(defaultFontPath)
    }
    return nativeHandle
  }

  /**
   * Adds a system font a script needs, once, beside the ones already there: `libass` falls back to
   * any font it holds that has the character, so lines in different scripts keep their glyphs.
   *
   * The default font is read from its file as it is used, and an added one is copied into memory.
   * The CJK file is tens of megabytes, so it takes the default's place and the smaller font it
   * replaces is the one added.
   */
  private fun keepSystemFontNative(path: String) {
    if (nativeHandle == 0L || path == configuredFontPath || path in addedSystemFonts) return
    val previous = configuredFontPath
    if (previous != null && path !in CJK_FONT_CANDIDATES) {
      addSystemFontNative(path)
      return
    }
    if (previous != null) addSystemFontNative(previous)
    backend.configureFonts(nativeHandle, path, defaultFontFamily)
    configuredFontPath = path
  }

  private fun addSystemFontNative(path: String) {
    if (!addedSystemFonts.add(path)) return
    val data = try { readFontFile(path) } catch (_: Exception) { null } catch (_: OutOfMemoryError) { null }
    if (data != null && data.isNotEmpty()) backend.addFont(nativeHandle, File(path).name, data)
  }

  private fun findMatchingRegisteredTrackLocked(format: Format): EmbeddedTrackBuffer? {
    val probe = EmbeddedTrackKey.fromFormat(format, 0)
    return embeddedTracks.values.firstOrNull { it.key.matchesIdentity(probe) }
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
    // Only fall back when there is unambiguously a single embedded ASS track in the file.
    return if (embeddedTracks.size == 1) embeddedTracks.values.first() else null
  }

  private fun isFontFile(path: String): Boolean = knownFontFiles.getOrPut(path) { fontFileExists(path) }

  fun selectSystemFontForText(text: String, languageHint: String? = null): String? {
    systemFontsForText(text).firstOrNull()?.let { return it }
    selectFontForLanguageHint(languageHint)?.let { return it }
    return DEFAULT_LATIN_FONT_CANDIDATES.firstOrNull { isFontFile(it) }
  }

  /** The system fonts for the non-Latin scripts in [text], in the order the scripts appear. */
  private fun systemFontsForText(text: String): Set<String> {
    var found: LinkedHashSet<String>? = null
    var last: List<String>? = null
    var i = 0
    while (i < text.length) {
      val cp = text.codePointAt(i)
      i += Character.charCount(cp)
      if (cp < 0x0590) continue
      val candidates = when {
        // CJK Unified Ideographs, Hiragana, Katakana, Hangul
        cp in 0x3040..0x30FF || cp in 0x4E00..0x9FFF || cp in 0x3400..0x4DBF || cp in 0xAC00..0xD7AF ->
            CJK_FONT_CANDIDATES
        // Arabic
        cp in 0x0600..0x06FF || cp in 0x0750..0x077F || cp in 0x08A0..0x08FF ->
            ARABIC_FONT_CANDIDATES
        // Hebrew
        cp in 0x0590..0x05FF -> HEBREW_FONT_CANDIDATES
        // Devanagari
        cp in 0x0900..0x097F -> DEVANAGARI_FONT_CANDIDATES
        // Thai
        cp in 0x0E00..0x0E7F -> THAI_FONT_CANDIDATES
        else -> null
      }
      if (candidates == null || candidates === last) continue
      last = candidates
      val path = candidates.firstOrNull { isFontFile(it) } ?: continue
      (found ?: LinkedHashSet<String>().also { found = it }).add(path)
    }
    return found ?: emptySet()
  }

  private fun selectFontForLanguageHint(language: String?): String? {
    val norm = language?.trim()?.lowercase(Locale.ROOT)?.substringBefore('-')?.substringBefore('_') ?: return null
    val candidates = when (norm) {
      "ja", "jpn", "zh", "zho", "chi", "ko", "kor" -> CJK_FONT_CANDIDATES
      "ar", "ara", "fa", "fas", "per", "ur", "urd" -> ARABIC_FONT_CANDIDATES
      "he", "heb", "iw" -> HEBREW_FONT_CANDIDATES
      "hi", "hin", "mr", "mar", "ne", "nep" -> DEVANAGARI_FONT_CANDIDATES
      "th", "tha" -> THAI_FONT_CANDIDATES
      else -> null
    }
    return candidates?.firstOrNull { isFontFile(it) }
  }

  private fun notifyStateChanged() {
    val listener = onStateChanged ?: return
    postMain { listener() }
  }

  private fun requestRender() {
    if (!hasContent || !renderRequested.compareAndSet(false, true)) return
    postMain {
      renderRequested.set(false)
      for (listener in renderListeners) listener()
    }
  }

  private fun onWorker(task: () -> Unit) {
    try {
      worker.execute(task)
    } catch (_: RejectedExecutionException) {
      // Released: its last task has already freed the handle.
    }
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
    private const val MAX_SUBTITLE_BYTES = 16L * 1024 * 1024
    private const val MAX_FONT_BYTES = 24L * 1024 * 1024
    private const val MAX_FONTS = 16
    private const val MAX_SYSTEM_FONT_BYTES = 32L * 1024 * 1024
    /** Matches the small media buffer of the same devices; `libass` splits it between its bitmap and composite caches. */
    private const val LOW_MEMORY_BITMAP_CACHE_MB = 24
    private const val LOW_MEMORY_GLYPHS = 2_000
    private val NO_FONTS = FontRequest(emptyList(), null)
    private const val MAX_OFFSET_MS = 86_400_000L
    private const val MAX_PENDING_CUE_CHUNKS = 4096
    private const val EMBEDDED_CUE_PREFIX = "\u0000PORTICO_ASS:"

    private val DEFAULT_LATIN_FONT_CANDIDATES = listOf(
        "/system/fonts/Roboto-Regular.ttf",
        "/system/fonts/NotoSans-Regular.ttf",
        "/system/fonts/DroidSans.ttf",
    )
    private val CJK_FONT_CANDIDATES = listOf(
        "/system/fonts/NotoSansCJK-Regular.ttc",
        "/system/fonts/DroidSansFallback.ttf",
    )
    private val ARABIC_FONT_CANDIDATES = listOf(
        "/system/fonts/NotoNaskhArabic-Regular.ttf",
        "/system/fonts/NotoSansArabic-Regular.ttf",
    )
    private val HEBREW_FONT_CANDIDATES = listOf(
        "/system/fonts/NotoSansHebrew-Regular.ttf",
    )
    private val DEVANAGARI_FONT_CANDIDATES = listOf(
        "/system/fonts/NotoSansDevanagari-Regular.ttf",
        "/system/fonts/NotoSansDevanagariUI-Regular.ttf",
    )
    private val THAI_FONT_CANDIDATES = listOf(
        "/system/fonts/NotoSansThai-Regular.ttf",
        "/system/fonts/NotoSansThaiUI-Regular.ttf",
    )

    private val TIMECODE_REGEX = Regex("^(\\d+):(\\d{1,2}):(\\d{1,2})[:.](\\d{1,3})$")

    fun encodeEmbeddedCueToken(chunkId: Long): String = "$EMBEDDED_CUE_PREFIX$chunkId"

    fun decodeEmbeddedCueToken(text: CharSequence?): Long? {
      if (text == null) return null
      val str = text.toString()
      if (!str.startsWith(EMBEDDED_CUE_PREFIX)) return null
      return str.substring(EMBEDDED_CUE_PREFIX.length).toLongOrNull()
    }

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

    private fun readSystemFont(path: String): ByteArray? =
        File(path).takeIf { it.isFile && it.length() <= MAX_SYSTEM_FONT_BYTES }?.readBytes()

    private fun readFromDataSource(
      dataSourceFactory: DataSource.Factory,
      uri: Uri,
      maxBytes: Long,
      headers: Map<String, String>,
      isCancelled: () -> Boolean,
    ): ByteArray? {
      val dataSource = dataSourceFactory.createDataSource()
      val spec = DataSpec.Builder()
          .setUri(uri)
          .setHttpRequestHeaders(headers)
          .build()
      return try {
        val length = dataSource.open(spec)
        if (length != C.LENGTH_UNSET.toLong() && length > maxBytes) return null
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16_384)
        var total = 0L
        while (true) {
          if (isCancelled()) return null
          val read = dataSource.read(buffer, 0, buffer.size)
          if (read == C.RESULT_END_OF_INPUT) break
          if (read <= 0) continue
          total += read
          if (total > maxBytes) return null
          out.write(buffer, 0, read)
        }
        out.toByteArray()
      } catch (_: IOException) {
        null
      } catch (_: Throwable) {
        null
      } finally {
        try {
          dataSource.close()
        } catch (_: Throwable) {
        }
      }
    }
  }
}
