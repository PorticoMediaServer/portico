package tv.getportico.portico.media

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.Choreographer
import android.view.View
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight native overlay View that renders `libass`-composited styled ASS/SSA subtitle
 * frames directly over the video `SurfaceView` (alongside `PorticoBitmapSubtitleView`).
 *
 * Resource, threading & scheduling guarantees:
 * - Runs a [Choreographer.FrameCallback] VSync loop ONLY while attached, active, and playing.
 * - Samples playback position on the UI thread (as required by ExoPlayer) and offloads JNI
 *   `libass` rasterization onto a dedicated single-thread [HandlerThread], so complex ASS/SSA
 *   typesetting never blocks UI VSync frames.
 * - Draws into a [Bitmap] that nothing else can still read. [onDraw] only records the front buffer:
 *   the system's render thread uploads its pixels later, and may read them again for as long as the
 *   recording is current. A buffer is therefore written again only after another one has been
 *   recorded in its place and that frame was handed over ([retireLocked]). Two buffers are enough
 *   when drawing keeps up; a third is made when it does not.
 * - Publishes the front buffer under [bufferLock] and calls [postInvalidate] ONLY when
 *   `libass` reports [PorticoLibassNative.RENDER_DRAWN] or transitions to empty.
 * - Never recycles a [Bitmap] while the worker is rasterizing into it; deterministically stops
 *   VSync, recycles the buffers, and calls [HandlerThread.quitSafely] on [clear] and
 *   [onDetachedFromWindow] so no threads or bitmap memory leak while the host player view remains
 *   mounted across playback close/open cycles.
 */
class PorticoLibassSubtitleView(context: Context) : View(context) {
  private data class RenderRequest(
    val controller: PorticoLibassController,
    val posMs: Long,
    val targetW: Int,
    val targetH: Int,
    val force: Boolean,
    val generation: Int,
  )

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val dstRect = Rect()

  private var controller: PorticoLibassController? = null
  private var positionProvider: (() -> Long)? = null
  private var playingProvider: (() -> Boolean)? = null
  @Volatile private var active = false

  private val bufferLock = Any()
  /** Every live buffer, at most [MAX_BUFFERS]. One that is none of the four below is free to draw into. */
  private val buffers = ArrayList<Bitmap>(MAX_BUFFERS)
  /** The latest finished frame, or null when there is nothing to show. */
  private var frontBitmap: Bitmap? = null
  /** The buffer in the view's current recording. */
  private var recordedBitmap: Bitmap? = null
  /** Buffers of earlier recordings that the system may not have finished with. */
  private val retiring = ArrayList<Bitmap>(1)
  /** The buffer the worker is drawing into. */
  private var renderingBitmap: Bitmap? = null
  /** The worker found no free buffer; the next one to be freed starts it again. */
  private var starved = false
  /** A forced request was dropped before it was drawn, so the next one takes its place. */
  private var redrawOwed = false
  private var pendingRequest: RenderRequest? = null
  private var renderGeneration = 0
  private var forceNextRender = true
  private var vsyncRunning = false

  private val workerScheduled = AtomicBoolean(false)
  private var renderThread: HandlerThread? = null
  private var renderHandler: Handler? = null

  private val choreographer: Choreographer?
    get() = try {
      Choreographer.getInstance()
    } catch (_: Throwable) {
      null
    }

  private val frameCallback = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      if (!vsyncRunning) return
      vsyncRunning = false
      enqueueCurrentFrame()
      if (shouldRunVsync()) {
        scheduleVsync()
      }
    }
  }

  private val workerDrainRunnable = Runnable { drainPendingRenders() }
  private val uiHandler = Handler(Looper.getMainLooper())
  /** `libass` compares frames itself, so new dialogue only needs an ordinary render. */
  private val contentChanged: () -> Unit = { requestRender(force = false) }

  init {
    visibility = GONE
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  /**
   * Binds this view to a [PorticoLibassController] and playback clock providers.
   * When [active] is `false` or [controller] is `null`, clears and frees the backing bitmaps.
   */
  fun bind(
    controller: PorticoLibassController?,
    active: Boolean,
    positionMs: (() -> Long)? = null,
    isPlaying: (() -> Boolean)? = null,
  ) {
    val controllerChanged = this.controller !== controller
    if (controllerChanged) this.controller?.removeRenderListener(contentChanged)
    this.controller = controller
    this.positionProvider = positionMs
    this.playingProvider = isPlaying
    this.active = active && controller != null && controller.isActive

    if (!this.active) {
      clear()
      return
    }
    controller?.addRenderListener(contentChanged)
    if (controllerChanged) {
      synchronized(bufferLock) {
        renderGeneration++
        frontBitmap = null
        pendingRequest = null
      }
      forceNextRender = true
    }
    if (visibility != VISIBLE) {
      visibility = VISIBLE
    }
    enqueueCurrentFrame()
    updateVsyncLoop()
  }

  /**
   * Renders the current position once, for a view that is not following the VSync. [force] draws
   * even a frame `libass` finds unchanged, which only a view that lost its picture needs.
   */
  fun requestRender(force: Boolean = true) {
    if (!active) return
    if (force) forceNextRender = true
    enqueueCurrentFrame()
    updateVsyncLoop()
  }

  /** Stops VSync, hides the view, recycles its backing [Bitmap]s, and tears down the render thread. */
  fun clear() {
    stopVsync()
    controller?.removeRenderListener(contentChanged)
    active = false
    forceNextRender = true
    shutdownRenderThread()
    if (visibility != GONE) {
      visibility = GONE
    }
    invalidate()
  }

  /** Visible for unit tests: whether the Choreographer loop is currently scheduled. */
  fun isVsyncScheduledForTest(): Boolean = vsyncRunning

  /** Visible for unit tests: whether any non-recycled backing bitmap is currently allocated. */
  fun hasBackingBitmapForTest(): Boolean = synchronized(bufferLock) {
    buffers.any { !it.isRecycled }
  }

  /** Visible for unit tests: how many backing bitmaps are allocated. */
  fun bufferCountForTest(): Int = synchronized(bufferLock) { buffers.size }

  /** Visible for unit tests: whether the background render thread is currently alive. */
  fun hasActiveRenderThreadForTest(): Boolean = synchronized(bufferLock) {
    renderThread?.isAlive == true
  }

  /** Visible for unit tests: waits until all queued worker tasks have finished. */
  fun awaitRenderIdleForTest(timeoutMs: Long = 5_000L): Boolean {
    val handler = synchronized(bufferLock) { renderHandler } ?: return true
    val latch = CountDownLatch(1)
    if (!handler.post { latch.countDown() }) {
      return true
    }
    return latch.await(timeoutMs, TimeUnit.MILLISECONDS)
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    if (w > 0 && h > 0 && active) {
      synchronized(bufferLock) {
        renderGeneration++
        frontBitmap = null
        pendingRequest = null
      }
      forceNextRender = true
      enqueueCurrentFrame()
      updateVsyncLoop()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (active) {
      controller?.addRenderListener(contentChanged)
      forceNextRender = true
      enqueueCurrentFrame()
      updateVsyncLoop()
    }
  }

  override fun onDetachedFromWindow() {
    stopVsync()
    controller?.removeRenderListener(contentChanged)
    forceNextRender = true
    shutdownRenderThread()
    super.onDetachedFromWindow()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    synchronized(bufferLock) {
      val front = frontBitmap?.takeIf { active && width > 0 && height > 0 && !it.isRecycled }
      val replaced = recordedBitmap
      recordedBitmap = front
      if (replaced != null && replaced !== front) retireLocked(replaced, canvas.isHardwareAccelerated)
      if (front == null) return
      dstRect.set(0, 0, width, height)
      canvas.drawBitmap(front, null, dstRect, paint)
    }
  }

  /**
   * [bitmap] is no longer in the view's recording. The frame before this one can still be on the
   * system's render thread. Handing this frame over waits for that one, and happens before the
   * main thread takes its next message, so the buffer is free by the time a message posted here
   * runs. A software canvas has already copied the pixels.
   */
  private fun retireLocked(bitmap: Bitmap, hardware: Boolean) {
    if (!hardware) {
      bufferFreedLocked()
      return
    }
    retiring.add(bitmap)
    uiHandler.post {
      synchronized(bufferLock) {
        retiring.remove(bitmap)
        bufferFreedLocked()
      }
    }
  }

  private fun bufferFreedLocked() {
    if (!starved) return
    starved = false
    if (pendingRequest != null && active) renderHandler?.let { scheduleDrain(it) }
  }

  private fun shouldRunVsync(): Boolean {
    val ctrl = controller ?: return false
    return isAttachedToWindow && active && ctrl.isActive && (playingProvider?.invoke() == true)
  }

  private fun updateVsyncLoop() {
    if (shouldRunVsync()) {
      scheduleVsync()
    } else {
      stopVsync()
    }
  }

  private fun scheduleVsync() {
    if (vsyncRunning) return
    val ch = choreographer ?: return
    vsyncRunning = true
    ch.postFrameCallback(frameCallback)
  }

  private fun stopVsync() {
    if (!vsyncRunning) return
    vsyncRunning = false
    choreographer?.removeFrameCallback(frameCallback)
  }

  private fun ensureRenderHandlerLocked(): Handler? {
    val existing = renderHandler
    if (existing != null && renderThread?.isAlive == true) {
      return existing
    }
    val thread = HandlerThread("portico-libass-render")
    thread.start()
    val handler = Handler(thread.looper)
    renderThread = thread
    renderHandler = handler
    return handler
  }

  private fun shutdownRenderThread() {
    val threadToQuit: HandlerThread?
    synchronized(bufferLock) {
      renderGeneration++
      pendingRequest = null
      frontBitmap = null
      recordedBitmap = null
      retiring.clear()
      starved = false
      // The worker recycles the buffer it is drawing into when it finds it is no longer one of
      // the view's, so a bind() on a fresh render thread never shares it.
      for (bitmap in buffers) if (bitmap !== renderingBitmap) bitmap.recycle()
      buffers.clear()
      renderingBitmap = null
      threadToQuit = renderThread
      renderThread = null
      renderHandler = null
    }
    threadToQuit?.quitSafely()
  }

  private fun enqueueCurrentFrame() {
    val ctrl = controller
    if (!active || ctrl == null || !ctrl.isActive || !ctrl.hasContent) {
      val hadFrame = synchronized(bufferLock) {
        val prev = frontBitmap != null
        frontBitmap = null
        pendingRequest = null
        prev
      }
      // What comes back may be the same picture, which this view no longer shows.
      forceNextRender = true
      if (hadFrame) invalidate()
      return
    }
    val viewW = width
    val viewH = height
    if (viewW <= 0 || viewH <= 0) return

    val (bmpW, bmpH) = computeBackingSize(viewW, viewH)
    if (bmpW <= 0 || bmpH <= 0) return

    // Sample playback position on the UI thread (ExoPlayer must only be read on its app looper).
    val posMs = (positionProvider?.invoke() ?: 0L).coerceAtLeast(0L)
    val force = forceNextRender
    forceNextRender = false

    val handler: Handler?
    synchronized(bufferLock) {
      val mergedForce = force || redrawOwed || (pendingRequest?.force == true)
      redrawOwed = false
      pendingRequest = RenderRequest(
          controller = ctrl,
          posMs = posMs,
          targetW = bmpW,
          targetH = bmpH,
          force = mergedForce,
          generation = renderGeneration,
      )
      handler = ensureRenderHandlerLocked()
    }
    if (handler != null) scheduleDrain(handler)
  }

  private fun scheduleDrain(handler: Handler) {
    if (!workerScheduled.compareAndSet(false, true)) return
    if (!handler.post(workerDrainRunnable)) workerScheduled.set(false)
  }

  private fun drainPendingRenders() {
    try {
      while (true) {
        val req = synchronized(bufferLock) {
          val next = pendingRequest
          pendingRequest = null
          next
        } ?: break

        val stale = synchronized(bufferLock) {
          (!active || req.generation != renderGeneration || !req.controller.hasContent).also { if (it && req.force) redrawOwed = true }
        }
        if (stale) continue

        val target = acquireBuffer(req)
        if (target == null) {
          if (synchronized(bufferLock) { starved }) break
          continue
        }
        val result = req.controller.renderFrame(req.posMs, target, forceRender = req.force)
        var shouldInvalidate = false
        synchronized(bufferLock) {
          if (target !in buffers) {
            // The view let go of its buffers while this one was being drawn into.
            target.recycle()
            return@synchronized
          }
          renderingBitmap = null
          if (!active || req.generation != renderGeneration) return@synchronized
          when (result) {
            PorticoLibassNative.RENDER_DRAWN -> {
              frontBitmap = target
              shouldInvalidate = true
            }
            // Keep the current front buffer, with no redraw.
            PorticoLibassNative.RENDER_UNCHANGED -> {}
            else -> {
              shouldInvalidate = frontBitmap != null
              frontBitmap = null
              // Nothing is shown now, and `libass` does not know it: a frame it finds unchanged
              // would otherwise stay missing.
              if (result != PorticoLibassNative.RENDER_EMPTY) redrawOwed = true
            }
          }
        }
        if (shouldInvalidate) {
          postInvalidate()
        }
      }
    } finally {
      workerScheduled.set(false)
      val again = synchronized(bufferLock) {
        if (pendingRequest != null && active && !starved) renderHandler else null
      }
      if (again != null) scheduleDrain(again)
    }
  }

  /**
   * A buffer of the size [request] asks for that nothing reads, on the worker thread. Null when the
   * request is out of date or memory is short, and also when every buffer is still in use: the
   * request then waits, unless a newer one has replaced it, and [starved] is set.
   */
  private fun acquireBuffer(request: RenderRequest): Bitmap? {
    synchronized(bufferLock) {
      if (!active || request.generation != renderGeneration) return null
      val waiting = buffers.iterator()
      while (waiting.hasNext()) {
        val bitmap = waiting.next()
        if (bitmap === frontBitmap || bitmap === recordedBitmap || bitmap in retiring) continue
        if (bitmap.width == request.targetW && bitmap.height == request.targetH) {
          renderingBitmap = bitmap
          return bitmap
        }
        waiting.remove()
        bitmap.recycle()
      }
      if (buffers.size >= MAX_BUFFERS) {
        starved = true
        val newer = pendingRequest
        pendingRequest = newer?.copy(force = newer.force || request.force) ?: request
        return null
      }
    }
    val created = try {
      Bitmap.createBitmap(request.targetW, request.targetH, Bitmap.Config.ARGB_8888)
    } catch (_: OutOfMemoryError) {
      synchronized(bufferLock) { if (request.force) redrawOwed = true }
      return null
    }
    synchronized(bufferLock) {
      if (active && request.generation == renderGeneration) {
        buffers.add(created)
        renderingBitmap = created
        return created
      }
    }
    created.recycle()
    return null
  }

  companion object {
    private const val MAX_BUFFERS = 3
    private const val MAX_BACKING_WIDTH = 1920
    private const val MAX_BACKING_HEIGHT = 1080

    /** Cap backing bitmap dimensions to 1080p while preserving aspect ratio to bound memory on 4K TVs. */
    fun computeBackingSize(viewWidth: Int, viewHeight: Int): Pair<Int, Int> {
      if (viewWidth <= 0 || viewHeight <= 0) return 0 to 0
      if (viewWidth <= MAX_BACKING_WIDTH && viewHeight <= MAX_BACKING_HEIGHT) {
        return viewWidth to viewHeight
      }
      val scale = minOf(
          MAX_BACKING_WIDTH.toFloat() / viewWidth.toFloat(),
          MAX_BACKING_HEIGHT.toFloat() / viewHeight.toFloat(),
      )
      val w = Math.round(viewWidth * scale).coerceAtLeast(1)
      val h = Math.round(viewHeight * scale).coerceAtLeast(1)
      return w to h
    }
  }
}
