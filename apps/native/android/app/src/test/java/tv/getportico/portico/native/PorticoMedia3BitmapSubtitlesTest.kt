package tv.getportico.portico.native

import android.graphics.Bitmap
import android.view.View
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.text.Cue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import tv.getportico.portico.media.PorticoLibassNative

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoMedia3BitmapSubtitlesTest {
  private fun candidate(
    tag: String,
    id: String? = null,
    mime: String? = null,
    codecs: String? = null,
    language: String? = null,
    label: String? = null,
    forced: Boolean = false,
  ): PorticoMedia3BitmapSubtitles.Candidate<String> {
    val format = Format.Builder()
        .setId(id)
        .setSampleMimeType(mime)
        .setCodecs(codecs)
        .setLanguage(language)
        .setLabel(label)
        .setSelectionFlags(if (forced) C.SELECTION_FLAG_FORCED else 0)
        .build()
    return PorticoMedia3BitmapSubtitles.Candidate.fromFormat(tag, format)
  }

  @Test
  fun bitmapKindResolvesRawAndTranscodedExtractionMimesAndRejectsTtmlAndTeletext() {
    // Raw container MIME types
    assertEquals("pgs", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_PGS, null))
    assertEquals("vobsub", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_VOBSUB, null))
    assertEquals("dvb", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_DVBSUBS, null))

    // Media3 1.10+ extraction-time transcoded cue tracks carry original MIME in Format.codecs
    assertEquals("pgs", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_MEDIA3_CUES, MimeTypes.APPLICATION_PGS))
    assertEquals("vobsub", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_MEDIA3_CUES, MimeTypes.APPLICATION_VOBSUB))
    assertEquals("dvb", PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_MEDIA3_CUES, MimeTypes.APPLICATION_DVBSUBS))

    // Text, ASS, TTML, and DVB teletext must never be treated as native bitmap tracks
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_TTML, null))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_MEDIA3_CUES, MimeTypes.APPLICATION_TTML))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf("application/dvb-teletext", null))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.TEXT_VTT, null))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.APPLICATION_SUBRIP, null))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(MimeTypes.TEXT_SSA, null))
    assertNull(PorticoMedia3BitmapSubtitles.bitmapKindOf(null, null))
  }

  @Test
  fun filterBitmapCuesRoutesOnlyBitmapCuesAndPreventsDoubleRenderedTextSubtitles() {
    val bmp1 = Bitmap.createBitmap(120, 40, Bitmap.Config.ARGB_8888)
    val bmp2 = Bitmap.createBitmap(200, 50, Bitmap.Config.ARGB_8888)
    val bitmapCue1 = Cue.Builder().setBitmap(bmp1).build()
    val textCue = Cue.Builder().setText("Do not double render").build()
    val bitmapCue2 = Cue.Builder().setBitmap(bmp2).build()

    val filtered = PorticoMedia3BitmapSubtitles.filterBitmapCues(listOf(textCue, bitmapCue1, bitmapCue2))
    assertEquals(2, filtered.size)
    assertTrue(filtered.all { it.bitmap != null })
    assertEquals(listOf(bitmapCue1, bitmapCue2), filtered)

    assertTrue(PorticoMedia3BitmapSubtitles.filterBitmapCues(listOf(textCue)).isEmpty())
    assertTrue(PorticoMedia3BitmapSubtitles.filterBitmapCues(emptyList()).isEmpty())
  }

  @Test
  fun bitmapSubtitleViewFiltersTextCuesAndClearsImmediatelyOnOffOrStop() {
    val view = PorticoBitmapSubtitleView(RuntimeEnvironment.getApplication())
    assertEquals(View.GONE, view.visibility)

    val textOnly = Cue.Builder().setText("Plain text stays on TextView").build()
    view.setCues(listOf(textOnly))
    assertEquals("text-only cues must not show bitmap overlay", View.GONE, view.visibility)

    val bitmapCue = Cue.Builder().setBitmap(Bitmap.createBitmap(100, 30, Bitmap.Config.ARGB_8888)).build()
    view.setCues(listOf(textOnly, bitmapCue))
    assertEquals(View.VISIBLE, view.visibility)

    // Turning subtitles Off / stop clears immediately so last frame never freezes on screen
    view.clear()
    assertEquals(View.GONE, view.visibility)

    // Re-populating and clearing via empty cue list also hides immediately
    view.setCues(listOf(bitmapCue))
    assertEquals(View.VISIBLE, view.visibility)
    view.setCues(emptyList())
    assertEquals(View.GONE, view.visibility)
  }

  @Test
  fun matchesPgsVobsubAndDvbByOrdinalAndMetadataWithoutUsingFormatIdAsStreamIndex() {
    // Mixed container: SRT + PGS(en forced) + PGS(en full) + VobSub(fr) + DVB(de) with non-sequential Format.ids
    val candidates = listOf(
        candidate("srt-en", id = "3", mime = MimeTypes.APPLICATION_MEDIA3_CUES, codecs = MimeTypes.APPLICATION_SUBRIP, language = "eng", label = "English SRT"),
        candidate("pgs-en-forced", id = "1/512", mime = MimeTypes.APPLICATION_MEDIA3_CUES, codecs = MimeTypes.APPLICATION_PGS, language = "en", label = "Forced", forced = true),
        candidate("pgs-en-full", id = "1/513", mime = MimeTypes.APPLICATION_MEDIA3_CUES, codecs = MimeTypes.APPLICATION_PGS, language = "en", label = "Full", forced = false),
        candidate("vobsub-fr", id = "9", mime = MimeTypes.APPLICATION_VOBSUB, language = "fre", label = "French"),
        candidate("dvb-de", id = "1/700", mime = MimeTypes.APPLICATION_MEDIA3_CUES, codecs = MimeTypes.APPLICATION_DVBSUBS, language = "ger", label = "Deutsch"),
    )

    // PGS matched by ordinal even though streamIndex=5 does not match Format.id ("1/513")
    assertEquals(
        PorticoMedia3BitmapSubtitles.Result.Matched("pgs-en-full", "ordinal_verified"),
        PorticoMedia3BitmapSubtitles.match(
            candidates,
            PorticoMedia3BitmapSubtitles.Request(
                kind = "pgs",
                embeddedPresent = true,
                streamIndex = 5,
                ordinal = 2,
                subtitleCount = 5,
                kindOrdinal = 1,
                kindCount = 2,
                language = "eng",
                title = "Full",
                forced = false,
            ),
        ),
    )

    // VobSub matched by kindOrdinal when total subtitleCount differs (e.g. teletext dropped by extractor)
    assertEquals(
        PorticoMedia3BitmapSubtitles.Result.Matched("vobsub-fr", "kind_ordinal_verified"),
        PorticoMedia3BitmapSubtitles.match(
            candidates,
            PorticoMedia3BitmapSubtitles.Request(
                kind = "vobsub",
                embeddedPresent = true,
                streamIndex = 7,
                ordinal = 4,
                subtitleCount = 6,
                kindOrdinal = 0,
                kindCount = 1,
                language = "fra",
            ),
        ),
    )

    // DVB matched by ISO-639-2/B language ("deu" == "ger") even without ordinals
    assertEquals(
        PorticoMedia3BitmapSubtitles.Result.Matched("dvb-de", "metadata_unique"),
        PorticoMedia3BitmapSubtitles.match(
            candidates,
            PorticoMedia3BitmapSubtitles.Request(
                kind = "dvb",
                embeddedPresent = true,
                language = "deu",
            ),
        ),
    )

    // Forced flag disambiguates two English PGS tracks when title is absent
    assertEquals(
        PorticoMedia3BitmapSubtitles.Result.Matched("pgs-en-forced", "metadata_unique"),
        PorticoMedia3BitmapSubtitles.match(
            candidates,
            PorticoMedia3BitmapSubtitles.Request(
                kind = "pgs",
                embeddedPresent = true,
                language = "eng",
                forced = true,
            ),
        ),
    )

    // Two indistinguishable English PGS tracks without ordinal/title/forced -> Unmapped (never guesses)
    val ambiguous = PorticoMedia3BitmapSubtitles.match(
        candidates,
        PorticoMedia3BitmapSubtitles.Request(
            kind = "pgs",
            embeddedPresent = true,
            language = "eng",
        ),
    )
    assertEquals(PorticoMedia3BitmapSubtitles.Result.Unmapped("ambiguous_metadata"), ambiguous)
  }

  @Test
  fun parseRequestDistinguishesBitmapFromOffTextAndAss() {
    assertNull(PorticoMedia3BitmapSubtitles.parseRequest(null))
    assertNull(PorticoMedia3BitmapSubtitles.parseRequest(mapOf("mode" to "off", "revision" to 2.0)))
    assertNull(PorticoMedia3BitmapSubtitles.parseRequest(mapOf("mode" to "track", "documentUrl" to "https://s/sub.vtt")))
    assertNull(PorticoMedia3BitmapSubtitles.parseRequest(mapOf("mode" to "track", "render" to mapOf("kind" to "ass", "embedded" to mapOf("language" to "en")))))
    assertNull(PorticoMedia3BitmapSubtitles.parseRequest(mapOf("mode" to "track", "render" to mapOf("kind" to "ttml", "embedded" to mapOf("language" to "en")))))

    val parsed = PorticoMedia3BitmapSubtitles.parseRequest(mapOf(
        "mode" to "track",
        "resourceId" to "sub-pgs-1",
        "resourceRevision" to 1.0,
        "language" to "eng",
        "render" to mapOf(
            "kind" to "pgs",
            "embedded" to mapOf(
                "ordinal" to 1.0,
                "subtitleCount" to 3.0,
                "kindOrdinal" to 0.0,
                "kindCount" to 2.0,
                "language" to "eng",
                "title" to "English",
                "forced" to false,
            ),
        ),
    ))
    assertNotNull(parsed)
    assertEquals("pgs", parsed!!.kind)
    assertTrue(parsed.embeddedPresent)
    assertEquals(1, parsed.ordinal)
    assertEquals(3, parsed.subtitleCount)
    assertEquals(0, parsed.kindOrdinal)
    assertEquals(2, parsed.kindCount)
    assertEquals("eng", parsed.language)
    assertEquals("English", parsed.title)
    assertEquals(false, parsed.forced)
  }

  @Test
  fun computeCueRectPreservesAspectClampsBoundsAndLiftsAboveHudInset() {
    // Standard 16:9 PGS cue in bottom band
    val standard = PorticoMedia3BitmapSubtitles.computeCueRect(
        containerWidth = 1920,
        containerHeight = 1080,
        bitmapWidth = 960,
        bitmapHeightPx = 108,
        position = 0.25f,
        positionAnchor = Cue.ANCHOR_TYPE_START,
        line = 0.85f,
        lineType = Cue.LINE_TYPE_FRACTION,
        lineAnchor = Cue.ANCHOR_TYPE_START,
        size = 0.5f,
        cueBitmapHeight = 0.1f,
    )!!
    assertEquals(480, standard.left)
    assertEquals(918, standard.top)
    assertEquals(960, standard.width)
    assertEquals(108, standard.height)

    // 16:9 NTSC DVD (720x480 plane) and PAL / SD DVB (720x576 plane) honor parser fractional
    // width/height directly (matching Media3 SubtitlePainter) without vertical stretching.
    val ntscDvd = PorticoMedia3BitmapSubtitles.computeCueRect(
        containerWidth = 1920,
        containerHeight = 1080,
        bitmapWidth = 360,
        bitmapHeightPx = 48,
        position = 0.25f,
        positionAnchor = Cue.ANCHOR_TYPE_START,
        line = 0.85f,
        lineType = Cue.LINE_TYPE_FRACTION,
        lineAnchor = Cue.ANCHOR_TYPE_START,
        size = 360f / 720f,
        cueBitmapHeight = 48f / 480f,
    )!!
    assertEquals(960, ntscDvd.width)
    assertEquals("NTSC 720x480 fractional height scales to 10% of 1080p without stretching", 108, ntscDvd.height)

    val palDvb = PorticoMedia3BitmapSubtitles.computeCueRect(
        containerWidth = 1920,
        containerHeight = 1080,
        bitmapWidth = 360,
        bitmapHeightPx = 58,
        position = 0.25f,
        positionAnchor = Cue.ANCHOR_TYPE_START,
        line = 0.85f,
        lineType = Cue.LINE_TYPE_FRACTION,
        lineAnchor = Cue.ANCHOR_TYPE_START,
        size = 360f / 720f,
        cueBitmapHeight = 58f / 576f,
    )!!
    assertEquals(960, palDvb.width)
    assertEquals("PAL 720x576 fractional height scales to ~10.1% of 1080p without stretching", 109, palDvb.height)
    assertTrue("clamped inside viewport bottom", palDvb.bottom <= 1080)
    assertTrue("clamped inside viewport top", palDvb.top >= 0)

    // Bottom HUD inset lifts bottom-half cues, leaves top-half cues alone
    val lifted = PorticoMedia3BitmapSubtitles.computeCueRect(
        containerWidth = 1920,
        containerHeight = 1080,
        bitmapWidth = 960,
        bitmapHeightPx = 108,
        position = 0.25f,
        positionAnchor = Cue.ANCHOR_TYPE_START,
        line = 0.88f,
        lineType = Cue.LINE_TYPE_FRACTION,
        lineAnchor = Cue.ANCHOR_TYPE_START,
        size = 0.5f,
        cueBitmapHeight = 0.1f,
        bottomInsetPx = 180,
    )!!
    assertEquals(1080 - 180, lifted.bottom)

    val topCue = PorticoMedia3BitmapSubtitles.computeCueRect(
        containerWidth = 1920,
        containerHeight = 1080,
        bitmapWidth = 960,
        bitmapHeightPx = 108,
        position = 0.25f,
        positionAnchor = Cue.ANCHOR_TYPE_START,
        line = 0.05f,
        lineType = Cue.LINE_TYPE_FRACTION,
        lineAnchor = Cue.ANCHOR_TYPE_START,
        size = 0.5f,
        cueBitmapHeight = 0.1f,
        bottomInsetPx = 180,
    )!!
    assertEquals(54, topCue.top)
    assertFalse(topCue.top == lifted.top)
  }

  @Test
  fun capabilityRenderingKindsExposeBitmapAndDynamicAssBasedOnLibassAvailability() {
    try {
      PorticoLibassNative.setAvailabilityOverrideForTest(false)
      assertEquals(
          listOf("text", "pgs", "vobsub", "dvb"),
          PorticoMedia3BitmapSubtitles.capabilityRenderingKinds(PorticoLibassNative.isAvailable()),
      )
      PorticoLibassNative.setAvailabilityOverrideForTest(true)
      assertEquals(
          listOf("text", "pgs", "vobsub", "dvb", "ass"),
          PorticoMedia3BitmapSubtitles.capabilityRenderingKinds(PorticoLibassNative.isAvailable()),
      )
    } finally {
      PorticoLibassNative.setAvailabilityOverrideForTest(null)
    }
  }
}
