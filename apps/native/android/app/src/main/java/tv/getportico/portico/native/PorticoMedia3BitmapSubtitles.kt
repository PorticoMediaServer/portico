package tv.getportico.portico.native

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.text.Cue
import java.util.Locale

/**
 * Native Media3 bitmap subtitle matching, cue filtering, and placement geometry for
 * PGS (`MimeTypes.APPLICATION_PGS`), VobSub (`MimeTypes.APPLICATION_VOBSUB`), and
 * DVB (`MimeTypes.APPLICATION_DVBSUBS`).
 *
 * Design invariants:
 * - Never assumes `Format.id == streamIndex` (containers use Matroska TrackNumber,
 *   MPEG-TS `<program>/<pid>`, or MP4 `tkhd.id`). Uses ordinal + kind + normalized
 *   language/title/forced matching modeled on [PorticoMedia3AudioMatch].
 * - Handles Media3 1.10+ extraction-time subtitle transcoding, where `Format.sampleMimeType`
 *   becomes `application/x-media3-cues` and the original codec MIME moves to `Format.codecs`.
 * - Never matches or advertises `ttml` or `dvb_teletext`.
 * - Filters `Player.Listener.onCues` strictly to bitmap cues (`cue.bitmap != null`),
 *   keeping plain text cues exclusively on Portico's styled text subtitle overlay to
 *   prevent double-rendered subtitles.
 */
internal object PorticoMedia3BitmapSubtitles {
  val BITMAP_RENDERING_KINDS: Set<String> = setOf("pgs", "vobsub", "dvb")
  /**
   * Native Media3 subtitle rendering capabilities: plain text plus embedded bitmap subtitles
   * (`pgs`, `vobsub`, `dvb`). Server container/mode gating (`SubtitleNeedsBurnIn`) ensures
   * bitmap tracks are only delivered for Direct Play MKV/TS and burned in on HLS/remux/.m2ts/.vob.
   */
  val CAPABILITY_RENDERING_KINDS: List<String> = listOf("text", "pgs", "vobsub", "dvb")

  /**
   * Full Media3 `subtitleRendering` capability tokens matching the server's `subtitleRenderingDomain`:
   * always `["text", "pgs", "vobsub", "dvb"]`, plus `"ass"` when native `libass` is available.
   */
  fun capabilityRenderingKinds(libassAvailable: Boolean): List<String> =
      if (libassAvailable) CAPABILITY_RENDERING_KINDS + "ass" else CAPABILITY_RENDERING_KINDS

  data class Request(
    val kind: String,
    val embeddedPresent: Boolean,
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
    val bitmapKind: String? = null,
    val language: String? = null,
    val label: String? = null,
    val forced: Boolean = false,
  ) {
    companion object {
      fun <T> fromFormat(payload: T, format: Format): Candidate<T> = Candidate(
          payload = payload,
          id = format.id,
          bitmapKind = bitmapKindOf(format.sampleMimeType, format.codecs),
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

  data class BitmapRect(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = right - left
    val height: Int get() = bottom - top
  }

  /**
   * Resolve the Portico bitmap subtitle kind (`"pgs"`, `"vobsub"`, `"dvb"`) for a Media3 track
   * format, or null for text/ASS/TTML/teletext/unknown formats.
   */
  fun bitmapKindOf(sampleMimeType: String?, codecs: String?): String? {
    val sample = sampleMimeType?.trim()?.lowercase(Locale.ROOT)
    val effective = if (sample == MimeTypes.APPLICATION_MEDIA3_CUES) {
      codecs?.trim()?.lowercase(Locale.ROOT)
    } else {
      sample
    }
    return when (effective) {
      MimeTypes.APPLICATION_PGS -> "pgs"
      MimeTypes.APPLICATION_VOBSUB -> "vobsub"
      MimeTypes.APPLICATION_DVBSUBS -> "dvb"
      else -> null
    }
  }

  /** Keep only bitmap cues (PGS / VobSub / DVB). Text cues remain on Portico's styled text overlay. */
  fun filterBitmapCues(cues: List<Cue>): List<Cue> {
    if (cues.isEmpty()) return emptyList()
    return cues.filter { it.bitmap != null }
  }

  /** Parse a validated JS `subtitles` command map into a bitmap subtitle [Request], or null if not bitmap. */
  fun parseRequest(command: Map<*, *>?): Request? {
    if (command == null || command["mode"] != "track") return null
    val render = command["render"] as? Map<*, *> ?: return null
    val kind = (render["kind"] as? String)?.trim()?.lowercase(Locale.ROOT) ?: return null
    if (kind !in BITMAP_RENDERING_KINDS) return null
    val embedded = render["embedded"] as? Map<*, *>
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
        kind,
        embedded != null,
        streamIndex,
        ordinal,
        subtitleCount,
        kindOrdinal,
        kindCount,
        language,
        title,
        forced,
    ).joinToString("|") { it?.toString() ?: "" }
    return Request(
        kind = kind,
        embeddedPresent = embedded != null,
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

  /**
   * Deterministically match a requested embedded bitmap subtitle track against Media3's
   * `TRACK_TYPE_TEXT` candidates in extractor order.
   */
  fun <T> match(candidates: List<Candidate<T>>, request: Request): Result<T> {
    if (request.kind !in BITMAP_RENDERING_KINDS) return Result.Unmapped("unsupported_kind")
    if (candidates.isEmpty()) return Result.Unmapped("no_text_tracks")

    val ofKind = candidates.filter { it.bitmapKind == request.kind }
    if (ofKind.isEmpty()) return Result.Unmapped("no_matching_kind_tracks")

    val reqLang = PorticoMedia3AudioMatch.normalizeLanguage(request.language)
    val reqTitle = request.title?.trim()?.takeIf { it.isNotEmpty() }

    // Step 1a: Overall embedded subtitle ordinal when extractor exposed the expected total count.
    val ordinal = request.ordinal
    val totalCountMatches = request.subtitleCount == null || request.subtitleCount == candidates.size
    if (ordinal != null && ordinal in candidates.indices && totalCountMatches) {
      val target = candidates[ordinal]
      if (target.bitmapKind == request.kind && isConsistent(target, reqLang, reqTitle)) {
        val verified = hasPositiveAgreement(target, reqLang, reqTitle, request.forced)
        return Result.Matched(target.payload, if (verified) "ordinal_verified" else "ordinal_count")
      }
    }

    // Step 1b: Ordinal within tracks of the same bitmap kind (robust when extractor drops
    // unsupported subtitle codecs such as teletext or external text streams).
    val kindOrdinal = request.kindOrdinal
    val kindCountMatches = request.kindCount == null || request.kindCount == ofKind.size
    if (kindOrdinal != null && kindOrdinal in ofKind.indices && kindCountMatches) {
      val target = ofKind[kindOrdinal]
      if (isConsistent(target, reqLang, reqTitle)) {
        val verified = hasPositiveAgreement(target, reqLang, reqTitle, request.forced)
        return Result.Matched(target.payload, if (verified) "kind_ordinal_verified" else "kind_ordinal")
      }
    }

    // Step 2: Unique metadata match among tracks of the requested bitmap kind.
    val hasMetadata = reqLang != null || reqTitle != null || request.forced != null
    if (hasMetadata) {
      var matches = ofKind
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
      if (matches.size == 1) {
        // When only title or forced was specified, verify the sole match actually agrees.
        val sole = matches[0]
        if (hasPositiveAgreement(sole, reqLang, reqTitle, request.forced)) {
          return Result.Matched(sole.payload, "metadata_unique")
        }
      }
      if (matches.size > 1) {
        return Result.Unmapped("ambiguous_metadata")
      }
    }

    // Step 3: Single track of the requested bitmap kind when no conflict exists.
    if (ofKind.size == 1 &&
        (kindOrdinal == null || kindOrdinal == 0) &&
        (request.kindCount == null || request.kindCount == 1) &&
        isConsistent(ofKind[0], reqLang, reqTitle)) {
      return Result.Matched(ofKind[0].payload, "single_kind_track")
    }

    return Result.Unmapped("no_matching_track")
  }

  /**
   * Compute the clamped destination rectangle for a bitmap [Cue] inside a viewport of size
   * `[containerWidth] x [containerHeight]`, preserving natural bitmap aspect ratio when the
   * viewport differs from a 16:9 subtitle plane (e.g. cropped 2.39:1 video) and lifting
   * bottom-half cues above any visible [bottomInsetPx] HUD clearance.
   */
  fun computeCueRect(
    containerWidth: Int,
    containerHeight: Int,
    bitmapWidth: Int,
    bitmapHeightPx: Int,
    position: Float,
    positionAnchor: Int,
    line: Float,
    lineType: Int,
    lineAnchor: Int,
    size: Float,
    cueBitmapHeight: Float,
    bottomInsetPx: Int = 0,
  ): BitmapRect? {
    if (containerWidth <= 0 || containerHeight <= 0 || bitmapWidth <= 0 || bitmapHeightPx <= 0) return null

    val aspect = bitmapWidth.toFloat() / bitmapHeightPx.toFloat()
    var drawW = if (size != Cue.DIMEN_UNSET && size.isFinite() && size > 0f) {
      Math.round(containerWidth * size)
    } else {
      bitmapWidth
    }
    var drawH = if (cueBitmapHeight != Cue.DIMEN_UNSET && cueBitmapHeight.isFinite() && cueBitmapHeight > 0f) {
      Math.round(containerHeight * cueBitmapHeight)
    } else {
      Math.round(drawW / aspect)
    }

    drawW = drawW.coerceIn(1, containerWidth)
    drawH = drawH.coerceIn(1, containerHeight)

    val effPosition = if (position != Cue.DIMEN_UNSET && position.isFinite()) position else 0.5f
    val effPositionAnchor = if (position != Cue.DIMEN_UNSET && position.isFinite()) positionAnchor else Cue.ANCHOR_TYPE_MIDDLE
    val anchorX = Math.round(containerWidth * effPosition)
    var left = when (effPositionAnchor) {
      Cue.ANCHOR_TYPE_END -> anchorX - drawW
      Cue.ANCHOR_TYPE_MIDDLE -> anchorX - drawW / 2
      else -> anchorX
    }

    val hasFractionLine = line != Cue.DIMEN_UNSET && line.isFinite() &&
        (lineType == Cue.LINE_TYPE_FRACTION || lineType == Cue.TYPE_UNSET)
    val anchorY = if (hasFractionLine) {
      Math.round(containerHeight * line)
    } else {
      Math.round(containerHeight * 0.92f)
    }
    val effLineAnchor = if (hasFractionLine) lineAnchor else Cue.ANCHOR_TYPE_END
    var top = when (effLineAnchor) {
      Cue.ANCHOR_TYPE_END -> anchorY - drawH
      Cue.ANCHOR_TYPE_MIDDLE -> anchorY - drawH / 2
      else -> anchorY
    }

    // Lift bottom-half cues cleanly above any visible transport HUD without pushing off the top.
    val safeBottomInset = bottomInsetPx.coerceIn(0, (containerHeight - drawH).coerceAtLeast(0))
    if (safeBottomInset > 0 && top + drawH / 2 >= containerHeight / 2) {
      val maxBottom = containerHeight - safeBottomInset
      if (top + drawH > maxBottom) {
        top = maxBottom - drawH
      }
    }

    left = left.coerceIn(0, (containerWidth - drawW).coerceAtLeast(0))
    top = top.coerceIn(0, (containerHeight - drawH).coerceAtLeast(0))
    return BitmapRect(left, top, left + drawW, top + drawH)
  }

  private fun isConsistent(candidate: Candidate<*>, reqLang: String?, reqTitle: String?): Boolean {
    val candLang = PorticoMedia3AudioMatch.normalizeLanguage(candidate.language)
    if (reqLang != null && candLang != null && reqLang != candLang) return false
    val candLabel = candidate.label?.trim()?.takeIf { it.isNotEmpty() }
    if (reqTitle != null && candLabel != null && !candLabel.equals(reqTitle, ignoreCase = true)) {
      // Allow language-only mismatches in auto-generated labels (e.g. "English" vs "English (SDH)")
      // only when one does not contradict an explicit distinct title on another candidate.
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
