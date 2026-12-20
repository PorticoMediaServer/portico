package tv.getportico.portico.native

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.view.View
import androidx.media3.common.text.Cue

/**
 * Lightweight native overlay View that renders Media3 bitmap subtitle cues (PGS, VobSub, DVB)
 * directly over the video [android.view.SurfaceView] while leaving plain text cues untouched.
 */
internal class PorticoBitmapSubtitleView(context: Context) : View(context) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val dst = Rect()
  private var cues: List<Cue> = emptyList()
  private var bottomInsetPx: Int = 0

  init {
    visibility = GONE
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  fun setCues(next: List<Cue>) {
    val filtered = PorticoMedia3BitmapSubtitles.filterBitmapCues(next)
    if (filtered == cues) return
    cues = filtered
    visibility = if (filtered.isEmpty()) GONE else VISIBLE
    invalidate()
  }

  fun clear() {
    if (cues.isEmpty() && visibility == GONE) return
    cues = emptyList()
    visibility = GONE
    invalidate()
  }

  fun setBottomInsetPx(insetPx: Int) {
    val next = insetPx.coerceAtLeast(0)
    if (bottomInsetPx == next) return
    bottomInsetPx = next
    if (cues.isNotEmpty()) invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val list = cues
    if (list.isEmpty() || width <= 0 || height <= 0) return
    for (cue in list) {
      val bitmap = cue.bitmap ?: continue
      if (bitmap.isRecycled || bitmap.width <= 0 || bitmap.height <= 0) continue
      val rect = PorticoMedia3BitmapSubtitles.computeCueRect(
          containerWidth = width,
          containerHeight = height,
          bitmapWidth = bitmap.width,
          bitmapHeightPx = bitmap.height,
          position = cue.position,
          positionAnchor = cue.positionAnchor,
          line = cue.line,
          lineType = cue.lineType,
          lineAnchor = cue.lineAnchor,
          size = cue.size,
          cueBitmapHeight = cue.bitmapHeight,
          bottomInsetPx = bottomInsetPx,
      ) ?: continue
      dst.set(rect.left, rect.top, rect.right, rect.bottom)
      canvas.drawBitmap(bitmap, null, dst, paint)
    }
  }
}
