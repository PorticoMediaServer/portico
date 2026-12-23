package tv.getportico.portico.native

import android.view.View
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Styled subtitles stay clear of the player's controls, as plain and bitmap ones do. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoPlayerViewTest {
  private val width = 1920
  private val height = 1080
  private val view = View(RuntimeEnvironment.getApplication()).apply { layout(0, 0, 1920, 1080) }

  /** Where a point of the styled frame is drawn. */
  private fun drawnAt(x: Float, y: Float) = floatArrayOf(x, y).also { view.matrix.mapPoints(it) }

  @Test fun theLowestLineEndsAboveTheControlsAndTheTopOneStays() {
    liftStyledSubtitles(view, width, height, insetPx = 300)
    assertTrue(drawnAt(960f, 1080f)[1] <= 780.5f)
    assertEquals(0f, drawnAt(960f, 0f)[1], 0.01f)
    assertEquals("dialogue stays centred", 960f, drawnAt(960f, 1000f)[0], 0.01f)
  }

  @Test fun theFrameFillsThePictureAgainOnceTheControlsHide() {
    liftStyledSubtitles(view, width, height, insetPx = 300)
    liftStyledSubtitles(view, width, height, insetPx = 0)
    assertEquals(1080f, drawnAt(960f, 1080f)[1], 0.01f)
    assertEquals(1f, view.scaleX, 0f)
  }

  @Test fun aPictureShorterThanTheControlsKeepsReadableText() {
    liftStyledSubtitles(view, width, 200, insetPx = 300)
    assertEquals(STYLED_SUBTITLE_MIN_SCALE, view.scaleY, 0f)
  }
}
