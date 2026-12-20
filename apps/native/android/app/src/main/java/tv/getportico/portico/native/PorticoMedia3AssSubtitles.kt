package tv.getportico.portico.native

import androidx.media3.common.C
import androidx.media3.common.Format
import java.util.Locale
import tv.getportico.portico.media.PorticoLibassController

/**
 * Native Media3 ASS/SSA subtitle command parsing and embedded track matching for
 * [PorticoLibassController].
 *
 * Mirrors [PorticoMedia3BitmapSubtitles] invariants:
 * - Handles both `render.kind == "ass"`/`"ssa"` (embedded MKV tracks AND sidecar URLs) and direct
 *   `.ass`/`.ssa` `documentUrl` commands.
 * - Matches embedded MKV ASS/SSA tracks by ordinal, kindOrdinal, and normalized language/title/forced
 *   metadata without ever assuming `Format.id == streamIndex`.
 * - Recognizes both raw `MimeTypes.TEXT_SSA` and Media3 1.10+ transcoded `application/x-media3-cues`
 *   with `Format.codecs == "text/x-ssa"`.
 */
internal object PorticoMedia3AssSubtitles {
  val ASS_RENDERING_KINDS: Set<String> = setOf("ass", "ssa")

  data class FontRef(val name: String, val url: String)

  data class Request(
    val embeddedPresent: Boolean,
    val sidecarUrl: String? = null,
    val fonts: List<FontRef> = emptyList(),
    val offsetMs: Long = 0L,
    val keepStyling: Boolean = true,
    val streamIndex: Int? = null,
    val ordinal: Int? = null,
    val subtitleCount: Int? = null,
    val kindOrdinal: Int? = null,
    val kindCount: Int? = null,
    val language: String? = null,
    val title: String? = null,
    val forced: Boolean? = null,
    val key: String = "",
  )

  data class Candidate<T>(
    val payload: T,
    val id: String? = null,
    val isAss: Boolean = false,
    val language: String? = null,
    val label: String? = null,
    val forced: Boolean = false,
  ) {
    companion object {
      fun <T> fromFormat(payload: T, format: Format): Candidate<T> = Candidate(
          payload = payload,
          id = format.id,
          isAss = PorticoLibassController.isAssOrSsaFormat(format.sampleMimeType, format.codecs),
          language = format.language,
          label = format.label,
          forced = (format.selectionFlags and C.SELECTION_FLAG_FORCED) != 0,
      )
    }
  }

  sealed class Result<out T> {
    data class Matched<T>(val payload: T, val strategy: String) : Result<T>()
    data class Unmapped(val reason: String) : Result<Nothing>()
  }

  /** Parse a validated JS `subtitles` command map into an ASS/SSA [Request], or null if not ASS/SSA. */
  fun parseRequest(command: Map<*, *>?): Request? {
    if (command == null || command["mode"] != "track") return null
    val render = command["render"] as? Map<*, *>
    val renderKind = (render?.get("kind") as? String)?.trim()?.lowercase(Locale.ROOT)
    val docUrl = (command["documentUrl"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
    val docIsAss = docUrl != null && isAssUrl(docUrl)
    if (renderKind !in ASS_RENDERING_KINDS && !docIsAss) return null

    val embedded = render?.get("embedded") as? Map<*, *>
    val sidecarUrl = ((render?.get("url") as? String)?.trim()?.takeIf { it.isNotEmpty() })
        ?: if (docIsAss) docUrl else null
    if (embedded == null && sidecarUrl == null) return null

    val style = command["style"] as? Map<*, *>
    val keepStyling = style?.get("keepStyling") != false

    val offsetMs = parseOffsetMs(command, render) ?: 0L
    val fonts = ((render?.get("fonts") as? List<*>) ?: emptyList<Any?>()).mapNotNull { entry ->
      val m = entry as? Map<*, *> ?: return@mapNotNull null
      val u = (m["url"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
      val n = ((m["name"] as? String)?.trim()?.takeIf { it.isNotEmpty() }) ?: "font"
      FontRef(n, u)
    }

    val streamIndex = wholeInt(embedded?.get("streamIndex"), 0, 65535)
    val ordinal = wholeInt(embedded?.get("ordinal"), 0, 65535)
    val subtitleCount = wholeInt(embedded?.get("subtitleCount"), 1, 65535)
    val kindOrdinal = wholeInt(embedded?.get("kindOrdinal"), 0, 65535)
    val kindCount = wholeInt(embedded?.get("kindCount"), 1, 65535)
    val language = ((embedded?.get("language") as? String) ?: (command["language"] as? String))
        ?.trim()?.takeIf { it.isNotEmpty() }
    val title = ((embedded?.get("title") as? String) ?: (command["title"] as? String))
        ?.trim()?.takeIf { it.isNotEmpty() }
    val forced = embedded?.get("forced") as? Boolean

    val key = listOf(
        command["resourceId"],
        command["resourceRevision"],
        renderKind ?: "ass",
        embedded != null,
        sidecarUrl,
        fonts.joinToString(",") { "${it.name}:${it.url}" },
        streamIndex,
        ordinal,
        subtitleCount,
        kindOrdinal,
        kindCount,
        language,
        title,
        forced,
        keepStyling,
    ).joinToString("|") { it?.toString() ?: "" }

    return Request(
        embeddedPresent = embedded != null,
        sidecarUrl = sidecarUrl,
        fonts = fonts,
        offsetMs = offsetMs,
        keepStyling = keepStyling,
        streamIndex = streamIndex,
        ordinal = ordinal,
        subtitleCount = subtitleCount,
        kindOrdinal = kindOrdinal,
        kindCount = kindCount,
        language = language,
        title = title,
        forced = forced,
        key = key,
    )
  }

  /** Deterministically match an embedded ASS/SSA track against Media3 `TRACK_TYPE_TEXT` candidates. */
  fun <T> match(candidates: List<Candidate<T>>, request: Request): Result<T> {
    if (candidates.isEmpty()) return Result.Unmapped("no_text_tracks")
    val assTracks = candidates.filter { it.isAss }
    if (assTracks.isEmpty()) return Result.Unmapped("no_ass_tracks")

    val reqLang = PorticoMedia3AudioMatch.normalizeLanguage(request.language)
    val reqTitle = request.title?.trim()?.takeIf { it.isNotEmpty() }

    val ordinal = request.ordinal
    val totalCountMatches = request.subtitleCount == null || request.subtitleCount == candidates.size
    if (ordinal != null && ordinal in candidates.indices && totalCountMatches) {
      val target = candidates[ordinal]
      if (target.isAss && isConsistent(target, reqLang, reqTitle)) {
        val verified = hasPositiveAgreement(target, reqLang, reqTitle, request.forced)
        return Result.Matched(target.payload, if (verified) "ordinal_verified" else "ordinal_count")
      }
    }

    val kindOrdinal = request.kindOrdinal
    val kindCountMatches = request.kindCount == null || request.kindCount == assTracks.size
    if (kindOrdinal != null && kindOrdinal in assTracks.indices && kindCountMatches) {
      val target = assTracks[kindOrdinal]
      if (isConsistent(target, reqLang, reqTitle)) {
        val verified = hasPositiveAgreement(target, reqLang, reqTitle, request.forced)
        return Result.Matched(target.payload, if (verified) "kind_ordinal_verified" else "kind_ordinal")
      }
    }

    val hasMetadata = reqLang != null || reqTitle != null || request.forced != null
    if (hasMetadata) {
      var matches = assTracks
      if (reqLang != null) {
        matches = matches.filter { PorticoMedia3AudioMatch.normalizeLanguage(it.language) == reqLang }
      }
      if (matches.size > 1 && reqTitle != null) {
        val titled = matches.filter { it.label?.trim()?.equals(reqTitle, ignoreCase = true) == true }
        if (titled.isNotEmpty()) matches = titled
      }
      if (matches.size > 1 && request.forced != null) {
        val byForced = matches.filter { it.forced == request.forced }
        if (byForced.isNotEmpty()) matches = byForced
      }
      if (matches.size == 1 && hasPositiveAgreement(matches[0], reqLang, reqTitle, request.forced)) {
        return Result.Matched(matches[0].payload, "metadata_unique")
      }
      if (matches.size > 1) return Result.Unmapped("ambiguous_metadata")
    }

    if (assTracks.size == 1 &&
        (kindOrdinal == null || kindOrdinal == 0) &&
        (request.kindCount == null || request.kindCount == 1) &&
        isConsistent(assTracks[0], reqLang, reqTitle)) {
      return Result.Matched(assTracks[0].payload, "single_ass_track")
    }

    return Result.Unmapped("no_matching_track")
  }

  private fun isAssUrl(url: String): Boolean {
    val path = url.substringBefore('?').substringBefore('#').lowercase(Locale.ROOT)
    return path.endsWith(".ass") || path.endsWith(".ssa")
  }

  private fun parseOffsetMs(command: Map<*, *>, render: Map<*, *>?): Long? {
    if (render != null && render.containsKey("offsetMs")) {
      val ms = (render["offsetMs"] as? Number)?.toDouble() ?: return null
      return if (ms.isFinite() && ms in -86_400_000.0..86_400_000.0) Math.round(ms) else null
    }
    val offsetUs = PorticoSubtitleSelection.decimalUs(command["offsetUs"], 600_000_000L, signed = true)
    return offsetUs?.let { it / 1000L }
  }

  private fun isConsistent(candidate: Candidate<*>, reqLang: String?, reqTitle: String?): Boolean {
    val candLang = PorticoMedia3AudioMatch.normalizeLanguage(candidate.language)
    if (reqLang != null && candLang != null && reqLang != candLang) return false
    val candLabel = candidate.label?.trim()?.takeIf { it.isNotEmpty() }
    if (reqTitle != null && candLabel != null && !candLabel.equals(reqTitle, ignoreCase = true)) {
      if (!candLabel.contains(reqTitle, ignoreCase = true) && !reqTitle.contains(candLabel, ignoreCase = true)) {
        return false
      }
    }
    return true
  }

  private fun hasPositiveAgreement(
    candidate: Candidate<*>,
    reqLang: String?,
    reqTitle: String?,
    reqForced: Boolean?,
  ): Boolean {
    val candLang = PorticoMedia3AudioMatch.normalizeLanguage(candidate.language)
    val candLabel = candidate.label?.trim()?.takeIf { it.isNotEmpty() }
    return (reqLang != null && candLang == reqLang) ||
        (reqTitle != null && candLabel != null && candLabel.equals(reqTitle, ignoreCase = true)) ||
        (reqForced != null && candidate.forced == reqForced)
  }

  private fun wholeInt(value: Any?, min: Int, max: Int): Int? {
    val n = (value as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: return null
    if (n < min || n > max || Math.floor(n) != n) return null
    return n.toInt()
  }
}
