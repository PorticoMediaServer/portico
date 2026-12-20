package tv.getportico.portico.native

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Shared playback rules for Android Media3: JS value parsing, re-plan matching, languages, caption style. */
class PorticoPlaybackSupportTest {
  private val support = PorticoPlaybackSupport

  @Test
  fun valuesFromJavaScriptAreTakenOnlyAsWhatTheyAre() {
    assertEquals(true, support.boolean(true))
    assertNull(support.boolean(1))
    assertEquals(2.0, support.number(2)!!, 0.0)
    assertNull(support.number(Double.NaN))
    assertNull(support.number("2"))
    assertEquals(3L, support.integer(3.0))
    assertNull("below the minimum", support.integer(0.0))
    assertEquals(0L, support.integer(0.0, 0.0))
    assertNull("not whole", support.integer(1.5))
    assertNull("past 2^53-1", support.integer(9007199254740992.0))
    assertNull(support.integer(true))
  }

  @Test
  fun aNewerGenerationOfTheSamePlaybackIsAReplanNotAStaleCommand() {
    val bound = mapOf("lease" to "L", "intentId" to 1.0, "sessionId" to "s", "generation" to 1.0, "itemId" to "i")
    assertTrue(support.replannedInPlace(bound, bound + ("generation" to 2.0)))
    assertFalse("the same generation", support.replannedInPlace(bound, bound))
    assertFalse("an older generation", support.replannedInPlace(bound + ("generation" to 2.0), bound))
    assertFalse("another session", support.replannedInPlace(bound, bound + mapOf("generation" to 2.0, "sessionId" to "t")))
    assertFalse("another title", support.replannedInPlace(bound, bound + mapOf("generation" to 2.0, "itemId" to "j")))
    assertFalse("another intent", support.replannedInPlace(bound, bound + mapOf("generation" to 2.0, "intentId" to 2.0)))
    assertFalse("another lease", support.replannedInPlace(bound, bound + mapOf("generation" to 2.0, "lease" to "M")))
    assertFalse("not a whole number", support.replannedInPlace(bound, bound + ("generation" to 2.5)))
  }

  @Test
  fun languagesCompareByTheirBase() {
    assertEquals("en", support.baseLanguage("en-us"))
    assertEquals("de", support.baseLanguage("ger"))
    assertEquals("pt", support.baseLanguage("pt_br"))
    assertEquals("xx", support.baseLanguage("xx"))
  }

  @Test
  fun captionStyleIsBoundedAndHasDefaults() {
    assertEquals(2.0, support.styleScale(mapOf("scale" to 2.0)), 0.0)
    assertEquals("out of range", 1.0, support.styleScale(mapOf("scale" to 4.0)), 0.0)
    assertEquals(1.0, support.styleScale(null), 0.0)
    assertEquals("opaque", support.styleBackground(mapOf("background" to "opaque")))
    assertEquals("none", support.styleBackground(mapOf("background" to "none")))
    assertEquals("translucent", support.styleBackground(mapOf("background" to "bright")))
    assertEquals("translucent", support.styleBackground(null))
  }

  @Test
  fun explicitSystemCaptionPreferenceDoesNotBorrowAnEnabledDeviceStyle() {
    assertFalse(support.usesSystemCaptionStyle(mapOf("useSystemCaptionStyle" to false), true))
    assertTrue(support.usesSystemCaptionStyle(mapOf("useSystemCaptionStyle" to true), false))
    assertTrue(support.usesSystemCaptionStyle(null, true))
    assertFalse(support.usesSystemCaptionStyle(null, false))
  }

  @Test
  fun actualCaptionPositionRetainsAuthoredTopAndUsesOnePaneFraction() {
    assertTrue(support.captionAtTop(mapOf("position" to "top"), false))
    assertTrue(support.captionAtTop(mapOf("position" to "bottom"), true))
    assertFalse(support.captionAtTop(mapOf("position" to "raised"), false))
    assertEquals(.20f, support.captionBottomInset(mapOf("position" to "raised")), 0f)
    assertEquals(.08f, support.captionBottomInset(mapOf("position" to "bottom")), 0f)
    assertEquals(.08f, support.captionBottomInset(null), 0f)
  }

  @Test
  fun canonicalPlainCaptionColoursAreExactAndUnknownStaysWhite() {
    val colours = mapOf("white" to 0xffffffff.toInt(), "yellow" to 0xffffff00.toInt(), "cyan" to 0xff00ffff.toInt(), "green" to 0xff00ff00.toInt(), "pink" to 0xffff80bf.toInt())
    for ((name, colour) in colours) assertEquals(colour, support.captionForeground(mapOf("color" to name)))
    assertEquals(0xffffffff.toInt(), support.captionForeground(null))
    assertEquals(0xffffffff.toInt(), support.captionForeground(mapOf("color" to "#123456")))
  }

  @Test
  fun actualCaptionFacesPreserveSystemPriorityAndNeverInventRoundedSupport() {
    val ordinary = Any(); val serif = Any(); val mono = Any(); val system = Any()
    assertSame(serif, support.captionTypeface(mapOf("font" to "serif"), null, ordinary, serif, mono))
    assertSame(mono, support.captionTypeface(mapOf("font" to "mono"), null, ordinary, serif, mono))
    assertSame(ordinary, support.captionTypeface(null, null, ordinary, serif, mono))
    for (font in listOf("default", "rounded", "file:///unknown.ttf"))
      assertSame(ordinary, support.captionTypeface(mapOf("font" to font), null, ordinary, serif, mono))
    for (font in listOf("default", "serif", "mono", "rounded"))
      assertSame(system, support.captionTypeface(mapOf("font" to font), system, ordinary, serif, mono))
  }
}
