package tv.getportico.portico.native

import android.content.ComponentCallbacks2
import androidx.media3.exoplayer.DefaultLoadControl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import tv.getportico.portico.MainApplication

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoAndroidPerfTest {

  @Test
  fun memoryTrimThresholdEvictsUnderPressureButNotUiHidden() {
    assertFalse(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE))
    assertTrue(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
    assertTrue(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
    assertFalse(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
    assertTrue(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
    assertTrue(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_MODERATE))
    assertTrue(MainApplication.shouldEvictMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_COMPLETE))
  }

  @Test
  fun mainApplicationMemoryCallbacksAreSafeBeforeReactHostInitialization() {
    val app = MainApplication()
    app.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
    app.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
    app.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
    app.onLowMemory()
  }

  @Test
  fun lowMemoryLoadControlCapsTargetBufferBytesTo32MiB() {
    val lowMem = PorticoPlaybackController.configureLoadControl(DefaultLoadControl.Builder(), lowMemoryDevice = true).build()
    val normal = PorticoPlaybackController.configureLoadControl(DefaultLoadControl.Builder(), lowMemoryDevice = false).build()

    val targetBytesField = DefaultLoadControl::class.java.getDeclaredField("targetBufferBytesOverwrite").apply { isAccessible = true }
    val prioritizeField = DefaultLoadControl::class.java.getDeclaredField("prioritizeTimeOverSizeThresholds").apply { isAccessible = true }

    assertEquals(32 * 1024 * 1024, targetBytesField.getInt(lowMem))
    assertFalse(prioritizeField.getBoolean(lowMem))
    assertEquals(-1, targetBytesField.getInt(normal))
  }

  @Test
  fun subtitleTickRunsOnlyForActivePlayingVideoWithTimedTextOverlay() {
    assertTrue(PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = true, hasMediaItem = true, isPlaying = true, listeningActive = false, hasVideoOrUnknown = true,
    ))
    assertFalse("off when subtitles disabled", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = false, hasMediaItem = true, isPlaying = true, listeningActive = false, hasVideoOrUnknown = true,
    ))
    assertFalse("off when paused", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = true, hasMediaItem = true, isPlaying = false, listeningActive = false, hasVideoOrUnknown = true,
    ))
    assertFalse("off during listening audio-only session", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = true, hasMediaItem = true, isPlaying = true, listeningActive = true, hasVideoOrUnknown = true,
    ))
    assertFalse("off when tracks are audio-only", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = true, hasMediaItem = true, isPlaying = true, listeningActive = false, hasVideoOrUnknown = false,
    ))
    assertFalse("off when no media item loaded", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = true, overlayActive = true, hasMediaItem = false, isPlaying = true, listeningActive = false, hasVideoOrUnknown = true,
    ))
    assertFalse("off when controller not ticking", PorticoPlaybackController.shouldRunSubtitleTick(
        ticking = false, overlayActive = true, hasMediaItem = true, isPlaying = true, listeningActive = false, hasVideoOrUnknown = true,
    ))
  }

  @Test
  fun imageCacheIsLoweredOnlyOnDevicesWithLittleMemory() {
    val gib = 1024L * 1024 * 1024
    assertTrue(PorticoDeviceMemory.isLow(2 * gib))
    assertFalse(PorticoDeviceMemory.isLow(3 * gib))
    assertFalse("an unknown size is not a small one", PorticoDeviceMemory.isLow(0))
    val usual = com.facebook.imagepipeline.cache.MemoryCacheParams(96 shl 20, 256, 90 shl 20, 128, 24 shl 20)
    val lowered = PorticoDeviceMemory.lowImageCache(usual)
    assertEquals(32 shl 20, lowered.maxCacheSize)
    assertEquals(16 shl 20, lowered.maxEvictionQueueSize)
    assertEquals(usual.maxCacheEntrySize, lowered.maxCacheEntrySize)
    val small = com.facebook.imagepipeline.cache.MemoryCacheParams(8 shl 20, 256, 4 shl 20, 128, 1 shl 20)
    assertEquals(8 shl 20, PorticoDeviceMemory.lowImageCache(small).maxCacheSize)
  }
}
