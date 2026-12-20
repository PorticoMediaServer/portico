package tv.getportico.portico.media

/**
 * Shared lazy loader for `libportico_media_jni.so` and its LGPL-2.1 FFmpeg / `libass`
 * dependencies. Safe to invoke on JVM unit-test hosts or debug builds without native binaries:
 * any [UnsatisfiedLinkError] or load failure is caught and cached as `false`.
 */
internal object PorticoMediaNativeLoader {
  private val DEPENDENCY_LIBS = arrayOf(
      "avutil",
      "swresample",
      "avcodec",
      "iconv",
      "fribidi",
      "freetype",
      "harfbuzz",
      "unibreak",
      "ass",
  )

  @Volatile private var loaded: Boolean? = null

  fun load(): Boolean {
    loaded?.let { return it }
    synchronized(this) {
      loaded?.let { return it }
      val ok = try {
        // Preload transitive shared libraries for older Android API 24-25 linkers; ignore
        // individual preload failures if the platform linker resolves them via DT_NEEDED.
        for (dep in DEPENDENCY_LIBS) {
          try {
            System.loadLibrary(dep)
          } catch (_: Throwable) {
          }
        }
        System.loadLibrary("portico_media_jni")
        true
      } catch (_: Throwable) {
        false
      }
      loaded = ok
      return ok
    }
  }
}
