package tv.getportico.portico.media

import android.graphics.Bitmap

/**
 * JNI bridge for Portico's native `libass` styled ASS/SSA subtitle renderer
 * (`src/main/cpp/portico_libass_jni.c`).
 *
 * Gracefully reports `isAvailable() == false` when the native library is absent (e.g. JVM unit
 * tests or debug builds without prebuilt media-engine `.so` binaries), allowing callers to fall
 * back cleanly to Media3's built-in `SsaParser` text cue rendering.
 */
object PorticoLibassNative {
  const val RENDER_ERROR = -1
  const val RENDER_UNCHANGED = 0
  const val RENDER_DRAWN = 1
  const val RENDER_EMPTY = 2
  /** No track was ready, so `libass` was not asked: its idea of the last frame drawn has not moved on. */
  const val RENDER_INACTIVE = 3

  /** Injectable backend seam so unit tests can exercise libass lifecycle without native `.so`. */
  interface Backend {
    fun isAvailable(): Boolean
    fun create(): Long
    /** Caps the renderer's caches: [glyphMax] outlines, and [bitmapMaxMb] megabytes of drawn glyphs in all. */
    fun setCacheLimits(handle: Long, glyphMax: Int, bitmapMaxMb: Int)
    fun setFontsDir(handle: Long, fontsDir: String?)
    fun addFont(handle: Long, name: String, data: ByteArray)
    fun configureFonts(handle: Long, defaultFontPath: String?, defaultFamily: String?)
    fun setFrameSize(handle: Long, width: Int, height: Int)
    fun setStorageSize(handle: Long, width: Int, height: Int)
    fun setFontScale(handle: Long, scale: Double)
    fun createTrack(handle: Long): Boolean
    fun loadData(handle: Long, data: ByteArray): Boolean
    fun processCodecPrivate(handle: Long, data: ByteArray): Boolean
    fun processData(handle: Long, data: ByteArray): Boolean
    fun processChunk(handle: Long, data: ByteArray, timecodeMs: Long, durationMs: Long): Boolean
    fun flushEvents(handle: Long)
    fun renderFrame(handle: Long, timeMs: Long, bitmap: Bitmap, forceRender: Boolean): Int
    fun release(handle: Long)
  }

  /** Production JNI-backed [Backend]. */
  val nativeBackend: Backend = object : Backend {
    override fun isAvailable(): Boolean = PorticoLibassNative.isAvailable()
    override fun create(): Long = nativeCreate()
    override fun setCacheLimits(handle: Long, glyphMax: Int, bitmapMaxMb: Int) = nativeSetCacheLimits(handle, glyphMax, bitmapMaxMb)
    override fun setFontsDir(handle: Long, fontsDir: String?) = nativeSetFontsDir(handle, fontsDir)
    override fun addFont(handle: Long, name: String, data: ByteArray) = nativeAddFont(handle, name, data)
    override fun configureFonts(handle: Long, defaultFontPath: String?, defaultFamily: String?) =
        nativeConfigureFonts(handle, defaultFontPath, defaultFamily)
    override fun setFrameSize(handle: Long, width: Int, height: Int) = nativeSetFrameSize(handle, width, height)
    override fun setStorageSize(handle: Long, width: Int, height: Int) = nativeSetStorageSize(handle, width, height)
    override fun setFontScale(handle: Long, scale: Double) = nativeSetFontScale(handle, scale)
    override fun createTrack(handle: Long): Boolean = nativeCreateTrack(handle)
    override fun loadData(handle: Long, data: ByteArray): Boolean = nativeLoadData(handle, data)
    override fun processCodecPrivate(handle: Long, data: ByteArray): Boolean = nativeProcessCodecPrivate(handle, data)
    override fun processData(handle: Long, data: ByteArray): Boolean = nativeProcessData(handle, data)
    override fun processChunk(handle: Long, data: ByteArray, timecodeMs: Long, durationMs: Long): Boolean =
        nativeProcessChunk(handle, data, timecodeMs, durationMs)
    override fun flushEvents(handle: Long) = nativeFlushEvents(handle)
    override fun renderFrame(handle: Long, timeMs: Long, bitmap: Bitmap, forceRender: Boolean): Int =
        nativeRenderFrame(handle, timeMs, bitmap, forceRender)
    override fun release(handle: Long) = nativeRelease(handle)
  }

  @Volatile private var availabilityOverride: Boolean? = null

  /** Test seam for deterministic JVM unit tests without prebuilt native `.so` binaries. */
  fun setAvailabilityOverrideForTest(available: Boolean?) {
    availabilityOverride = available
  }

  /** True when `libportico_media_jni.so` (and `libass.so`) is loaded and usable. */
  fun isAvailable(): Boolean = availabilityOverride ?: PorticoMediaNativeLoader.load()

  @JvmStatic external fun nativeCreate(): Long
  @JvmStatic external fun nativeSetCacheLimits(handle: Long, glyphMax: Int, bitmapMaxMb: Int)
  @JvmStatic external fun nativeSetFontsDir(handle: Long, fontsDir: String?)
  @JvmStatic external fun nativeAddFont(handle: Long, name: String, data: ByteArray)
  @JvmStatic external fun nativeConfigureFonts(handle: Long, defaultFontPath: String?, defaultFamily: String?)
  @JvmStatic external fun nativeSetFrameSize(handle: Long, width: Int, height: Int)
  @JvmStatic external fun nativeSetStorageSize(handle: Long, width: Int, height: Int)
  @JvmStatic external fun nativeSetFontScale(handle: Long, scale: Double)
  @JvmStatic external fun nativeCreateTrack(handle: Long): Boolean
  @JvmStatic external fun nativeLoadData(handle: Long, data: ByteArray): Boolean
  @JvmStatic external fun nativeProcessCodecPrivate(handle: Long, data: ByteArray): Boolean
  @JvmStatic external fun nativeProcessData(handle: Long, data: ByteArray): Boolean
  @JvmStatic external fun nativeProcessChunk(handle: Long, data: ByteArray, timecodeMs: Long, durationMs: Long): Boolean
  @JvmStatic external fun nativeFlushEvents(handle: Long)
  @JvmStatic external fun nativeRenderFrame(handle: Long, timeMs: Long, bitmap: Bitmap, forceRender: Boolean): Int
  @JvmStatic external fun nativeRelease(handle: Long)
}
