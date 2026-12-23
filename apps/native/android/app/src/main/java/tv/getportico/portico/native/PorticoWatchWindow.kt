package tv.getportico.portico.native

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.lang.ref.WeakReference
import java.util.WeakHashMap

/**
 * What a playing picture asks of the activity's window: the screen stays on, and the system's
 * navigation bar is out of the way while the picture fills the window.
 *
 * Both belong to the window and not to the player view. A fold opening or closing takes the view
 * out of the window and puts another in, sometimes twice in a second, and a view's own
 * `keepScreenOn` ends with it: the system can lock the device in that gap. The window therefore
 * lets go a moment after the last view has, and a view that returns in time leaves no gap.
 *
 * Main thread only.
 */
internal object PorticoWatchWindow {
  /** Longer than a device takes to move the app between its two screens. */
  const val SCREEN_GRACE_MS = 3_000L
  /** Long enough for one view to replace another without the bar coming and going. */
  const val BAR_GRACE_MS = 250L

  private class Wish(val awake: Boolean, val filling: Boolean)

  private val main = Handler(Looper.getMainLooper())
  private val wishes = WeakHashMap<View, Wish>()
  private var awakeIn: WeakReference<Activity>? = null
  private var barHiddenIn: WeakReference<Activity>? = null
  private var sleeping = false
  private var showing = false
  private val sleep = Runnable {
    sleeping = false
    awakeIn?.get()?.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    awakeIn = null
  }
  private val showBar = Runnable {
    showing = false
    barHiddenIn?.get()?.let { bars(it).show(WindowInsetsCompat.Type.navigationBars()) }
    barHiddenIn = null
  }

  /** [view] plays now ([awake]), and its picture covers the whole window ([filling]). */
  fun update(view: View, activity: Activity?, awake: Boolean, filling: Boolean) {
    if (awake || filling) wishes[view] = Wish(awake, filling) else wishes.remove(view)
    apply(activity)
  }

  private fun apply(activity: Activity?) {
    if (wishes.values.any { it.awake }) {
      if (activity != null) {
        main.removeCallbacks(sleep)
        sleeping = false
        if (awakeIn?.get() !== activity) {
          sleep.run()
          activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          awakeIn = WeakReference(activity)
        }
      }
    } else if (awakeIn != null && !sleeping) { sleeping = true; main.postDelayed(sleep, SCREEN_GRACE_MS) }

    if (wishes.values.any { it.filling }) {
      if (activity != null) {
        main.removeCallbacks(showBar)
        showing = false
        if (barHiddenIn?.get() !== activity) {
          showBar.run()
          // A swipe from the edge shows the bar for a moment, over the picture.
          bars(activity).systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
          bars(activity).hide(WindowInsetsCompat.Type.navigationBars())
          barHiddenIn = WeakReference(activity)
        }
      }
    } else if (barHiddenIn != null && !showing) { showing = true; main.postDelayed(showBar, BAR_GRACE_MS) }
  }

  private fun bars(activity: Activity) = WindowCompat.getInsetsController(activity.window, activity.window.decorView)

  /** Whether [view] covers [root]. The player's other forms (beside a page, above a fold, the dock) never reach every edge. */
  fun fills(view: View, root: View): Boolean {
    if (view.width <= 0 || view.height <= 0 || root.width <= 0 || root.height <= 0) return false
    val at = IntArray(2).also { view.getLocationInWindow(it) }
    val origin = IntArray(2).also { root.getLocationInWindow(it) }
    // Bounds arrive from JavaScript in density-independent units and are rounded to pixels.
    val slack = Math.ceil(root.resources.displayMetrics.density.toDouble()).toInt()
    return at[0] <= origin[0] + slack && at[1] <= origin[1] + slack &&
        at[0] + view.width >= origin[0] + root.width - slack && at[1] + view.height >= origin[1] + root.height - slack
  }
}
