package tv.getportico.portico.media

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.view.Choreographer
import android.view.View

/**
 * Lightweight native overlay View that renders `libass`-composited styled ASS/SSA subtitle
 * frames directly over the video `SurfaceView` (alongside `PorticoBitmapSubtitleView`).
 *
 * Resource & scheduling guarantees:
 * - Runs a [Choreographer.FrameCallback] VSync loop ONLY while attached, active, and playing.
 * - Performs single-shot renders on seek, pause, offset change, track load, and layout resize.
 * - Skips redundant redraws when `libass` reports [PorticoLibassNative.RENDER_UNCHANGED].
 * - Deterministically stops VSync and recycles its backing [Bitmap] on [clear], detach, or
 *   track deactivation so no native or bitmap memory leaks across source swaps or release.
 */
class PorticoLibassSubtitleView(context: Context) : View(context) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val dstRect = Rect()

  private var controller: PorticoLibassController? = null
  private var positionProvider: (() -> Long)? = null
  private var playingProvider: (() -> Boolean)? = null
  private var active = false

  private var frameBitmap: Bitmap? = null
  private var hasDrawnFrame = false
  private var forceNextRender = true
  private var vsyncRunning = false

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
      renderCurrentFrame()
      if (shouldRunVsync()) {
        scheduleVsync()
      }
    }
  }

  init {
    visibility = GONE
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  /**
   * Binds this view to a [PorticoLibassController] and playback clock providers.
   * When [active] is `false` or [controller] is `null`, clears and frees the backing bitmap.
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
      forceNextRender = true
    }
    if (visibility != VISIBLE) {
      visibility = VISIBLE
    }
    renderCurrentFrame()
    updateVsyncLoop()
  }

  /** Forces an immediate single-shot render (e.g. after seek, pause, track load, or offset change). */
  fun requestRender(force: Boolean = true) {
    if (!active) return
    if (force) forceNextRender = true
    renderCurrentFrame()
    updateVsyncLoop()
  }

  /** Stops the Choreographer VSync loop, hides the view, and recycles the backing [Bitmap]. */
  fun clear() {
    stopVsync()
    active = false
    hasDrawnFrame = false
    forceNextRender = true
    recycleBitmap()
    if (visibility != GONE) {
      visibility = GONE
    }
    invalidate()
  }

  /** Visible for unit tests: whether the Choreographer loop is currently scheduled. */
  fun isVsyncScheduledForTest(): Boolean = vsyncRunning

  /** Visible for unit tests: whether a non-recycled backing bitmap is currently allocated. */
  fun hasBackingBitmapForTest(): Boolean = frameBitmap?.let { !it.isRecycled } == true

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    if (w > 0 && h > 0 && active) {
      forceNextRender = true
      renderCurrentFrame()
      updateVsyncLoop()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (active) {
      forceNextRender = true
      renderCurrentFrame()
      updateVsyncLoop()
    }
  }

  override fun onDetachedFromWindow() {
    stopVsync()
    recycleBitmap()
    hasDrawnFrame = false
    forceNextRender = true
    super.onDetachedFromWindow()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val bmp = frameBitmap ?: return
    if (!active || !hasDrawnFrame || bmp.isRecycled || width <= 0 || height <= 0) return
    dstRect.set(0, 0, width, height)
    canvas.drawBitmap(bmp, null, dstRect, paint)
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

  private fun renderCurrentFrame() {
    val ctrl = controller
    if (!active || ctrl == null || !ctrl.isActive || !ctrl.hasContent) {
      if (hasDrawnFrame) {
        hasDrawnFrame = false
        invalidate()
      }
      return
    }
    val viewW = width
    val viewH = height
    if (viewW <= 0 || viewH <= 0) return

    val (bmpW, bmpH) = computeBackingSize(viewW, viewH)
    val bmp = ensureBitmap(bmpW, bmpH) ?: return
    val posMs = (positionProvider?.invoke() ?: 0L).coerceAtLeast(0L)
    val force = forceNextRender
    forceNextRender = false

    when (ctrl.renderFrame(posMs, bmp, forceRender = force)) {
      PorticoLibassNative.RENDER_DRAWN -> {
        hasDrawnFrame = true
        if (visibility != VISIBLE) visibility = VISIBLE
        invalidate()
      }
      PorticoLibassNative.RENDER_EMPTY -> {
        if (hasDrawnFrame) {
          hasDrawnFrame = false
          invalidate()
        }
      }
      PorticoLibassNative.RENDER_UNCHANGED -> {
        // Zero redundant redraws when libass reports no subtitle change.
      }
      else -> {
        if (hasDrawnFrame) {
          hasDrawnFrame = false
          invalidate()
        }
      }
    }
  }

  private fun ensureBitmap(targetW: Int, targetH: Int): Bitmap? {
    val existing = frameBitmap
    if (existing != null && !existing.isRecycled && existing.width == targetW && existing.height == targetH) {
      return existing
    }
    recycleBitmap()
    return try {
      val created = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
      frameBitmap = created
      forceNextRender = true
      created
    } catch (_: OutOfMemoryError) {
      null
    }
  }

  private fun recycleBitmap() {
    val existing = frameBitmap
    frameBitmap = null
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
