package tv.getportico.portico.native

import android.app.Activity
import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.view.accessibility.CaptioningManager
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import java.io.File

/**
 * Whether the app is on screen. A video stops when the app leaves the screen without Picture in
 * Picture (Home on a television, the screen switched off on a phone). An activity in a Picture in
 * Picture window is still on screen.
 *
 * Main thread only.
 */
internal object PorticoAppVisibility {
  val listeners = LinkedHashSet<(Boolean) -> Unit>()
  var visible = true
    private set
  private val started = HashSet<Activity>()
  private var installed = false

  fun install(context: Context, current: Activity?) {
    if (installed) return
    val application = context.applicationContext as? Application ?: return
    installed = true
    if (current != null && (current as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == true) started.add(current)
    application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
      override fun onActivityStarted(activity: Activity) { started.add(activity); update() }
      override fun onActivityStopped(activity: Activity) { started.remove(activity); update() }
      override fun onActivityDestroyed(activity: Activity) { started.remove(activity); update() }
      override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
      override fun onActivityResumed(activity: Activity) { started.add(activity); update() }
      override fun onActivityPaused(activity: Activity) {}
      override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
    })
    update()
  }

  private fun update() {
    val next = started.isNotEmpty()
    if (next == visible) return
    visible = next
    listeners.toList().forEach { it(next) }
  }
}

/**
 * Shared playback rules for Android Media3: JS command validation, source/subtitle address
 * confinement, language normalization, and caption styling.
 */
internal object PorticoPlaybackSupport {
  const val MAX_SAFE_INTEGER = 9007199254740991.0

  // --- values from JavaScript -------------------------------------------------------------

  /** A JSON boolean, and nothing that merely converts to one. */
  fun boolean(value: Any?): Boolean? = value as? Boolean

  /** A finite JSON number. */
  fun number(value: Any?): Double? = (value as? Number)?.toDouble()?.takeIf { it.isFinite() }

  /** A whole number in `minimum..2^53-1`. */
  fun integer(value: Any?, minimum: Double = 1.0): Long? {
    val n = number(value) ?: return null
    return if (n >= minimum && n <= MAX_SAFE_INTEGER && Math.floor(n) == n) n.toLong() else null
  }

  /**
   * [next] is a newer presentation of the playback [previous] is bound to: the same lease,
   * intent, session and title, a later generation. The server planned the session again in
   * place (a quality, version, audio or subtitle change, or a channel's next window), so the
   * command is the current one, not a stale one, and the engine opens its source.
   */
  fun replannedInPlace(previous: Map<*, *>, next: Map<*, *>): Boolean {
    val before = integer(previous["generation"]) ?: return false
    val after = integer(next["generation"]) ?: return false
    val intent = integer(next["intentId"]) ?: return false
    return after > before && intent == integer(previous["intentId"]) && previous["lease"] == next["lease"] &&
        next["sessionId"] is String && next["sessionId"] == previous["sessionId"] && next["itemId"] is String && next["itemId"] == previous["itemId"]
  }

  // --- addresses --------------------------------------------------------------------------

  /** [text] as an absolute address, read against [base] when it is relative. */
  fun resolveUri(text: String, base: Uri): Uri? = try {
    java.net.URI(base.toString()).resolve(text).toString().let { Uri.parse(it) }.takeIf { it.scheme != null }
  } catch (_: Exception) {
    null
  }

  /**
   * A downloaded title: a file inside the app's own Downloads folder, checked after symbolic
   * links are resolved, and nowhere else on the device.
   */
  fun allowedLocalSource(context: Context, url: Uri): Boolean {
    if (url.scheme?.lowercase() != "file" || url.encodedQuery != null || url.encodedFragment != null) return false
    return try {
      val root = File(context.noBackupFilesDir, "Downloads").canonicalPath
      val file = File(url.path ?: return false).canonicalFile
      file.path.startsWith("$root/") && file.isFile
    } catch (_: Exception) {
      false
    }
  }

  fun allowedSource(context: Context, url: Uri): Boolean {
    val scheme = url.scheme?.lowercase()
    if (scheme == "http" || scheme == "https") return !url.host.isNullOrEmpty() && url.userInfo == null
    return allowedLocalSource(context, url)
  }

  /**
   * An external subtitle or font file belongs to the playback when it is on the media's own
   * origin and under the media's own grant, beside the media itself (`/v1/media/<grant>/...`)
   * or where the server keeps subtitle files and their fonts (`/v1/media/subtitles/<grant>/...`),
   * with no credentials or fragment and a plain path.
   */
  fun subtitleFileBelongs(url: Uri, media: Uri): Boolean {
    val scheme = url.scheme?.lowercase() ?: return false
    if (scheme != "https" && scheme != "http") return false
    if (scheme != media.scheme?.lowercase() || url.host?.lowercase() != media.host?.lowercase() || url.port != media.port) return false
    if (url.userInfo != null || url.encodedFragment != null) return false
    val parts = media.pathSegments
    if (parts.size < 3 || parts[0] != "v1" || parts[1] != "media") return false
    val path = url.path ?: return false
    if (path.contains('\\') || path.contains('%') || path.split('/').any { it == "." || it == ".." }) return false
    return path.startsWith("/v1/media/${parts[2]}/") || path.startsWith("/v1/media/subtitles/${parts[2]}/")
  }

  // --- languages --------------------------------------------------------------------------

  private val THREE_LETTER = mapOf(
      "eng" to "en", "fra" to "fr", "fre" to "fr", "deu" to "de", "ger" to "de", "spa" to "es", "ita" to "it", "por" to "pt",
      "nld" to "nl", "dut" to "nl", "jpn" to "ja", "kor" to "ko", "zho" to "zh", "chi" to "zh", "rus" to "ru", "swe" to "sv",
      "nor" to "no", "dan" to "da", "fin" to "fi", "pol" to "pl", "tur" to "tr", "ara" to "ar", "heb" to "he", "hin" to "hi",
      "ces" to "cs", "cze" to "cs", "ell" to "el", "gre" to "el", "hun" to "hu", "ron" to "ro", "rum" to "ro", "ukr" to "uk",
      "vie" to "vi", "tha" to "th", "ind" to "id")

  /** Two- and three-letter codes for the same language compare equal for the common cases. */
  fun baseLanguage(tag: String): String {
    val base = tag.split('-', '_').firstOrNull() ?: tag
    return THREE_LETTER[base] ?: base
  }

  // --- caption styling --------------------------------------------------------------------

  /**
   * The viewer's caption size from the system's Accessibility settings, as a scale on the
   * engine's own subtitle size (1 when the viewer has not set one).
   */
  fun captionScale(context: Context, style: Map<*, *>? = null): Double {
    if (style?.get("useSystemCaptionStyle") == false) return 1.0
    val scale = try { (context.getSystemService(Context.CAPTIONING_SERVICE) as? CaptioningManager)?.fontScale?.toDouble() } catch (_: Exception) { null } ?: 1.0
    return if (scale.isFinite() && scale > 0) scale.coerceIn(0.5, 3.0) else 1.0
  }

  /** The size of Portico's own caption style (the subtitle command's `style.scale`), 1 when absent. */
  fun styleScale(style: Map<*, *>?): Double {
    val scale = (style?.get("scale") as? Number)?.toDouble() ?: return 1.0
    return if (scale.isFinite() && scale in 0.5..3.0) scale else 1.0
  }

  /** The background of Portico's own caption style: "none", "translucent" (the default) or "opaque". */
  fun styleBackground(style: Map<*, *>?): String {
    val value = style?.get("background") as? String
    return if (value == "none" || value == "opaque") value else "translucent"
  }

  /** An explicit canonical choice wins; old two-field commands retain the old
   * CaptioningManager-enabled behavior until their producer is upgraded. */
  fun usesSystemCaptionStyle(style: Map<*, *>?, enabled: Boolean): Boolean =
      (style?.get("useSystemCaptionStyle") as? Boolean) ?: enabled

  fun captionForeground(style: Map<*, *>?): Int = when (style?.get("color")) {
    "yellow" -> android.graphics.Color.YELLOW
    "cyan" -> android.graphics.Color.CYAN
    "green" -> android.graphics.Color.GREEN
    "pink" -> 0xffff80bf.toInt()
    else -> android.graphics.Color.WHITE
  }

  fun captionAtTop(style: Map<*, *>?, authoredTop: Boolean): Boolean =
      authoredTop || style?.get("position") == "top"

  fun captionBottomInset(style: Map<*, *>?): Float = if (style?.get("position") == "raised") .20f else .08f

  /** Bottom clearance (px inside the aspect-fitted video rect) for app-drawn captions: lifts above
   * a visible TV bottom transport HUD while subtracting any bottom letterbox band and never pushing
   * captions past the top of the video picture. */
  fun captionBottomClearance(
    style: Map<*, *>?,
    surfaceHeight: Int,
    videoTop: Int,
    videoHeight: Int,
    textHeight: Int,
    density: Float,
    hudBottomInsetDp: Float,
  ): Int {
    val minEdge = (8 * density).toInt()
    val baseInset = Math.max(minEdge, (videoHeight * captionBottomInset(style)).toInt())
    if (!hudBottomInsetDp.isFinite() || hudBottomInsetDp <= 0f) return baseInset
    val letterboxBottom = Math.max(0, surfaceHeight - (videoTop + videoHeight))
    val hudInVideo = Math.max(0, Math.round(hudBottomInsetDp * density) - letterboxBottom)
    val maxInset = Math.max(baseInset, videoHeight - textHeight - minEdge)
    return Math.min(Math.max(baseInset, hudInVideo), maxInset)
  }

  /** Select only actual supplied platform faces. A configured system face wins;
   * no rounded face or font-resource identity is invented from a family label. */
  fun <T : Any> captionTypeface(style: Map<*, *>?, system: T?, ordinary: T, serif: T, mono: T): T =
      system ?: when (style?.get("font")) { "serif" -> serif; "mono" -> mono; else -> ordinary }

  private fun systemCaptionStyle(context: Context, style: Map<*, *>?): CaptioningManager.CaptionStyle? {
    val manager = try { context.getSystemService(Context.CAPTIONING_SERVICE) as? CaptioningManager } catch (_: Exception) { null }
    return try { if (manager != null && usesSystemCaptionStyle(style, manager.isEnabled)) manager.userStyle else null } catch (_: Exception) { null }
  }

  fun captionColors(context: Context, style: Map<*, *>?, applyProfileColour: Boolean = true): Pair<Int, Int> {
    val system = systemCaptionStyle(context, style)
    val text = if (system != null && system.hasForegroundColor()) system.foregroundColor
      else if (applyProfileColour) captionForeground(style) else android.graphics.Color.WHITE
    val box = if (system != null && system.hasBackgroundColor()) system.backgroundColor
      else when (styleBackground(style)) { "none" -> android.graphics.Color.TRANSPARENT; "opaque" -> android.graphics.Color.BLACK; else -> 0xB3000000.toInt() }
    return text to box
  }

  /**
   * The existing plain-text line. Canonical colour and the explicit system-style
   * preference are applied on the same retained view; no output fact is inferred.
   * `base` is the size in pixels before either scale.
   */
  fun styleCaptionLine(line: android.widget.TextView, context: Context, style: Map<*, *>?, base: Float, italic: Boolean) {
    val system = systemCaptionStyle(context, style)
    val size = base * captionScale(context, style).toFloat() * styleScale(style).toFloat()
    line.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, size)
    val systemFace = try { system?.typeface } catch (_: Exception) { null }
    val face = captionTypeface(style, systemFace, android.graphics.Typeface.DEFAULT, android.graphics.Typeface.SERIF, android.graphics.Typeface.MONOSPACE)
    line.setTypeface(face, if (italic) android.graphics.Typeface.ITALIC else android.graphics.Typeface.NORMAL)
    val (text, box) = captionColors(context, style)
    line.setTextColor(text)
    val edge = captionLineEdge(style, system != null && system.hasBackgroundColor(), box, size)
    line.setBackgroundColor(edge.box)
    line.setShadowLayer(edge.radius, edge.dx, edge.dy, edge.color)
  }

  data class CaptionLineEdge(val box: Int, val radius: Float, val dx: Float, val dy: Float, val color: Int)

  /**
   * The app's own caption line honours the five profile backgrounds. Outline and Drop shadow
   * have no box: an even black edge all round, or one cast down and to the right. A system
   * caption style keeps its own box. Otherwise the box is drawn, and a line with no box behind
   * it still gets an edge to stay readable on a bright picture.
   */
  fun captionLineEdge(style: Map<*, *>?, systemBox: Boolean, box: Int, size: Float): CaptionLineEdge {
    val black = 0xff000000.toInt()
    if (!systemBox && style?.get("useSystemCaptionStyle") != true) when (style?.get("background")) {
      "outline" -> return CaptionLineEdge(0, Math.max(2f, size * 0.06f), 0f, 0f, black)
      "shadow" -> return CaptionLineEdge(0, Math.max(2f, size * 0.08f), Math.max(1f, size * 0.05f), Math.max(1f, size * 0.05f), black)
    }
    return if ((box ushr 24) < 77) CaptionLineEdge(box, Math.max(2f, size * 0.08f), 0f, 0f, black) else CaptionLineEdge(box, 0f, 0f, 0f, 0)
  }
}
