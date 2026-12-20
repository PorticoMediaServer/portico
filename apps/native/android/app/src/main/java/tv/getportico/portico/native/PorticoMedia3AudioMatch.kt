package tv.getportico.portico.native

import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import java.util.Locale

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
    // unspecified). Accept unless codec positively conflicts, or language positively conflicts
    // with another candidate uniquely matching (reordered PMT). Channels never veto Step 1.
    val ordinal = request.audioOrdinal
    val countMatches = request.audioCount == null || request.audioCount == candidates.size
    if (ordinal != null && ordinal in candidates.indices && countMatches) {
      val target = candidates[ordinal]
      if (isConsistentForOrdinal(target, reqLang, reqCodec)) {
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
        matchesRelaxed(cand, reqLang, reqCodec)
      }
      if (relaxedMatches.size == 1) {
        return Result.Matched(relaxedMatches[0].payload, "metadata_unique")
      }
      if (exactMatches.size > 1 || relaxedMatches.size > 1) {
        return Result.Unmapped("ambiguous_metadata")
      }
    }

    // Step 3: Single audio track fallback when the container has exactly one audio track and
    // the request targets the first/only track without a positive codec conflict.
    if (candidates.size == 1 &&
        (ordinal == null || ordinal == 0) &&
        (request.audioCount == null || request.audioCount == 1 || ordinal == 0) &&
        !codecConflicts(candidates[0], reqCodec)) {
      return Result.Matched(candidates[0].payload, "single_track")
    }

    val reason = when {
      ordinal == null && !hasMetadata && candidates.size > 1 -> "missing_metadata"
      ordinal != null && ordinal !in candidates.indices -> "ordinal_out_of_range"
      else -> "no_matching_track"
    }
    return Result.Unmapped(reason)
  }

  // Complete ISO-639-2/T + ISO-639-2/B -> ISO-639-1 map built once from JVM/Android Locale tables,
  // avoiding Android-stub crashes in JVM unit tests while covering every ISO-639 language.
  private val iso3ToIso1: Map<String, String> by lazy {
    val map = HashMap<String, String>(256)
    for (iso1 in Locale.getISOLanguages()) {
      val canonical = when (iso1) {
        "in" -> "id"
        "iw" -> "he"
        "ji" -> "yi"
        else -> iso1
      }
      runCatching { Locale(iso1).isO3Language.lowercase(Locale.ROOT) }
          .getOrNull()
          ?.takeIf { it.isNotEmpty() }
          ?.let { map[it] = canonical }
    }
    // ISO-639-2/B bibliographic codes that differ from ISO-639-2/T
    map["alb"] = "sq"; map["arm"] = "hy"; map["baq"] = "eu"; map["bur"] = "my"
    map["chi"] = "zh"; map["cze"] = "cs"; map["dut"] = "nl"; map["fre"] = "fr"
    map["geo"] = "ka"; map["ger"] = "de"; map["gre"] = "el"; map["ice"] = "is"
    map["mac"] = "mk"; map["mao"] = "mi"; map["may"] = "ms"; map["per"] = "fa"
    map["rum"] = "ro"; map["slo"] = "sk"; map["tib"] = "bo"; map["wel"] = "cy"
    // Legacy / deprecated 2- and 3-letter aliases
    map["in"] = "id"; map["ind"] = "id"; map["iw"] = "he"; map["heb"] = "he"
    map["ji"] = "yi"; map["yid"] = "yi"; map["nob"] = "nb"; map["nno"] = "nn"
    map["slk"] = "sk"
    map
  }

  internal fun normalizeLanguage(raw: String?): String? {
    val trimmed = raw?.trim()?.lowercase(Locale.ROOT) ?: return null
    if (trimmed.isEmpty()) return null
    val parts = trimmed.split('-', '_')
    val primary = when {
      parts.size >= 2 && parts[0] == "ms" && (parts[1] == "ind" || parts[1] == "id" || parts[1] == "in") -> "id"
      parts.size >= 2 && parts[0] == "no" && (parts[1] == "nob" || parts[1] == "nb") -> "nb"
      parts.size >= 2 && parts[0] == "no" && (parts[1] == "nno" || parts[1] == "nn") -> "nn"
      else -> parts[0]
    }
    val mapped = iso3ToIso1[primary] ?: when (primary) {
      "in" -> "id"
      "iw" -> "he"
      "ji" -> "yi"
      else -> PorticoPlaybackSupport.baseLanguage(primary).ifEmpty { primary }
    }
    return if (mapped.isEmpty() || mapped == "und" || mapped == "unk" || mapped == "zxx") null else mapped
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

  private fun codecConflicts(candidate: Candidate<*>, reqCodec: String?): Boolean {
    val candCodec = candidateCodec(candidate)
    return reqCodec != null && candCodec != null && reqCodec != candCodec
  }

  private fun isConsistentForOrdinal(candidate: Candidate<*>, reqLang: String?, reqCodec: String?): Boolean {
    if (codecConflicts(candidate, reqCodec)) return false
    val candLang = normalizeLanguage(candidate.language)
    if (reqLang != null && candLang != null && reqLang != candLang) return false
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
   * Tolerates missing or differing candidate channel counts (common in MPEG-TS / DTS-HD / HE-AACv2)
   * while still requiring requested language to match positively and forbidding any codec conflict.
   */
  private fun matchesRelaxed(candidate: Candidate<*>, reqLang: String?, reqCodec: String?): Boolean {
    if (!isConsistentForOrdinal(candidate, reqLang, reqCodec)) return false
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
