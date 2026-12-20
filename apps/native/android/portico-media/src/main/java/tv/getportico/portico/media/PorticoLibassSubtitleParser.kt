package tv.getportico.portico.media

import androidx.media3.common.Format
import androidx.media3.common.util.Consumer
import androidx.media3.extractor.text.CuesWithTiming
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.SubtitleParser

/**
 * Media3 [SubtitleParser.Factory] that intercepts embedded MKV ASS/SSA subtitle tracks and feeds
 * their `CodecPrivate` + timed dialogue chunks directly into [PorticoLibassController].
 *
 * Design guarantees:
 * - When [PorticoLibassController.isAvailable] is `false`, delegates directly to Media3's
 *   built-in [DefaultSubtitleParserFactory] (`SsaParser`) so playback falls back gracefully to
 *   plain-text cues without crashing.
 * - When `libass` is active (`shouldSuppressPlainTextSubtitles == true`), suppresses emitting
 *   plain-text cues to Media3's `TextOutput` so subtitles are NEVER double-rendered.
 * - Non-ASS subtitle formats (PGS, VobSub, DVB, SRT, WebVTT, etc.) pass straight through to
 *   [delegate] untouched.
 */
class PorticoLibassSubtitleParserFactory(
  private val controller: PorticoLibassController,
  private val delegate: SubtitleParser.Factory = DefaultSubtitleParserFactory(),
) : SubtitleParser.Factory {

  override fun supportsFormat(format: Format): Boolean =
      PorticoLibassController.isAssOrSsaFormat(format.sampleMimeType, format.codecs) ||
          delegate.supportsFormat(format)

  override fun getCueReplacementBehavior(format: Format): Int =
      if (delegate.supportsFormat(format)) delegate.getCueReplacementBehavior(format)
      else Format.CUE_REPLACEMENT_BEHAVIOR_MERGE

  override fun create(format: Format): SubtitleParser {
    if (!PorticoLibassController.isAssOrSsaFormat(format.sampleMimeType, format.codecs)) {
      return delegate.create(format)
    }
    val fallback = if (delegate.supportsFormat(format)) delegate.create(format) else null
    if (!controller.isAvailable()) {
      return fallback ?: delegate.create(format)
    }
    return PorticoLibassSubtitleParser(format, controller, fallback)
  }
}

/**
 * Per-track [SubtitleParser] for embedded MKV ASS/SSA tracks. Registers `CodecPrivate` on
 * creation, forwards timed Matroska dialogue chunks to [PorticoLibassController], and flushes
 * `libass` events on [reset] (seek / track switch).
 */
internal class PorticoLibassSubtitleParser(
  format: Format,
  private val controller: PorticoLibassController,
  private val fallbackParser: SubtitleParser?,
) : SubtitleParser {
  private val trackKey: PorticoLibassController.EmbeddedTrackKey =
      controller.registerEmbeddedTrack(format)

  override fun getCueReplacementBehavior(): Int =
      fallbackParser?.cueReplacementBehavior ?: Format.CUE_REPLACEMENT_BEHAVIOR_MERGE

  override fun parse(
    data: ByteArray,
    offset: Int,
    length: Int,
    outputOptions: SubtitleParser.OutputOptions,
    output: Consumer<CuesWithTiming>,
  ) {
    val chunks = PorticoLibassController.parseMedia3SsaSample(data, offset, length)
    for (item in chunks) {
      controller.onEmbeddedChunk(trackKey, item.chunk, item.startTimeMs, item.durationMs)
    }
    // Suppress plain-text cues while libass owns ASS/SSA rendering to prevent double-rendering.
    if (!controller.shouldSuppressPlainTextSubtitles) {
      fallbackParser?.parse(data, offset, length, outputOptions, output)
    }
  }

  override fun reset() {
    controller.onEmbeddedReset(trackKey)
    fallbackParser?.reset()
  }
}
