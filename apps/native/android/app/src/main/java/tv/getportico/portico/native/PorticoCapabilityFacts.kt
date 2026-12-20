package tv.getportico.portico.native

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import java.util.Locale
import tv.getportico.portico.media.PorticoFfmpegAudioLibrary

/**
 * Hardware video decoders known to emit severely corrupted frames on specific vendor HALs.
 *
 * Amlogic's Codec2/OMX MPEG-2 hardware decoders (`c2.amlogic.mpeg2.*`, `omx.amlogic.mpeg2.*`)
 * output garbled green/magenta tiled horizontal scanlines on Android TV devices (e.g. Amlogic
 * S805X2 / onn Google TV) through SurfaceView + `hwc_di`. Excluding them consistently across
 * ExoPlayer codec selection, device capability probing, and mpv `hwdec-codecs` lets ExoPlayer
 * fall back to the AOSP software MPEG-2 decoder (`c2.android.mpeg2.decoder`) when present, lets
 * mpv decode MPEG-2 in FFmpeg software, and keeps server capability reporting truthful so devices
 * without a working MPEG-2 decoder transcode cleanly instead of showing corrupted frames.
 */
internal object PorticoVideoCodecs {
  fun isBrokenHardwareDecoder(codecName: String?, mimeType: String?): Boolean {
    val name = codecName?.lowercase(Locale.ROOT) ?: return false
    val mime = mimeType?.lowercase(Locale.ROOT)
    if (mime != null && mime != "video/mpeg2") return false
    return name.startsWith("c2.amlogic.mpeg2") || name.startsWith("omx.amlogic.mpeg2")
  }

  /**
   * Hardware decoders that stall or enter a `MediaCodec::reclaim` surface loop when driven by
   * mpv's synchronous NDK AMediaCodec path, even though Media3/ExoPlayer's async adapter decodes
   * them cleanly.
   *
   * On Amlogic S805X2 / onn Google TV sticks (Android 14), mpv's `c2.amlogic.hevc.decoder` and
   * `c2.amlogic.avc.decoder` surface integration repeatedly tears down and reclaims the decoder
   * (e.g. 10-bit HDR10 MKVs and H.264 + PGS subtitle remuxes). Excluding Amlogic HEVC and AVC from
   * mpv's hardware decoder inventory keeps ExoPlayer's working hardware paths intact while letting
   * mpv decode cleanly in FFmpeg software instead of failing at 0:00 in a MediaCodec reclaim loop.
   */
  fun isBrokenMpvHardwareDecoder(codecName: String?, mimeType: String?): Boolean {
    if (isBrokenHardwareDecoder(codecName, mimeType)) return true
    val name = codecName?.lowercase(Locale.ROOT) ?: return false
    val mime = mimeType?.lowercase(Locale.ROOT)
    val amlogicHevc = (mime == null || mime == "video/hevc") &&
        (name.startsWith("c2.amlogic.hevc") || name.startsWith("omx.amlogic.hevc"))
    val amlogicAvc = (mime == null || mime == "video/avc") &&
        (name.startsWith("c2.amlogic.avc") || name.startsWith("omx.amlogic.avc"))
    return amlogicHevc || amlogicAvc
  }
}

/** Verified ceiling resolved from MediaCodec VideoCapabilities without inventing 4K60 on probe failure. */
internal data class PorticoVideoCeiling(val maxWidth: Int, val maxHeight: Int, val maxFrameRate: Int)

internal object PorticoVideoCapabilitiesProbe {
  private val STANDARD_SIZES = listOf(
      3840 to 2160,
      2560 to 1440,
      1920 to 1080,
      1280 to 720,
  )
  private const val FALLBACK_WIDTH = 1920
  private const val FALLBACK_HEIGHT = 1080
  private const val FALLBACK_FPS = 30

  fun resolve(
    supportedWidthsUpper: Int,
    supportedHeightsUpper: Int,
    supportedFrameRatesUpper: Int,
    heightForWidth: (Int) -> Int?,
    isSizeSupported: (Int, Int) -> Boolean,
    frameRateForSize: (Int, Int) -> Int?,
  ): PorticoVideoCeiling {
    var width = 0
    var height = 0
    if (supportedWidthsUpper > 0) {
      val pairedHeight = try { heightForWidth(supportedWidthsUpper) } catch (_: Exception) { null }
      if (pairedHeight != null && pairedHeight > 0 && safeSizeSupported(isSizeSupported, supportedWidthsUpper, pairedHeight)) {
        width = supportedWidthsUpper
        height = pairedHeight
      }
    }
    if (width <= 0 || height <= 0) {
      for ((w, h) in STANDARD_SIZES) {
        if (supportedWidthsUpper in 1 until w || supportedHeightsUpper in 1 until h) continue
        if (safeSizeSupported(isSizeSupported, w, h)) {
          width = w
          height = h
          break
        }
      }
    }
    if (width <= 0 || height <= 0) {
      // Conservative 1080p fallback only when VideoCapabilities probing fails; never invent 4K60.
      width = if (supportedWidthsUpper in 1..FALLBACK_WIDTH) supportedWidthsUpper else FALLBACK_WIDTH
      height = if (supportedHeightsUpper in 1..FALLBACK_HEIGHT) supportedHeightsUpper else FALLBACK_HEIGHT
      val fps = if (supportedFrameRatesUpper in 1..FALLBACK_FPS) supportedFrameRatesUpper else FALLBACK_FPS
      return PorticoVideoCeiling(width, height, fps)
    }
    val probedFps = try { frameRateForSize(width, height) } catch (_: Exception) { null }
    val maxFrameRate = if (probedFps != null && probedFps in 1..960) {
      probedFps
    } else if (supportedFrameRatesUpper in 1..FALLBACK_FPS) {
      supportedFrameRatesUpper
    } else {
      FALLBACK_FPS
    }
    return PorticoVideoCeiling(width, height, maxFrameRate)
  }

  private fun safeSizeSupported(check: (Int, Int) -> Boolean, width: Int, height: Int): Boolean =
      try { check(width, height) } catch (_: Exception) { false }
}

/** HDR10+ requires positive evidence from BOTH the display and at least one probed video decoder. */
internal object PorticoCapabilityHdr {
  fun allowHdr10Plus(displayHdr: Collection<String>, decoders: Collection<PorticoVideoDecoder>): Boolean =
      "hdr10plus" in displayHdr && decoders.any { "hdr10plus" in it.hdr }

  fun filterDisplayHdr(displayHdr: List<String>, allowHdr10Plus: Boolean): List<String> =
      if (allowHdr10Plus) displayHdr.distinct() else displayHdr.filter { it != "hdr10plus" }.distinct()
}

/** Keep every published video limit and profile on the decoder that reported it. */
internal class PorticoVideoDecoder(val codec: String) {
  var hardware = false
  var maxWidth = 0
  var maxHeight = 0
  var maxFrameRate = 0
  var maxBitrate = 0
  var maxLevel = 0
  var tenBit = false
  var points: List<VideoPoint> = emptyList()
  val profiles = LinkedHashSet<String>()
  val hdr = LinkedHashSet<String>()
  val dolbyVision = LinkedHashSet<Int>()

  /** Dolby Vision profiles retain their base codec; profile 10 is AV1, never HEVC. */
  fun addDolbyVisionProfiles(reported: Set<Int>) {
    dolbyVision.addAll(reported.filter { profile ->
      when (codec) {
        "hevc" -> profile in setOf(4, 5, 7, 8)
        "h264" -> profile == 9
        "av1" -> profile == 10
        else -> false
      }
    })
  }

  /** Prefer the chip, then its largest operating point; never union another decoder's facts. */
  fun preferredOver(previous: PorticoVideoDecoder?): Boolean {
    if (maxWidth <= 0 || maxHeight <= 0) return false
    if (previous == null) return true
    if (hardware != previous.hardware) return hardware
    val pixels = maxWidth.toLong() * maxHeight
    val previousPixels = previous.maxWidth.toLong() * previous.maxHeight
    if (pixels != previousPixels) return pixels > previousPixels
    if (maxFrameRate != previous.maxFrameRate) return maxFrameRate > previous.maxFrameRate
    return maxBitrate > previous.maxBitrate
  }

  /** Decoding stays true on an SDR output; presentation is checked against displayHdr separately.
   * HDR10+ is advertised only when both the display and codec explicitly report HDR10+. */
  fun decodedRanges(allowHdr10Plus: Boolean = true): List<String> {
    val base = if (allowHdr10Plus) hdr else hdr.filter { it != "hdr10plus" }
    return (base + if (dolbyVision.isEmpty()) emptySet() else setOf("dolby_vision")).distinct()
  }
}

internal data class PorticoOutputDevice(val type: Int, val channels: List<Int>, val encodings: List<Int>)
internal data class PorticoHdmiPlug(val channels: Int, val encodings: List<Int>)
internal data class PorticoEffectiveOutput(val route: String, val channels: Int, val encodings: List<Int>) {
  val digital: Boolean get() = route == "hdmi" || route == "optical"
}
internal data class PorticoBitstream(val codec: String, val channels: Int, val variants: List<String> = emptyList(), val objectAudio: List<String> = emptyList())

/** One effective route feeds both the output facts and the encoded formats it can carry. */
internal object PorticoCapabilityAudio {
  private val routes = listOf(
      setOf(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER, AudioDeviceInfo.TYPE_HEARING_AID) to "bluetooth",
      setOf(AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET) to "headphones",
      setOf(AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY) to "usb",
      setOf(AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC) to "hdmi",
      setOf(AudioDeviceInfo.TYPE_LINE_DIGITAL) to "optical",
      setOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) to "speaker")

  fun output(devices: List<PorticoOutputDevice>, television: Boolean, hdmi: PorticoHdmiPlug?): PorticoEffectiveOutput {
    val active = routes.firstNotNullOfOrNull { (types, route) -> devices.firstOrNull { it.type in types }?.let { it to route } }
    val route = active?.second ?: if (devices.isEmpty()) "" else "other"
    // Some Fire TV devices enumerate the speaker even while the HDMI plug names the receiver.
    if (television && hdmi != null && route !in setOf("hdmi", "optical", "bluetooth", "headphones", "usb"))
      return PorticoEffectiveOutput("hdmi", (if (hdmi.channels > 0) hdmi.channels else 8).coerceIn(2, 16), hdmi.encodings)
    val device = active?.first ?: devices.firstOrNull()
    val channels = device?.channels?.maxOrNull()?.takeIf { it > 0 } ?: if (route == "hdmi" || route == "optical") 8 else 2
    return PorticoEffectiveOutput(route, channels.coerceIn(2, 16), device?.encodings ?: emptyList())
  }

  // TrueHD over HDMI carries Atmos MAT/MLP bitstreams transparently (Android has no separate
  // TrueHD Atmos encoding constant). DTS-HD MA carries DTS:X object audio over HDMI passthrough.
  val bitstreams = mapOf(
      AudioFormat.ENCODING_AC3 to PorticoBitstream("ac3", 6),
      AudioFormat.ENCODING_E_AC3 to PorticoBitstream("eac3", 8),
      AudioFormat.ENCODING_E_AC3_JOC to PorticoBitstream("eac3", 8, objectAudio = listOf("atmos")),
      AudioFormat.ENCODING_DOLBY_TRUEHD to PorticoBitstream("truehd", 8, variants = listOf("truehd", "truehd_atmos"), objectAudio = listOf("atmos")),
      AudioFormat.ENCODING_DTS to PorticoBitstream("dts", 6, variants = listOf("dts_core")),
      AudioFormat.ENCODING_DTS_HD to PorticoBitstream("dts", 8, variants = listOf("dts_core", "dts_hd_hra", "dts_hd_ma")),
      // API 34 ENCODING_DTS_HD_MA carries core, MA, and DTS:X object audio over HDMI.
      AudioFormat.ENCODING_DTS_HD_MA to PorticoBitstream("dts", 8, variants = listOf("dts_core", "dts_hd_ma", "dtsx"), objectAudio = listOf("dtsx")),
      AudioFormat.ENCODING_DTS_UHD_P1 to PorticoBitstream("dts", 8, variants = listOf("dtsx"), objectAudio = listOf("dtsx")),
      AudioFormat.ENCODING_DTS_UHD_P2 to PorticoBitstream("dts", 8, variants = listOf("dtsx"), objectAudio = listOf("dtsx")))

  fun passthrough(encodings: List<Int>, channels: Int): List<PorticoBitstream> {
    val found = LinkedHashMap<String, PorticoBitstream>()
    for (encoding in encodings) {
      val entry = bitstreams[encoding] ?: continue
      val previous = found[entry.codec]
      found[entry.codec] = PorticoBitstream(entry.codec,
          maxOf(previous?.channels ?: 0, if (channels > 0) minOf(channels, entry.channels) else entry.channels),
          ((previous?.variants ?: emptyList()) + entry.variants).distinct(),
          ((previous?.objectAudio ?: emptyList()) + entry.objectAudio).distinct())
    }
    return found.values.toList()
  }

  /**
   * Merges MediaCodec-probed audio decoders with Portico's patent-clean LGPL-2.1 FFmpeg audio
   * decoders when [ffmpegAvailable] is `true`, clamping FFmpeg channel ceilings to the device's
   * effective [maxOutputChannels]. Never adds patented software Dolby/DTS codecs (`eac3`,
   * `truehd`, `mlp`, `dts`).
   */
  fun mergeAudioDecoders(
    mediaCodecDecoders: Map<String, Int>,
    ffmpegAvailable: Boolean,
    maxOutputChannels: Int,
  ): Map<String, Int> {
    val merged = LinkedHashMap<String, Int>(mediaCodecDecoders.size + 8)
    for ((codec, channels) in mediaCodecDecoders) {
      merged[codec] = channels.coerceIn(1, 16)
    }
    if (!ffmpegAvailable) return merged
    for ((codec, channels) in PorticoFfmpegAudioLibrary.capabilityAudioCodecs(maxOutputChannels)) {
      if (PorticoFfmpegAudioLibrary.isCodecNameAllowed(codec)) {
        merged[codec] = maxOf(merged[codec] ?: 0, channels.coerceIn(1, 16))
      }
    }
    return merged
  }
}
