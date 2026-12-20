package tv.getportico.portico.media

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Handler
import android.os.HandlerThread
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
 *   `libass` rasterization onto a dedicated single-thread [HandlerThread] using double-buffered
 *   [Bitmap]s so complex ASS/SSA typesetting never blocks UI VSync frames.
 * - Atomically swaps front/back buffers under [bufferLock] and calls [postInvalidate] ONLY when
 *   `libass` reports [PorticoLibassNative.RENDER_DRAWN] or transitions to empty.
 * - Never recycles a [Bitmap] while it is being drawn by [onDraw] or rasterized by the worker;
 *   deterministically stops VSync, recycles both buffers, and calls [HandlerThread.quitSafely]
 *   on [onDetachedFromWindow] so no native or bitmap memory leaks across source swaps or release.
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
  private var frontBitmap: Bitmap? = null
  private var backBitmap: Bitmap? = null
  private var frontHasFrame = false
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
    this.controller = controller
    this.positionProvider = positionMs
    this.playingProvider = isPlaying
    this.active = active && controller != null && controller.isActive

    if (!this.active) {
      clear()
      return
    }
    if (controllerChanged) {
      synchronized(bufferLock) {
        renderGeneration++
        frontHasFrame = false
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

  /** Forces an immediate single-shot render (e.g. after seek, pause, track load, or offset change). */
  fun requestRender(force: Boolean = true) {
    if (!active) return
    if (force) forceNextRender = true
    enqueueCurrentFrame()
    updateVsyncLoop()
  }

  /** Stops the Choreographer VSync loop, hides the view, and recycles both backing [Bitmap]s safely. */
  fun clear() {
    stopVsync()
    active = false
    forceNextRender = true
    val handlerToClean: Handler?
    synchronized(bufferLock) {
      renderGeneration++
      pendingRequest = null
      frontHasFrame = false
      recycleFrontLocked()
      handlerToClean = renderHandler
      if (handlerToClean == null) {
        recycleBackLocked()
      }
    }
    handlerToClean?.post {
      synchronized(bufferLock) {
        if (!active) {
          recycleBackLocked()
        }
      }
    }
    if (visibility != GONE) {
      visibility = GONE
    }
    invalidate()
  }

  /** Visible for unit tests: whether the Choreographer loop is currently scheduled. */
  fun isVsyncScheduledForTest(): Boolean = vsyncRunning

  /** Visible for unit tests: whether any non-recycled backing bitmap is currently allocated. */
  fun hasBackingBitmapForTest(): Boolean = synchronized(bufferLock) {
    (frontBitmap?.let { !it.isRecycled } == true) || (backBitmap?.let { !it.isRecycled } == true)
  }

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
        frontHasFrame = false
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
      forceNextRender = true
      enqueueCurrentFrame()
      updateVsyncLoop()
    }
  }

  override fun onDetachedFromWindow() {
    stopVsync()
    forceNextRender = true
    shutdownRenderThread()
    super.onDetachedFromWindow()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (!active || width <= 0 || height <= 0) return
    synchronized(bufferLock) {
      val bmp = frontBitmap ?: return
      if (!frontHasFrame || bmp.isRecycled) return
      dstRect.set(0, 0, width, height)
      canvas.drawBitmap(bmp, null, dstRect, paint)
    }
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
    val handlerToClean: Handler?
    synchronized(bufferLock) {
      renderGeneration++
      pendingRequest = null
      frontHasFrame = false
      recycleFrontLocked()
      threadToQuit = renderThread
      handlerToClean = renderHandler
      renderThread = null
      renderHandler = null
      if (handlerToClean == null) {
        recycleBackLocked()
      }
    }
    if (handlerToClean != null && threadToQuit != null) {
      // Recycle the worker-owned back buffer on the worker thread after any in-flight JNI render
      // completes, then quitSafely so zero threads or bitmaps leak and JNI never touches freed memory.
      val posted = handlerToClean.post {
        synchronized(bufferLock) {
          if (renderThread == null) {
            recycleBackLocked()
          }
        }
      }
      if (!posted) {
        synchronized(bufferLock) {
          if (renderThread == null) {
            recycleBackLocked()
          }
        }
      }
      threadToQuit.quitSafely()
    }
  }

  private fun enqueueCurrentFrame() {
    val ctrl = controller
    if (!active || ctrl == null || !ctrl.isActive || !ctrl.hasContent) {
      val hadFrame = synchronized(bufferLock) {
        val prev = frontHasFrame
        frontHasFrame = false
        pendingRequest = null
        prev
      }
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
      val mergedForce = force || (pendingRequest?.force == true)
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
    if (handler != null && workerScheduled.compareAndSet(false, true)) {
      if (!handler.post(workerDrainRunnable)) {
        workerScheduled.set(false)
      }
    }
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
          !active || req.generation != renderGeneration || !req.controller.isActive || !req.controller.hasContent
        }
        if (stale) continue

        val backState = ensureBackBitmap(req.targetW, req.targetH) ?: continue
        val backBmp = backState.first
        val newlyAllocated = backState.second
        val effectiveForce = req.force || newlyAllocated

        val result = req.controller.renderFrame(req.posMs, backBmp, forceRender = effectiveForce)
        var shouldInvalidate = false
        synchronized(bufferLock) {
          if (!active || req.generation != renderGeneration) {
            return@synchronized
          }
          when (result) {
            PorticoLibassNative.RENDER_DRAWN -> {
              // Swap front and back buffers atomically; onDraw holds bufferLock while reading
              // frontBitmap, so the old front buffer is guaranteed idle for the next worker frame.
              val previousFront = frontBitmap
              frontBitmap = backBmp
              backBitmap = previousFront
              frontHasFrame = true
              shouldInvalidate = true
            }
            PorticoLibassNative.RENDER_EMPTY -> {
              if (frontHasFrame) {
                frontHasFrame = false
                shouldInvalidate = true
              }
            }
            PorticoLibassNative.RENDER_UNCHANGED -> {
              // Keep the current frontBitmap intact with zero swaps or redraws.
            }
            else -> {
              if (frontHasFrame) {
                frontHasFrame = false
                shouldInvalidate = true
              }
            }
          }
        }
        if (shouldInvalidate) {
          postInvalidate()
        }
      }
    } finally {
      workerScheduled.set(false)
      val hasMoreAndHandler = synchronized(bufferLock) {
        if (pendingRequest != null && active) renderHandler else null
      }
      if (hasMoreAndHandler != null && workerScheduled.compareAndSet(false, true)) {
        if (!hasMoreAndHandler.post(workerDrainRunnable)) {
          workerScheduled.set(false)
        }
      }
    }
  }

  /** Ensures [backBitmap] exists with [targetW]x[targetH] on the worker thread. */
  private fun ensureBackBitmap(targetW: Int, targetH: Int): Pair<Bitmap, Boolean>? {
    val existing = synchronized(bufferLock) { backBitmap }
    if (existing != null && !existing.isRecycled && existing.width == targetW && existing.height == targetH) {
      return existing to false
    }
    if (existing != null && !existing.isRecycled) {
      synchronized(bufferLock) {
        if (backBitmap === existing) backBitmap = null
      }
      existing.recycle()
    }
    val created = try {
      Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
    } catch (_: OutOfMemoryError) {
      return null
    }
    synchronized(bufferLock) {
      backBitmap = created
    }
    return created to true
  }

  private fun recycleFrontLocked() {
    val existing = frontBitmap
    frontBitmap = null
    if (existing != null && !existing.isRecycled) {
      existing.recycle()
    }
  }

  private fun recycleBackLocked() {
    val existing = backBitmap
    backBitmap = null
    if (existing != null && !existing.isRecycled) {
      existing.recycle()
    }
  }

  companion object {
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
