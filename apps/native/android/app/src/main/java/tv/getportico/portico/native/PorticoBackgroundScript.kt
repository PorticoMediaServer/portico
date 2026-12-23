package tv.getportico.portico.native

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext

/**
 * Lets JavaScript finish what music needs of it while the app is out of sight.
 *
 * JavaScript owns the queue: when a track ends it asks the server for the next one. React Native
 * stops its timers while no activity is resumed unless a headless task is running, and its `fetch`
 * settles through a timer, so without a task the next track is only asked for when the viewer
 * comes back. The processor may also sleep between two tracks, when nothing plays to keep it awake.
 *
 * The task is [TASK], registered in JavaScript as one that never ends by itself; it is ended here.
 * Main thread only.
 */
internal class PorticoBackgroundScript(private val context: ReactApplicationContext) {
  private val main = Handler(Looper.getMainLooper())
  private var task: Int? = null
  private var playing = false
  private var until = 0L
  private val lock by lazy {
    (context.getSystemService(Context.POWER_SERVICE) as? PowerManager)
        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Portico:next-track")?.apply { setReferenceCounted(false) }
  }
  private val expire = Runnable { settle() }

  /** Whether sound is coming out: all the while JavaScript reports the place to the server, and for [GRACE_MS] afterwards. */
  fun playing(now: Boolean) {
    if (now == playing) return
    playing = now
    if (now) settle() else needed()
  }

  /** JavaScript has something to do now, such as opening the next track. */
  fun needed() {
    until = SystemClock.elapsedRealtime() + GRACE_MS
    // While something plays the player keeps the processor awake itself.
    if (!playing && !PorticoAppVisibility.visible) lock?.acquire(GRACE_MS)
    settle()
  }

  fun visibilityChanged() = settle()

  fun stop() {
    playing = false
    until = 0
    settle()
  }

  private fun settle() {
    main.removeCallbacks(expire)
    val left = until - SystemClock.elapsedRealtime()
    if ((playing || left > 0) && !PorticoAppVisibility.visible) {
      start()
      if (playing) release() else main.postDelayed(expire, left)
    } else {
      end()
      release()
    }
  }

  private fun start() {
    if (task != null || !context.hasActiveReactInstance()) return
    task = try {
      HeadlessJsTaskContext.getInstance(context).startTask(HeadlessJsTaskConfig(TASK, Arguments.createMap(), 0, true))
    } catch (_: RuntimeException) { null }
  }

  private fun end() {
    val running = task ?: return
    task = null
    val tasks = HeadlessJsTaskContext.getInstance(context)
    if (tasks.isTaskRunning(running)) tasks.finishTask(running)
  }

  private fun release() { lock?.let { if (it.isHeld) it.release() } }

  companion object {
    const val TASK = "PorticoBackgroundPlayback"
    /** Long enough to be given the next track over a slow connection. */
    const val GRACE_MS = 30_000L
  }
}
