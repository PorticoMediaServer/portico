package tv.getportico.portico

import android.app.ActivityManager
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.imagepipeline.cache.DefaultBitmapMemoryCacheParamsSupplier
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.fresco.FrescoModule
import com.facebook.react.shell.MainPackageConfig
import tv.getportico.portico.native.PorticoDeviceMemory
import tv.getportico.portico.native.PorticoPackage
import tv.getportico.portico.native.PorticoPlaybackController
import tv.getportico.portico.native.PorticoServerTrust

class MainApplication : Application(), ReactApplication {

  private val reactHostDelegate: Lazy<ReactHost> = lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList = PackageList(this, imageLimits()).packages.apply { add(PorticoPackage()) },
      // An APK that carries its JavaScript must not look for Metro: the debug build type sets
      // `BuildConfig.DEBUG` in both cases, so the packaging flag is the only reliable answer.
      useDevSupport = !BuildConfig.PORTICO_EMBEDDED_JAVASCRIPT,
    )
  }

  /**
   * A smaller cache of decoded pictures on a device with little memory; null leaves React
   * Native's own set-up. The rest of its configuration is kept as it is. React Native builds that
   * for a React context, which does not exist yet, and reads only the application from it.
   */
  @Suppress("DEPRECATION")
  private fun imageLimits(): MainPackageConfig? {
    if (!PorticoDeviceMemory.isLow(this)) return null
    val usual = DefaultBitmapMemoryCacheParamsSupplier(getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager)
    return MainPackageConfig(
        FrescoModule.getDefaultConfigBuilder(BridgeReactContext(this))
            .setBitmapMemoryCacheParamsSupplier { PorticoDeviceMemory.lowImageCache(usual.get()) }
            .build())
  }

  override val reactHost: ReactHost by reactHostDelegate

  override fun attachBaseContext(base: Context) {
    super.attachBaseContext(TelevisionDisplay.context(base))
  }

  override fun onCreate() {
    super.onCreate()
    // Before any client exists: every connection checks certificates the same way.
    PorticoServerTrust.install(this)
    TelevisionDisplay.install(this)
    loadReactNative(this)
    TelevisionDisplay.keep(this)
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    // The levels below this one stopped arriving in Android 14: what an app on screen may hold is
    // limited when it is made (PorticoDeviceMemory), and this gives back what waits behind it.
    if (level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) PorticoPlaybackController.shared?.releaseInBackground()
    if (shouldEvictMemoryCaches(level)) {
      handleMemoryPressure(level)
    }
  }

  override fun onLowMemory() {
    super.onLowMemory()
    PorticoPlaybackController.shared?.releaseInBackground()
    handleMemoryPressure(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
  }

  private fun handleMemoryPressure(level: Int) {
    // React Native's AppState memoryWarning event is iOS-only; evict Fresco's decoded bitmap
    // memory caches directly and notify JS so client-side artwork/query caches can trim too.
    try {
      if (Fresco.hasBeenInitialized()) {
        Fresco.getImagePipeline().clearMemoryCaches()
      }
    } catch (_: Throwable) {}
    try {
      val reactContext = if (reactHostDelegate.isInitialized()) reactHost.currentReactContext else null
      if (reactContext != null && reactContext.hasActiveReactInstance()) {
        val payload = Arguments.createMap().apply { putInt("level", level) }
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(MEMORY_WARNING_EVENT, payload)
      }
    } catch (_: Throwable) {}
  }

  companion object {
    internal const val MEMORY_WARNING_EVENT = "portico.memoryWarning"

    /** Evict in-memory image caches under real memory pressure, skipping UI_HIDDEN (Home button) so return keeps artwork warm. */
    internal fun shouldEvictMemoryCaches(level: Int): Boolean =
        level != ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN &&
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW
  }
}
