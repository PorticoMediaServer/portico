package tv.getportico.portico.media

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import java.util.Locale

/**
 * Patent-clean LGPL-2.1 FFmpeg audio decoder allowlist, explicit denylist, and native
 * availability check for Android Media3.
 *
 * STRICT PATENT & LICENSING POLICY:
 * - Only expired-patent (`ac3`) and open/PCM codecs (`alac`, `flac`, `opus`, `vorbis`, `mp2`,
 *   `mp3`, `aac` fallback, `pcm`) may be decoded in software by Portico's LGPL-2.1 FFmpeg build.
 * - Patented software Dolby/DTS decoders (`eac3` / E-AC-3, `truehd`, `mlp`, `dts` / `dca`) are
 *   EXPLICITLY DENIED here and in native C (`portico_ffmpeg_audio_jni.c`). Those stay strictly
 *   hardware/passthrough-only (`AudioTrack`/HDMI passthrough) or server-transcoded.
 */
object PorticoFfmpegAudioLibrary {
  /** Expired-patent & open/PCM MIME types allowed for LGPL-2.1 FFmpeg software decoding. */
  val ALLOWED_MIME_TYPES: Set<String> = setOf(
      MimeTypes.AUDIO_AC3,       // audio/ac3 (Dolby Digital — patents expired 2017)
      MimeTypes.AUDIO_ALAC,      // audio/alac
      MimeTypes.AUDIO_FLAC,      // audio/flac
      MimeTypes.AUDIO_OPUS,      // audio/opus
      MimeTypes.AUDIO_VORBIS,    // audio/vorbis
      MimeTypes.AUDIO_MPEG_L2,   // audio/mpeg-L2
      MimeTypes.AUDIO_MPEG,      // audio/mpeg (MP3)
      MimeTypes.AUDIO_AAC,       // audio/mp4a-latm (fallback only)
      "audio/x-pcm-s16le",
      "audio/x-pcm-s24le",
      "audio/x-pcm-bluray",
      "audio/x-pcm-dvd",
  )

  private val ALLOWED_MIME_TYPES_LOWER: Set<String> =
      ALLOWED_MIME_TYPES.map { it.lowercase(Locale.ROOT) }.toSet()

  /** Explicit denylist of patented software Dolby/DTS MIME types (never software-decoded). */
  val FORBIDDEN_MIME_TYPES: Set<String> = setOf(
      MimeTypes.AUDIO_E_AC3,     // audio/eac3
      MimeTypes.AUDIO_E_AC3_JOC, // audio/eac3-joc
      MimeTypes.AUDIO_TRUEHD,    // audio/true-hd
      "audio/truehd",
      "audio/mlp",
      MimeTypes.AUDIO_DTS,       // audio/vnd.dts
      MimeTypes.AUDIO_DTS_HD,    // audio/vnd.dts.hd
      MimeTypes.AUDIO_DTS_EXPRESS, // audio/vnd.dts.hd;profile=lbr
      MimeTypes.AUDIO_DTS_X,     // audio/vnd.dts.uhd;profile=p2
      "audio/vnd.dts.uhd",
  )

  private val FORBIDDEN_MIME_TYPES_LOWER: Set<String> =
      FORBIDDEN_MIME_TYPES.map { it.lowercase(Locale.ROOT) }.toSet()

  private val FORBIDDEN_SUBSTRINGS = listOf("eac3", "ec-3", "true-hd", "truehd", "mlp", "dts", "dca")

  /** Codec names allowed to be advertised in Portico capability facts when FFmpeg audio is loaded. */
  val CAPABILITY_CODEC_MAX_CHANNELS: Map<String, Int> = linkedMapOf(
      "ac3" to 6,
      "alac" to 8,
      "flac" to 8,
      "opus" to 8,
      "vorbis" to 8,
      "mp2" to 2,
      "mp3" to 2,
      "pcm" to 8,
  )

  /** Codec names strictly forbidden from LGPL-2.1 FFmpeg software decoding/advertisement. */
  val FORBIDDEN_CODEC_NAMES: Set<String> = setOf(
      "eac3", "ec-3", "ec3", "e-ac-3", "eac3_joc",
      "truehd", "true-hd", "mlp",
      "dts", "dca", "dts-hd", "dtshd", "dts_hd", "dtsx", "dts-x",
  )

  @Volatile private var availabilityOverride: Boolean? = null
  @Volatile private var nativeCodecSupportOverride: ((String) -> Boolean)? = null

  /** Test seam for deterministic JVM unit tests without prebuilt native `.so` binaries. */
  fun setAvailabilityOverrideForTest(available: Boolean?) {
    availabilityOverride = available
  }

  /** Optional test seam to override native `avcodec_find_decoder` queries in JVM tests. */
  fun setNativeCodecSupportOverrideForTest(check: ((String) -> Boolean)?) {
    nativeCodecSupportOverride = check
  }

  /** True when the native LGPL-2.1 FFmpeg audio JNI bridge is loaded and usable. */
  fun isAvailable(): Boolean = availabilityOverride ?: PorticoMediaNativeLoader.load()

  /**
   * True iff [mimeType] is NOT on the patented Dolby/DTS denylist AND IS on the patent-clean
   * expired/open/PCM allowlist.
   */
  fun isMimeTypeAllowed(mimeType: String?): Boolean {
    val normalized = mimeType?.trim()?.lowercase(Locale.ROOT) ?: return false
    if (normalized.isEmpty()) return false
    if (normalized in FORBIDDEN_MIME_TYPES_LOWER) return false
    if (FORBIDDEN_SUBSTRINGS.any { normalized.contains(it) }) return false
    return normalized in ALLOWED_MIME_TYPES_LOWER
  }

  /** True iff [codecName] is patent-clean and allowed for LGPL software audio decoding. */
  fun isCodecNameAllowed(codecName: String?): Boolean {
    val normalized = codecName?.trim()?.lowercase(Locale.ROOT) ?: return false
    if (normalized.isEmpty()) return false
    if (normalized in FORBIDDEN_CODEC_NAMES) return false
    if (FORBIDDEN_SUBSTRINGS.any { normalized.contains(it) }) return false
    return normalized in CAPABILITY_CODEC_MAX_CHANNELS || normalized == "aac"
  }

  /**
   * True iff this Media3 [format] can be decoded by Portico's LGPL-2.1 FFmpeg audio decoder.
   * Rejects encrypted streams and any patented Dolby/DTS format unconditionally.
   */
  fun supportsFormat(format: Format): Boolean {
    if (!isAvailable()) return false
    if (format.cryptoType != C.CRYPTO_TYPE_NONE) return false
    val mime = format.sampleMimeType ?: return false
    if (!isMimeTypeAllowed(mime)) return false
    val customCheck = nativeCodecSupportOverride
    if (customCheck != null) return customCheck(mime)
    if (availabilityOverride == true) return true
    return try {
      PorticoFfmpegAudioNative.nativeIsCodecSupported(mime)
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Patent-clean LGPL audio codecs and truthful per-codec channel ceilings bounded by
   * [maxOutputChannels] (never includes `eac3`, `truehd`, `mlp`, or `dts`).
   */
  fun capabilityAudioCodecs(maxOutputChannels: Int): Map<String, Int> {
    val outputCap = maxOutputChannels.coerceIn(1, 16)
    val out = LinkedHashMap<String, Int>(CAPABILITY_CODEC_MAX_CHANNELS.size)
    for ((codec, codecMax) in CAPABILITY_CODEC_MAX_CHANNELS) {
      if (isCodecNameAllowed(codec)) {
        out[codec] = minOf(codecMax, outputCap).coerceAtLeast(1)
      }
    }
    return out
  }
}
