package tv.getportico.portico.native

import android.app.Activity
import android.os.Looper
import android.view.View
import android.view.WindowManager
import java.time.Duration
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/** The screen stays on across the moment a fold takes the player's view away and gives it back. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoWatchWindowTest {
  private lateinit var activity: Activity
  private lateinit var view: View

  @Before fun setUp() {
    activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    view = View(activity)
  }

  @After fun tearDown() {
    PorticoWatchWindow.update(view, activity, awake = false, filling = false)
    after(10_000)
  }

  private fun after(milliseconds: Long) = Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
  private fun awake() = activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON != 0
  @Suppress("DEPRECATION")
  private fun barHidden() = activity.window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_HIDE_NAVIGATION != 0

  @Test fun aViewReplacedTwiceInARowLeavesNoGap() {
    PorticoWatchWindow.update(view, activity, awake = true, filling = false)
    repeat(2) {
      PorticoWatchWindow.update(view, null, awake = false, filling = false)
      after(1_500)
      assertTrue(awake())
      view = View(activity)
      PorticoWatchWindow.update(view, activity, awake = true, filling = false)
    }
    after(60_000)
    assertTrue(awake())
  }

  @Test fun theScreenMaySleepOnceNothingPlays() {
    PorticoWatchWindow.update(view, activity, awake = true, filling = false)
    PorticoWatchWindow.update(view, activity, awake = false, filling = false)
    after(PorticoWatchWindow.SCREEN_GRACE_MS)
    assertFalse(awake())
  }

  @Test fun theNavigationBarHidesOnlyWhileThePictureFillsTheWindow() {
    PorticoWatchWindow.update(view, activity, awake = true, filling = true)
    assertTrue(barHidden())
    PorticoWatchWindow.update(view, activity, awake = true, filling = false)
    after(PorticoWatchWindow.BAR_GRACE_MS)
    assertFalse(barHidden())
    assertTrue(awake())
  }

  @Test fun aPictureAboveAFoldDoesNotFillTheWindow() {
    val root = View(activity).apply { layout(0, 0, 1000, 2000) }
    view.layout(0, 0, 1000, 1000)
    assertFalse(PorticoWatchWindow.fills(view, root))
    view.layout(0, 0, 1000, 2000)
    assertTrue(PorticoWatchWindow.fills(view, root))
  }
}
