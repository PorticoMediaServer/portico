package tv.getportico.portico.native

import android.app.ActivityManager
import android.content.Context
import com.facebook.imagepipeline.cache.MemoryCacheParams

/**
 * Limits that follow the device's memory, set once when each cache is made. Android 14 and later
 * no longer tell an app on screen that memory is running short, so nothing can be left to be given
 * back then: a television with 2 GB has to start with less.
 */
internal object PorticoDeviceMemory {
  /** Devices sold with 2 GB, and those that report a little more. */
  internal const val LOW_TOTAL_BYTES = 2_684_354_560L
  /** Decoded pictures in all, and those of them no view shows now. */
  internal const val LOW_IMAGE_BYTES = 32 * 1024 * 1024
  internal const val LOW_UNUSED_IMAGE_BYTES = 16 * 1024 * 1024

  fun isLow(context: Context): Boolean {
    val info = ActivityManager.MemoryInfo()
    (context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager)?.getMemoryInfo(info)
    return isLow(info.totalMem)
  }

  internal fun isLow(totalBytes: Long): Boolean = totalBytes in 1..LOW_TOTAL_BYTES

  /** The image cache's own limits, lowered. It never becomes larger than it would have been. */
  internal fun lowImageCache(usual: MemoryCacheParams): MemoryCacheParams = MemoryCacheParams(
      minOf(usual.maxCacheSize, LOW_IMAGE_BYTES),
      usual.maxCacheEntries,
      minOf(usual.maxEvictionQueueSize, LOW_UNUSED_IMAGE_BYTES),
      usual.maxEvictionQueueEntries,
      usual.maxCacheEntrySize,
      usual.paramsCheckIntervalMs,
  )
}
