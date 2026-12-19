package tv.getportico.portico.native

import androidx.media3.common.Format
import androidx.media3.common.MimeTypes

/**
 * Deterministic audio-track matching for AndroidX Media3 (ExoPlayer) direct play.
 *
 * Media3 sets `Format.id` per container (`"<program>/<pid>"` for MPEG-TS, Matroska
 * `TrackNumber` for MKV, `tkhd.id` for MP4), whereas server-next `audioTrackId` carries
 * the FFmpeg absolute stream index across all stream types. Comparing `Format.id` to
 * `streamIndex` or indexing Media3's audio list by `streamIndex` breaks single-audio TS
 * playback and picks the wrong track on multi-audio TS/MKV/MP4 files.
 *
 * This matcher never compares `Format.id` against `streamIndex`. It resolves tracks by:
 * 1. Audio-ordinal position (when audio track counts match or count is absent) verified
 *    against normalized `(language, codec, channels)`.
 * 2. Unique metadata match by `(language, codec, channels)` when track counts differ or
 *    container order diverges from server probe order.
 * 3. Single-audio-track acceptance when only one audio track exists and the request names
 *    ordinal 0 (or omits ordinal/count) without conflicting metadata.
 *
 * When no unique match exists, it returns [Result.Unmapped] so the caller can trigger a
 * non-fatal server re-plan instead of silently playing the wrong language or failing fatally.
 */
internal object PorticoMedia3AudioMatch {
  data class Request(
    val streamIndex: Int,
    val audioOrdinal: Int? = null,
    val audioCount: Int? = null,
    val language: String? = null,
    val codec: String? = null,
    val channels: Int? = null,
  )

  data class Candidate<T>(
    val payload: T,
    val id: String? = null,
    val language: String? = null,
    val sampleMimeType: String? = null,
    val codecs: String? = null,
    val channelCount: Int = Format.NO_VALUE,
  ) {
    companion object {
      fun <T> fromFormat(payload: T, format: Format): Candidate<T> = Candidate(
          payload = payload,
          id = format.id,
          language = format.language,
          sampleMimeType = format.sampleMimeType,
          codecs = format.codecs,
          channelCount = format.channelCount,
      )
    }
  }

  sealed class Result<out T> {
    data class Matched<T>(val payload: T, val strategy: String) : Result<T>()
    data class Unmapped(val reason: String) : Result<Nothing>()
  }

  /** Parse a validated JS `audioTrack` command map into a [Request]. */
  fun parseRequest(map: Map<*, *>): Request? {
    val streamIndex = wholeInt(map["streamIndex"], 0, 65535) ?: return null
    val audioOrdinal = wholeInt(map["audioOrdinal"], 0, 65535)
    val audioCount = wholeInt(map["audioCount"], 1, 65535)
    val language = (map["language"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
    val codec = (map["codec"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
    val channels = wholeInt(map["channels"], 1, 64)
    return Request(
        streamIndex = streamIndex,
        audioOrdinal = audioOrdinal,
        audioCount = audioCount,
        language = language,
        codec = codec,
        channels = channels,
    )
  }

  fun <T> match(candidates: List<Candidate<T>>, request: Request): Result<T> {
    if (candidates.isEmpty()) return Result.Unmapped("no_audio_tracks")

    val reqLang = normalizeLanguage(request.language)
    val reqCodec = normalizeCodec(request.codec)
    val reqChannels = request.channels?.takeIf { it > 0 }

    // Step 1: Audio-ordinal match when the extractor exposed the expected count (or count is
    // unspecified), verified against any known language/codec/channel metadata.
    val ordinal = request.audioOrdinal
    val countMatches = request.audioCount == null || request.audioCount == candidates.size
    if (ordinal != null && ordinal in candidates.indices && countMatches) {
      val target = candidates[ordinal]
      if (isConsistent(target, reqLang, reqCodec, reqChannels)) {
        val verified = hasPositiveAgreement(target, reqLang, reqCodec, reqChannels)
        return Result.Matched(target.payload, if (verified) "ordinal_verified" else "ordinal_count")
      }
    }

    // Step 2: Unique property match when counts differ (e.g. Media3 skipped an unsupported codec
    // or container order differs from ffprobe order).
    val hasMetadata = reqLang != null || reqCodec != null || reqChannels != null
    if (hasMetadata) {
      val exactMatches = candidates.filter { cand ->
        matchesStrictly(cand, reqLang, reqCodec, reqChannels)
      }
      if (exactMatches.size == 1) {
        return Result.Matched(exactMatches[0].payload, "metadata_exact")
      }

      val relaxedMatches = candidates.filter { cand ->
        matchesRelaxed(cand, reqLang, reqCodec, reqChannels)
      }
      if (relaxedMatches.size == 1) {
        return Result.Matched(relaxedMatches[0].payload, "metadata_unique")
      }
      if (exactMatches.size > 1 || relaxedMatches.size > 1) {
        return Result.Unmapped("ambiguous_metadata")
      }
    }

    // Step 3: Single audio track fallback when the container has exactly one audio track and
    // the request targets the first/only track without metadata conflicts.
    if (candidates.size == 1 &&
        (ordinal == null || ordinal == 0) &&
        (request.audioCount == null || request.audioCount == 1 || ordinal == 0) &&
        isConsistent(candidates[0], reqLang, reqCodec, reqChannels)) {
      return Result.Matched(candidates[0].payload, "single_track")
    }

    val reason = when {
      ordinal == null && !hasMetadata && candidates.size > 1 -> "missing_metadata"
      ordinal != null && ordinal !in candidates.indices -> "ordinal_out_of_range"
      else -> "no_matching_track"
    }
    return Result.Unmapped(reason)
  }

  internal fun normalizeLanguage(raw: String?): String? {
    val trimmed = raw?.trim()?.lowercase() ?: return null
    if (trimmed.isEmpty()) return null
    val base = PorticoMpvSupport.baseLanguage(trimmed)
    return if (base.isEmpty() || base == "und" || base == "unk" || base == "zxx") null else base
  }

  internal fun normalizeCodec(raw: String?): String? {
    val token = raw?.trim()?.lowercase() ?: return null
    if (token.isEmpty()) return null
    if (token.startsWith("pcm_") || token.startsWith("pcm-")) return "pcm"
    return when (token) {
      MimeTypes.AUDIO_AAC, "aac", "mp4a", "aac_latm", "he-aac", "heaac" -> "aac"
      MimeTypes.AUDIO_AC3, "ac3", "ac-3", "a52" -> "ac3"
      MimeTypes.AUDIO_E_AC3, MimeTypes.AUDIO_E_AC3_JOC, "eac3", "e-ac-3", "ec-3", "ec3", "eac-3", "eac3_joc", "ddp" -> "eac3"
      MimeTypes.AUDIO_TRUEHD, "truehd", "true-hd", "mlp" -> "truehd"
      MimeTypes.AUDIO_DTS, MimeTypes.AUDIO_DTS_HD, MimeTypes.AUDIO_DTS_EXPRESS, MimeTypes.AUDIO_DTS_X,
      "dts", "dca", "dtshd", "dts-hd", "dts_hd", "dts_hd_ma", "dts_hd_hra", "dts_core", "dtsx", "dts-x", "dts_x", "dts_express" -> "dts"
      MimeTypes.AUDIO_AC4, "ac4", "ac-4" -> "ac4"
      MimeTypes.AUDIO_OPUS, "opus" -> "opus"
      MimeTypes.AUDIO_VORBIS, "vorbis" -> "vorbis"
      MimeTypes.AUDIO_FLAC, "flac" -> "flac"
      MimeTypes.AUDIO_ALAC, "alac" -> "alac"
      MimeTypes.AUDIO_MPEG, "mp3", "mp3float" -> "mp3"
      MimeTypes.AUDIO_MPEG_L2.lowercase(), "mp2", "mp2float" -> "mp2"
      MimeTypes.AUDIO_MPEG_L1.lowercase(), "mp1" -> "mp1"
      MimeTypes.AUDIO_RAW, MimeTypes.AUDIO_ALAW, MimeTypes.AUDIO_MLAW, MimeTypes.AUDIO_WAV,
      "pcm", "lpcm", "raw", "wav", "alaw", "mulaw", "ulaw" -> "pcm"
      MimeTypes.AUDIO_AMR, MimeTypes.AUDIO_AMR_NB, "amr", "amr_nb" -> "amr"
      MimeTypes.AUDIO_AMR_WB, "amr_wb" -> "amr_wb"
      else -> null
    }
  }

  private fun candidateCodec(candidate: Candidate<*>): String? =
      normalizeCodec(candidate.sampleMimeType) ?: normalizeCodec(candidate.codecs?.substringBefore('.'))

  private fun candidateChannels(candidate: Candidate<*>): Int? =
      candidate.channelCount.takeIf { it > 0 }

  private fun channelsCompatible(candidate: Candidate<*>, candChannels: Int?, reqChannels: Int?): Boolean {
    if (candChannels == null || reqChannels == null) return true
    if (candChannels == reqChannels) return true
    // E-AC-3 JOC (Atmos) may expose bed channels (6) in ffprobe and object channels (e.g. 16) in Media3.
    if (candidate.sampleMimeType == MimeTypes.AUDIO_E_AC3_JOC && reqChannels >= 6 && candChannels > reqChannels) return true
    return false
  }

  private fun isConsistent(candidate: Candidate<*>, reqLang: String?, reqCodec: String?, reqChannels: Int?): Boolean {
    val candLang = normalizeLanguage(candidate.language)
    if (reqLang != null && candLang != null && reqLang != candLang) return false
    val candCodec = candidateCodec(candidate)
    if (reqCodec != null && candCodec != null && reqCodec != candCodec) return false
    val candChannels = candidateChannels(candidate)
    if (!channelsCompatible(candidate, candChannels, reqChannels)) return false
    return true
  }

  private fun hasPositiveAgreement(candidate: Candidate<*>, reqLang: String?, reqCodec: String?, reqChannels: Int?): Boolean {
    val candLang = normalizeLanguage(candidate.language)
    val candCodec = candidateCodec(candidate)
    val candChannels = candidateChannels(candidate)
    return (reqLang != null && candLang == reqLang) ||
        (reqCodec != null && candCodec == reqCodec) ||
        (reqChannels != null && candChannels != null && channelsCompatible(candidate, candChannels, reqChannels))
  }

  /** Every provided property on the request must be present and match on the candidate. */
  private fun matchesStrictly(candidate: Candidate<*>, reqLang: String?, reqCodec: String?, reqChannels: Int?): Boolean {
    val candLang = normalizeLanguage(candidate.language)
    val candCodec = candidateCodec(candidate)
    val candChannels = candidateChannels(candidate)
    if (reqLang != null && candLang != reqLang) return false
    if (reqCodec != null && candCodec != reqCodec) return false
    if (reqChannels != null && (candChannels == null || !channelsCompatible(candidate, candChannels, reqChannels))) return false
    return true
  }

  /**
   * Tolerates missing candidate channel count (common in MPEG-TS before frame decode) while still
   * requiring requested language to match positively and forbidding any codec/channel conflict.
   */
  private fun matchesRelaxed(candidate: Candidate<*>, reqLang: String?, reqCodec: String?, reqChannels: Int?): Boolean {
    if (!isConsistent(candidate, reqLang, reqCodec, reqChannels)) return false
    val candLang = normalizeLanguage(candidate.language)
    val candCodec = candidateCodec(candidate)
    if (reqLang != null && candLang != reqLang) return false
    if (reqCodec != null && candCodec != null && candCodec != reqCodec) return false
    // Require at least one concrete positive match (language or codec) so an all-null track never matches.
    return (reqLang != null && candLang == reqLang) || (reqCodec != null && candCodec == reqCodec)
  }

  private fun wholeInt(value: Any?, min: Int, max: Int): Int? {
    val n = (value as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: return null
    if (n < min || n > max || Math.floor(n) != n) return null
    return n.toInt()
  }
}
