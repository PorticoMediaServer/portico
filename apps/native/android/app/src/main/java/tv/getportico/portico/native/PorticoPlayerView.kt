package tv.getportico.portico.native

import android.app.Activity
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.Rational
import android.util.TypedValue
import android.view.Gravity
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.media3.common.VideoSize
import androidx.media3.exoplayer.ExoPlayer
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp
import tv.getportico.portico.TelevisionDisplay
import tv.getportico.portico.media.PorticoLibassSubtitleView

/**
 * Keeps styled subtitles clear of controls that cover the foot of the picture by [insetPx].
 *
 * libass draws one whole frame: a line of dialogue at the foot, a translation at the top and a sign
 * in the middle are one bitmap, so no line can be moved by itself, and moving the frame would push
 * the top ones off the picture. The frame is drawn smaller from its top centre instead, which keeps
 * every line on screen and in its place among the others. It is a view transform, so libass does
 * not draw the frame again each time the controls come and go.
 */
internal fun liftStyledSubtitles(view: View, width: Int, height: Int, insetPx: Int) {
  val scale = if (height > 0) ((height - insetPx).toFloat() / height).coerceIn(STYLED_SUBTITLE_MIN_SCALE, 1f) else 1f
  view.pivotX = width / 2f
  view.pivotY = 0f
  view.scaleX = scale
  view.scaleY = scale
}

/** Smaller than half size, dialogue is no longer readable from a sofa or on a phone. */
internal const val STYLED_SUBTITLE_MIN_SCALE = 0.5f

/**
 * The picture: a surface letterboxed inside its bounds, with the app-drawn subtitle line over
 * it. Used by the `PorticoPlayer` view and by the Picture in Picture window.
 */
internal class PorticoVideoStage(context: Context) : FrameLayout(context) {
  val surface = SurfaceView(context)
  private val bitmapSubtitle = PorticoBitmapSubtitleView(context)
  private val libassSubtitle = PorticoLibassSubtitleView(context)
  private val subtitle = TextView(context)
  private var subtitleBottomInset = 0f
  private var suppressStageRelayout = false
  private var lastSubtitleText = ""
  private var lastSubtitleItalic = false
  private var lastSubtitleTop = false
  private var lastSubtitleStyle: Map<*, *>? = null
  private var videoLeft = 0
  private var videoTop = 0
  private var videoW = 0
  private var videoH = 0
  /** The picture size the surface was last placed for. */
  private var placedSize = VideoSize.UNKNOWN
  private val suppliedSurface: () -> android.view.Surface? = { surface.holder.surface }
  private val binding = PorticoSurfaceBinding<ExoPlayer>(
    visible = { active ->
      // SurfaceView.setVisibility updates its own producer lifecycle and asks
      // Android to recompute the window's transparent region. Hiding only a
      // Fabric ancestor can leave these native descendants at their old bounds.
      surface.visibility = if (active) View.VISIBLE else View.GONE
      visibility = if (active) View.VISIBLE else View.GONE
      if (!active) {
        bitmapSubtitle.clear()
        libassSubtitle.clear()
        clearPlainTextSubtitle()
      }
    },
    detach = { player ->
      val controller = PorticoPlaybackController.shared
      if (controller?.displaySurface === suppliedSurface) controller.displaySurface = null
      player.clearVideoSurfaceView(surface)
    },
    attach = { player ->
      player.setVideoSurfaceView(surface)
      PorticoPlaybackController.shared?.displaySurface = suppliedSurface
    },
    compositionChanged = {
      // ViewRoot computes this region during layout. Request a traversal for
      // this producer transition, even if Fabric skipped hidden-child layout.
      parent?.requestTransparentRegion(this)
      invalidate()
    },
  )
  private val captioning = context.getSystemService(Context.CAPTIONING_SERVICE) as? android.view.accessibility.CaptioningManager
  private val captionsChanged = object : android.view.accessibility.CaptioningManager.CaptioningChangeListener() {
    override fun onFontScaleChanged(fontScale: Float) = place(PorticoPlaybackController.shared)
    override fun onUserStyleChanged(userStyle: android.view.accessibility.CaptioningManager.CaptionStyle) = place(PorticoPlaybackController.shared)
    override fun onEnabledChanged(enabled: Boolean) = place(PorticoPlaybackController.shared)
  }

  init {
    setBackgroundColor(Color.BLACK)
    addView(surface)
    addView(bitmapSubtitle)
    addView(libassSubtitle)
    subtitle.setTextColor(Color.WHITE)
    subtitle.setBackgroundColor(0xB3000000.toInt())
    subtitle.gravity = Gravity.CENTER
    subtitle.visibility = View.GONE
    subtitle.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    addView(subtitle)
  }

  /** Shows [player]'s picture here (or nothing). A surface belongs to one player at a time. */
  fun show(player: ExoPlayer?) = binding.show(player)

  fun setSubtitleBottomInset(value: Float) {
    val next = if (value.isFinite() && value > 0f) value else 0f
    if (subtitleBottomInset == next) return
    subtitleBottomInset = next
    place(PorticoPlaybackController.shared)
  }

  fun shows(player: ExoPlayer?): Boolean = binding.shows(player)

  private fun clearPlainTextSubtitle() {
    lastSubtitleText = ""
    lastSubtitleItalic = false
    lastSubtitleTop = false
    lastSubtitleStyle = null
    suppressStageRelayout = true
    try {
      if (subtitle.text.isNotEmpty()) subtitle.text = ""
      if (subtitle.visibility != View.GONE) subtitle.visibility = View.GONE
    } finally {
      suppressStageRelayout = false
    }
  }

  fun update(controller: PorticoPlaybackController?, active: Boolean) {
    val libassActive = active && controller?.libassSubtitleActive == true
    if (libassActive) {
      bitmapSubtitle.clear()
      clearPlainTextSubtitle()
      val wasLibassVisible = libassSubtitle.visibility == View.VISIBLE
      libassSubtitle.bind(
          controller = controller?.libass,
          active = true,
          positionMs = { controller?.libassPositionMs() ?: 0L },
          isPlaying = { controller?.isPlayingForSubtitles() == true },
      )
      if (!wasLibassVisible || libassSubtitle.width != videoW || libassSubtitle.height != videoH) {
        place(controller)
      }
      return
    }
    if (libassSubtitle.visibility == View.VISIBLE || libassSubtitle.hasBackingBitmapForTest()) {
      libassSubtitle.clear()
    }
    val bitmapCues = if (active) controller?.bitmapSubtitleCues ?: emptyList() else emptyList()
    val wasBitmapVisible = bitmapSubtitle.visibility == View.VISIBLE
    bitmapSubtitle.setCues(bitmapCues)
    val bitmapVisibleNow = bitmapSubtitle.visibility == View.VISIBLE
    if (bitmapVisibleNow && (!wasBitmapVisible || bitmapSubtitle.width != videoW || bitmapSubtitle.height != videoH)) {
      place(controller)
    }
    val cue = controller?.subtitleCue
    val text = if (active) cue?.text ?: "" else ""
    val italic = active && cue?.italic == true
    val top = active && cue?.top == true
    val style = controller?.subtitleStyle
    if (text == lastSubtitleText && italic == lastSubtitleItalic && top == lastSubtitleTop && style == lastSubtitleStyle) {
      return
    }
    lastSubtitleText = text
    lastSubtitleItalic = italic
    lastSubtitleTop = top
    lastSubtitleStyle = style
    // Plain-text cue updates lay out only the subtitle TextView instead of requesting a full
    // PorticoVideoStage / ViewRoot layout pass on every dialogue line.
    suppressStageRelayout = true
    try {
      subtitle.text = text
      subtitle.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
      if (subtitle.visibility == View.VISIBLE) {
        placeSubtitle(controller)
      }
    } finally {
      suppressStageRelayout = false
    }
  }

  /**
   * The picture has a new shape, or another title has the player. Nothing outside this view
   * changes with it, so no layout comes by itself: the surface is placed now, and a traversal is
   * asked for because the window's transparent region is only recomputed in one.
   */
  fun fit(controller: PorticoPlaybackController?) {
    if ((controller?.videoSize ?: VideoSize.UNKNOWN) == placedSize) return
    place(controller)
    requestLayout()
  }

  /** React Native lays this view out but not its children: they are placed here. */
  fun place(controller: PorticoPlaybackController?) {
    val width = width
    val height = height
    if (width <= 0 || height <= 0) return
    val size = controller?.videoSize ?: VideoSize.UNKNOWN
    placedSize = size
    val videoWidth = size.width * size.pixelWidthHeightRatio
    val videoHeight = size.height.toFloat()
    var w = width
    var h = height
    if (videoWidth > 0 && videoHeight > 0) {
      val aspect = videoWidth / videoHeight
      if (width.toFloat() / height > aspect) w = Math.round(height * aspect) else h = Math.round(width / aspect)
    }
    val left = (width - w) / 2
    val top = (height - h) / 2
    videoLeft = left
    videoTop = top
    videoW = w
    videoH = h
    surface.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    surface.layout(left, top, left + w, top + h)
    val density = resources.displayMetrics.density
    val letterboxBottom = Math.max(0, height - (top + h))
    val bitmapHudInset = if (subtitleBottomInset > 0f) Math.max(0, Math.round(subtitleBottomInset * density) - letterboxBottom) else 0
    bitmapSubtitle.setBottomInsetPx(bitmapHudInset)
    if (bitmapSubtitle.visibility == View.VISIBLE) {
      bitmapSubtitle.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
      bitmapSubtitle.layout(left, top, left + w, top + h)
    }
    liftStyledSubtitles(libassSubtitle, w, h, bitmapHudInset)
    if (libassSubtitle.visibility == View.VISIBLE) {
      libassSubtitle.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
      libassSubtitle.layout(left, top, left + w, top + h)
    }
    placeSubtitle(controller)
  }

  /** Measures and lays out only the plain-text subtitle TextView inside the cached video rect. */
  private fun placeSubtitle(controller: PorticoPlaybackController?) {
    if (subtitle.visibility != View.VISIBLE) return
    val stageW = width
    val stageH = height
    if (stageW <= 0 || stageH <= 0) return
    val w = if (videoW > 0) videoW else stageW
    val h = if (videoH > 0) videoH else stageH
    val left = if (videoW > 0) videoLeft else 0
    val top = if (videoH > 0) videoTop else 0
    val density = resources.displayMetrics.density
    val line = (w * 0.9f).toInt()
    // Portico's caption style (size and background) on top of the system's own caption settings.
    suppressStageRelayout = true
    try {
      PorticoPlaybackSupport.styleCaptionLine(subtitle, context, controller?.subtitleStyle, Math.max(12 * density, Math.min(40 * density, w * 0.035f)), controller?.subtitleCue?.italic == true)
      // The box is as wide as its words, never the whole line it may use.
      subtitle.measure(MeasureSpec.makeMeasureSpec(line, MeasureSpec.AT_MOST), MeasureSpec.makeMeasureSpec((h * 0.6f).toInt(), MeasureSpec.AT_MOST))
      val textWidth = subtitle.measuredWidth
      val textHeight = subtitle.measuredHeight
      val x = left + (w - textWidth) / 2
      val bottomInset = PorticoPlaybackSupport.captionBottomClearance(
        controller?.subtitleStyle, stageH, top, h, textHeight, density, subtitleBottomInset
      )
      val y = if (PorticoPlaybackSupport.captionAtTop(controller?.subtitleStyle, controller?.subtitleCue?.top == true)) top + (8 * density).toInt()
        else top + h - bottomInset - textHeight
      subtitle.layout(x, y, x + textWidth, y + textHeight)
      subtitle.invalidate()
    } finally {
      suppressStageRelayout = false
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = place(PorticoPlaybackController.shared)

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    captioning?.addCaptioningChangeListener(captionsChanged)
  }

  override fun onDetachedFromWindow() {
    captioning?.removeCaptioningChangeListener(captionsChanged)
    super.onDetachedFromWindow()
  }

  override fun requestLayout() {
    if (suppressStageRelayout) return
    super.requestLayout()
    // Native children still need a measure pass while the producer is active.
    // A pending subtitle/layout request must not relayout the retired stage.
    if (visibility == View.VISIBLE) post {
      if (isAttachedToWindow && visibility == View.VISIBLE) {
        measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
        layout(left, top, right, bottom)
      }
    }
  }
}

/** The native view `PorticoPlayer` (`lease`, `pictureInPictureRequest`). */
internal class PorticoPlayerView(private val reactContext: ThemedReactContext) : FrameLayout(reactContext) {
  private val stage = PorticoVideoStage(reactContext)
  private var lease = ""
  private var surfaceActive = true
  /** Settings › Device › Start Picture in Picture automatically; off, only the player's button starts it. */
  private var autoPictureInPicture = true
  private var request = 0
  /** The retained presentation binding this view was handed for its request. */
  private var pictureBinding: Map<String, Any?>? = null
  private var pictureServed = 0
  /** The controller this view's listeners are on; it is not always the shared one when the view leaves. */
  private var listening: PorticoPlaybackController? = null
  private var announced = ""
  private val refresh: () -> Unit = { attach() }
  private val replaced: () -> Unit = { listen(); attach() }
  private val refreshSubtitles: () -> Unit = { updateSubtitles() }

  init { addView(stage, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)) }

  fun setLease(value: String?) {
    lease = value ?: ""
    attach()
  }

  fun setSurfaceActive(value: Boolean) {
    if (surfaceActive == value) return
    surfaceActive = value
    attach()
  }

  /** A change applies to the video playing now: the activity's automatic entry is set again at once. */
  fun setAutoPictureInPicture(value: Boolean) {
    if (autoPictureInPicture == value) return
    autoPictureInPicture = value
    attach()
  }

  fun setSubtitleBottomInset(value: Float) = stage.setSubtitleBottomInset(value)

  fun snapshotTarget(expected: Map<String, Any?>): PorticoSnapshotTarget? {
    val controller = PorticoPlaybackController.shared ?: return null
    val token = controller.snapshotIdentity(expected) ?: return null
    val picture = stage.surface
    fun current() = PorticoPlaybackController.shared === controller && isAttachedToWindow && isShown &&
        surfaceActive && owns(controller) && expected["lease"] == lease && !PorticoPictureInPicture.active && stage.shows(controller.player) &&
        controller.displaySurface?.invoke() === picture.holder.surface && controller.snapshotIdentity(expected) == token
    return if (current()) PorticoSnapshotTarget(picture, ::current) else null
  }

  /** A new retained presentation means any earlier request no longer speaks for the picture. */
  fun setPictureInPictureBinding(value: Map<String, Any?>?) {
    if (value == pictureBinding) return
    pictureBinding = value
    PorticoPictureInPicture.retire(lease, this)
    flushPictureInPicture()
  }

  /** A change of this number is the viewer asking for Picture in Picture (or to leave it). */
  fun setPictureInPictureRequest(value: Int) {
    if (value == request) return
    request = value
    flushPictureInPicture()
  }

  /**
   * Props arrive as one batch, in no guaranteed order: the request is served on the
   * next turn, when it holds the binding the batch actually delivered, and only
   * when that binding is the controller's own live binding. Never enters the OS
   * unbound, and never twice for one request.
   */
  private fun flushPictureInPicture() {
    post {
      val value = request
      if (value == pictureServed || !isAttachedToWindow) return@post
      val controller = PorticoPlaybackController.shared
      val attempt = PorticoPictureInPicture.Attempt(lease, pictureBinding, value, this)
      if (controller == null || !owns(controller)) { pictureServed = value; PorticoPictureInPicture.answer(controller, attempt, "unavailable"); return@post }
      val binding = pictureBinding
      val live = controller.binding
      if (binding == null || live == null || !PorticoSnapshotBinding.matches(binding, live)) {
        pictureServed = value
        PorticoPictureInPicture.answer(controller, attempt, "unavailable")
        return@post
      }
      pictureServed = value
      PorticoPictureInPicture.toggle(reactContext.currentActivity, controller, attempt)
    }
  }

  private fun owns(controller: PorticoPlaybackController) = lease.isNotEmpty() && lease == controller.lease

  /**
   * A view can be in its window before the player's module has made the controller (the first
   * playback after a launch), and can outlive one (JavaScript reloaded). It follows whichever is
   * shared for as long as it is in a window.
   */
  private fun listen() {
    val next = if (isAttachedToWindow) PorticoPlaybackController.shared else null
    if (listening === next) return
    listening?.let {
      it.attachmentListeners.remove(refresh)
      it.subtitleListeners.remove(refreshSubtitles)
      it.videoSizeListeners.remove(refresh)
    }
    listening = next
    next?.let {
      it.attachmentListeners.add(refresh)
      it.subtitleListeners.add(refreshSubtitles)
      it.videoSizeListeners.add(refresh)
    }
  }

  private fun attach() {
    listen()
    val controller = PorticoPlaybackController.shared
    val mine = controller != null && isAttachedToWindow && owns(controller)
    val showing = mine && surfaceActive && !PorticoPictureInPicture.active
    // While the Picture in Picture window has the picture, this view shows nothing.
    stage.show(if (showing) controller?.player else null)
    if (showing) stage.fit(controller)
    stage.update(controller, showing)
    updateWindow()
    PorticoPictureInPicture.playerView(reactContext.currentActivity, controller, mine && surfaceActive, autoPictureInPicture)
    // A device without Picture in Picture (every television) says so once per playback, so the
    // shared player never offers the button there.
    if (mine && announced != lease && reactContext.currentActivity != null) {
      announced = lease
      PorticoPictureInPicture.announce(reactContext.currentActivity, controller!!)
    }
  }

  private fun updateWindow() {
    val controller = PorticoPlaybackController.shared
    val mine = controller != null && isAttachedToWindow && owns(controller)
    val activity = reactContext.currentActivity
    val filling = mine && surfaceActive && !TelevisionDisplay.isTelevision && !PorticoPictureInPicture.active &&
        activity != null && PorticoWatchWindow.fills(this, activity.window.decorView)
    PorticoWatchWindow.update(this, activity, awake = mine && controller?.paused == false && controller.hasPicture, filling = filling)
  }

  private fun updateSubtitles() {
    val controller = PorticoPlaybackController.shared
    val mine = controller != null && isAttachedToWindow && owns(controller)
    val showing = mine && surfaceActive && !PorticoPictureInPicture.active
    stage.update(controller, showing)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    PorticoPlaybackController.sharedListeners.add(replaced)
    attach()
  }

  override fun onDetachedFromWindow() {
    val controller = PorticoPlaybackController.shared
    PorticoPlaybackController.sharedListeners.remove(replaced)
    listening?.let {
      it.attachmentListeners.remove(refresh)
      it.subtitleListeners.remove(refreshSubtitles)
      it.videoSizeListeners.remove(refresh)
    }
    listening = null
    stage.show(null)
    PorticoWatchWindow.update(this, reactContext.currentActivity, awake = false, filling = false)
    // This view no longer speaks for any request it made.
    PorticoPictureInPicture.retire(lease, this)
    PorticoPictureInPicture.playerView(reactContext.currentActivity, controller, false)
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    stage.measure(MeasureSpec.makeMeasureSpec(right - left, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(bottom - top, MeasureSpec.EXACTLY))
    stage.layout(0, 0, right - left, bottom - top)
    updateWindow()
  }
}

class PorticoPlayerManager : SimpleViewManager<FrameLayout>() {
  override fun getName(): String = "PorticoPlayer"

  override fun createViewInstance(context: ThemedReactContext): FrameLayout = PorticoPlayerView(context)

  @ReactProp(name = "lease")
  fun setLease(view: FrameLayout, lease: String?) = (view as PorticoPlayerView).setLease(lease)

  @ReactProp(name = "surfaceActive", defaultBoolean = true)
  fun setSurfaceActive(view: FrameLayout, active: Boolean) = (view as PorticoPlayerView).setSurfaceActive(active)

  @ReactProp(name = "pictureInPictureRequest", defaultInt = 0)
  fun setPictureInPictureRequest(view: FrameLayout, request: Int) = (view as PorticoPlayerView).setPictureInPictureRequest(request)

  @ReactProp(name = "pictureInPictureBinding")
  fun setPictureInPictureBinding(view: FrameLayout, binding: ReadableMap?) = (view as PorticoPlayerView).setPictureInPictureBinding(binding?.toHashMap())

  @ReactProp(name = "autoPictureInPicture", defaultBoolean = true)
  fun setAutoPictureInPicture(view: FrameLayout, automatic: Boolean) = (view as PorticoPlayerView).setAutoPictureInPicture(automatic)

  @ReactProp(name = "subtitleBottomInset", defaultFloat = 0f)
  fun setSubtitleBottomInset(view: FrameLayout, inset: Float) = (view as PorticoPlayerView).setSubtitleBottomInset(inset)
}

/**
 * Picture in Picture on phones and tablets. Android shrinks the whole activity into the small
 * window, so while it is there the picture is drawn in a stage laid over everything else: the
 * window shows the film and its subtitles, whatever screen is underneath. The states reported
 * are the Apple ones (`started`, `restore`, `stopped`, `unavailable`).
 */
internal object PorticoPictureInPicture {
  /** The request a state belongs to, frozen when it was served: lease, retained
   * binding, request id and the view that asked. A late answer keeps this one. */
  data class Attempt(val lease: String, val binding: Map<String, Any?>?, val requestId: Int, val view: View?)
  var active = false
    private set
  private var overlay: PorticoVideoStage? = null
  private var eligible = false
  private var held: Attempt? = null
  /** The player [refresh] was added to, which is not always the current one when the window closes. */
  private var listening: PorticoPlaybackController? = null
  private val refresh: () -> Unit = {
    overlay?.let { stage -> PorticoPlaybackController.shared.let { stage.fit(it); stage.update(it, true) } }
  }
  private val main = Handler(Looper.getMainLooper())
  /** The system opens the window within an animation of accepting the request. */
  private const val START_TIMEOUT_MS = 3_000L

  fun supported(activity: Activity?): Boolean =
      activity != null && Build.VERSION.SDK_INT >= 26 && activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE) &&
          !activity.packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)

  fun announce(activity: Activity?, controller: PorticoPlaybackController) {
    // An unsolicited answer still names the lease it speaks for, with request 0.
    if (!supported(activity)) answer(controller, Attempt(controller.lease ?: "", null, 0, null), "unavailable")
  }

  private fun params(controller: PorticoPlaybackController?, auto: Boolean): PictureInPictureParams? {
    if (Build.VERSION.SDK_INT < 26) return null
    val builder = PictureInPictureParams.Builder()
    val size = controller?.videoSize
    if (size != null && size.width > 0 && size.height > 0) {
      val ratio = (size.width * size.pixelWidthHeightRatio / size.height).coerceIn(0.42f, 2.38f)
      builder.setAspectRatio(Rational(Math.round(ratio * 1000), 1000))
    }
    // Leaving the app while a film plays continues it in the small window, as the system's own players do.
    if (Build.VERSION.SDK_INT >= 31) builder.setAutoEnterEnabled(auto)
    return builder.build()
  }

  /** The player view says whether a film is on screen in it, and whether this device lets the OS start
   * Picture in Picture by itself (Settings › Device); together they decide the automatic entry. Off, Android 12+
   * gets `setAutoEnterEnabled(false)` and older versions never enter on leave; the player's button still works. */
  fun playerView(activity: Activity?, controller: PorticoPlaybackController?, showing: Boolean, automatic: Boolean = true) {
    eligible = automatic && showing && controller != null && controller.hasVideo && controller.videoSize.width > 0 && !controller.paused
    if (!supported(activity) || Build.VERSION.SDK_INT < 26) return
    try { params(controller, eligible)?.let { activity!!.setPictureInPictureParams(it) } } catch (_: Exception) {}
  }

  /** Before Android 12 there is no automatic entry: the activity asks when the viewer leaves it. */
  fun userLeaving(activity: Activity) {
    if (Build.VERSION.SDK_INT >= 31 || !eligible || !supported(activity)) return
    enter(activity, PorticoPlaybackController.shared ?: return)
  }

  fun toggle(activity: Activity?, controller: PorticoPlaybackController, attempt: Attempt) {
    // A request from another lease, or a stale one, never speaks for this picture.
    if (attempt.lease.isEmpty() || attempt.lease != controller.lease) { answer(controller, attempt, "unavailable"); return }
    if (active) {
      // One window is holding the picture. This press asks to come back; the held
      // request keeps its identity and reports its own stop.
      activity?.startActivity(Intent(activity, activity.javaClass).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
      return
    }
    if (held != null) {
      // A request is pending its start or stop. A second one is rejected rather than
      // replacing it, so the first can never be relabelled as this one.
      answer(controller, attempt, "unavailable")
      return
    }
    held = attempt
    if (!supported(activity)) { report(controller, "unavailable"); return }
    if (Build.VERSION.SDK_INT >= 26 && activity!!.isInPictureInPictureMode) {
      // Leaving is the system's gesture; asked for from here, bring the app back to full size.
      activity.startActivity(Intent(activity, activity.javaClass).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
      return
    }
    if (!enter(activity!!, controller)) { report(controller, "unavailable"); return }
    // The system can accept the request and still not open the window (the app was leaving, or the
    // viewer turned Picture in Picture off for it). A request left waiting would refuse every later one.
    main.postDelayed({
      if (held === attempt && !active) {
        Log.w("PorticoPlayer", "Picture in Picture was accepted but its window did not open")
        report(PorticoPlaybackController.shared, "unavailable")
      }
    }, START_TIMEOUT_MS)
  }

  /** One answer for a request that was never started, carrying that request's own
   * lease, binding and id rather than the current one. */
  fun answer(controller: PorticoPlaybackController?, attempt: Attempt, state: String) {
    controller?.onPictureInPicture?.invoke(body(attempt, state))
  }

  /** A view or source retired. Only that view's own attempt is retired, so a
   * replacement view under the same lease keeps its request; a live window keeps
   * its attempt until it reports its own end, also while a seek or a new plan
   * leaves no presentation settled. */
  fun retire(lease: String, view: View) {
    val attempt = held ?: return
    if (attempt.lease != lease || attempt.view !== view || active) return
    held = null
  }

  private fun body(attempt: Attempt?, state: String): com.facebook.react.bridge.WritableMap = Arguments.createMap().apply {
    putString("lease", attempt?.lease ?: "")
    putInt("request", attempt?.requestId ?: 0)
    attempt?.binding?.let { putMap("binding", Arguments.makeNativeMap(it)) }
    putString("state", state)
  }

  private fun enter(activity: Activity, controller: PorticoPlaybackController): Boolean {
    if (Build.VERSION.SDK_INT < 26) return false
    val entered = try {
      params(controller, eligible)?.let { activity.enterPictureInPictureMode(it) } == true
    } catch (error: RuntimeException) {
      Log.w("PorticoPlayer", "Picture in Picture was refused", error)
      return false
    }
    if (!entered) Log.w("PorticoPlayer", "Picture in Picture was refused by the system")
    return entered
  }

  /** From the activity: the small window opened or closed. [visible] says the app came back to full size rather than being dismissed. */
  fun changed(activity: Activity, inPictureInPicture: Boolean, visible: Boolean) {
    if (inPictureInPicture == active) return
    // The player can be gone by the time the window closes (React reloaded behind it). The window
    // has still closed: the flag and the stage follow it, or every later view would wait for it.
    val controller = PorticoPlaybackController.shared
    active = inPictureInPicture
    val content = activity.findViewById<ViewGroup>(android.R.id.content)
    if (inPictureInPicture) {
      val stage = PorticoVideoStage(activity)
      overlay = stage
      content.addView(stage, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
      controller?.subtitleListeners?.add(refresh)
      controller?.videoSizeListeners?.add(refresh)
      listening = controller
      // The player view lets go of the picture; the stage takes it.
      controller?.attachmentListeners?.toList()?.forEach { it() }
      stage.show(controller?.player)
      stage.update(controller, true)
      // The system opened it by itself as the viewer left: request 0, for the presentation playing now.
      if (held == null && controller != null) held = Attempt(controller.lease ?: "", controller.binding, 0, null)
      report(controller, "started")
    } else {
      listening?.subtitleListeners?.remove(refresh)
      listening?.videoSizeListeners?.remove(refresh)
      listening = null
      overlay?.let { it.show(null); (it.parent as? ViewGroup)?.removeView(it) }
      overlay = null
      controller?.attachmentListeners?.toList()?.forEach { it() }
      if (visible) report(controller, "restore")
      report(controller, "stopped")
      // Dismissed, not expanded: the film stops with its window.
      if (!visible) PorticoSystemMedia.current?.dismissed()
    }
  }

  private fun report(controller: PorticoPlaybackController?, state: String) {
    val attempt = held
    controller?.onPictureInPicture?.invoke(body(attempt, state).apply {
      // The stage draws the app's subtitles in the small window too.
      if (state == "started") putBoolean("subtitlesCarried", true)
    })
    // Its own terminal only: a stop for another request never clears this one.
    if (state == "stopped" || state == "unavailable") held = null
  }
}
