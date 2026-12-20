package tv.getportico.portico.media

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.text.Cue
import androidx.media3.common.util.Consumer
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.text.CuesWithTiming
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.SubtitleParser

/**
 * Media3 [SubtitleParser.Factory] that intercepts embedded MKV ASS/SSA subtitle tracks and carries
 * their raw Matroska dialogue chunks forward through Media3's cue pipeline so [PorticoLibassController]
 * receives each sample's true presentation timestamp (`CueGroup.presentationTimeUs`) at playback time.
 *
 * Why cues instead of feeding `ass_process_chunk` directly inside `parse()`:
 * - Media3 1.10.1's `MatroskaExtractor` rewrites every MKV SSA sample as
 *   `Dialogue: 0:00:00:00,<duration>,...` and stores the real start time on the sample itself,
 *   which `SubtitleParser.parse()` never sees. `SubtitleTranscodingTrackOutput` shifts emitted
 *   `CuesWithTiming.startTimeUs` by the real sample timestamp before delivering `CueGroup` to
 *   `Player.Listener.onCues()`.
 * - Carrying both a hidden marker cue (`\u0000PORTICO_ASS:<id>`) and Media3's plain-text fallback
 *   cues lets playback time decide whether `libass` renders the styled cue (suppressing plain text)
 *   or falls back cleanly to plain text (e.g., if styling is disabled mid-play or native `libass`
 *   is unavailable).
 * - Non-ASS subtitle formats (PGS, VobSub, DVB, SRT, WebVTT, etc.) pass straight through untouched.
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
 * Per-track [SubtitleParser] for embedded MKV ASS/SSA tracks. Registers `CodecPrivate` on creation,
 * attaches hidden marker cues carrying each raw Matroska ASS chunk alongside Media3's plain-text
 * fallback cues so `CueGroup.presentationTimeUs` provides the real sample start time, and flushes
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
    val fallbackResults = ArrayList<CuesWithTiming>(chunks.size.coerceAtLeast(1))
    fallbackParser?.parse(data, offset, length, outputOptions) { fallbackResults.add(it) }

    if (chunks.isEmpty()) {
      for (fb in fallbackResults) output.accept(fb)
      return
    }

    if (chunks.size == 1 && fallbackResults.size == 1) {
      val item = chunks[0]
      val fb = fallbackResults[0]
      val chunkId = controller.registerPendingCueChunk(trackKey, item.chunk, item.durationMs)
      val marker = Cue.Builder().setText(PorticoLibassController.encodeEmbeddedCueToken(chunkId)).build()
      val merged = ArrayList<Cue>(fb.cues.size + 1)
      merged.add(marker)
      merged.addAll(fb.cues)
      val startUs = if (fb.startTimeUs >= 0L) fb.startTimeUs else item.startTimeMs * 1000L
      val durationUs = if (fb.durationUs >= 0L) fb.durationUs else item.durationMs * 1000L
      controller.stageExtractedChunk(chunkId)
      try {
        output.accept(CuesWithTiming(merged, startUs, durationUs))
      } finally {
        controller.unstageExtractedChunk(chunkId)
      }
      return
    }

    for (fb in fallbackResults) {
      output.accept(fb)
    }
    for (item in chunks) {
      val chunkId = controller.registerPendingCueChunk(trackKey, item.chunk, item.durationMs)
      val marker = Cue.Builder().setText(PorticoLibassController.encodeEmbeddedCueToken(chunkId)).build()
      controller.stageExtractedChunk(chunkId)
      try {
        output.accept(CuesWithTiming(listOf(marker), item.startTimeMs * 1000L, item.durationMs * 1000L))
      } finally {
        controller.unstageExtractedChunk(chunkId)
      }
    }
  }

  override fun reset() {
    controller.onEmbeddedReset(trackKey)
    fallbackParser?.reset()
  }
}

/**
 * Wraps an [ExtractorsFactory] so every `TRACK_TYPE_TEXT` sample emitted by Media3's
 * `SubtitleTranscodingTrackOutput` reports its real extraction-time `sampleTimeUs` to
 * [PorticoLibassController.commitExtractedSampleTime].
 *
 * This gives embedded MKV ASS/SSA tracks exact per-sample timestamps at extraction time — even
 * while `TRACK_TYPE_TEXT` is still disabled or cues overlap — without depending on
 * `CueGroup.presentationTimeUs` at playback time.
 */
class PorticoLibassExtractorFactory(
  private val delegate: ExtractorsFactory,
  private val controller: PorticoLibassController,
) : ExtractorsFactory {

  override fun experimentalSetTextTrackTranscodingEnabled(textTrackTranscodingEnabled: Boolean): ExtractorsFactory {
    delegate.experimentalSetTextTrackTranscodingEnabled(textTrackTranscodingEnabled)
    return this
  }

  override fun setSubtitleParserFactory(subtitleParserFactory: SubtitleParser.Factory): ExtractorsFactory {
    delegate.setSubtitleParserFactory(subtitleParserFactory)
    return this
  }

  override fun experimentalSetCodecsToParseWithinGopSampleDependencies(codecsToParseWithinGopSampleDependencies: Int): ExtractorsFactory {
    delegate.experimentalSetCodecsToParseWithinGopSampleDependencies(codecsToParseWithinGopSampleDependencies)
    return this
  }

  override fun createExtractors(): Array<Extractor> =
      delegate.createExtractors().map { wrap(it) }.toTypedArray()

  override fun createExtractors(uri: Uri, responseHeaders: Map<String, List<String>>): Array<Extractor> =
      delegate.createExtractors(uri, responseHeaders).map { wrap(it) }.toTypedArray()

  private fun wrap(extractor: Extractor): Extractor =
      if (extractor is TimestampCapturingExtractor) extractor
      else TimestampCapturingExtractor(extractor, controller)

  private class TimestampCapturingExtractor(
    private val inner: Extractor,
    private val controller: PorticoLibassController,
  ) : Extractor {
    override fun sniff(input: ExtractorInput): Boolean = inner.sniff(input)

    override fun init(output: ExtractorOutput) {
      inner.init(object : ExtractorOutput {
        override fun track(id: Int, type: Int): TrackOutput {
          val trackOutput = output.track(id, type)
          return if (type == C.TRACK_TYPE_TEXT) TimestampCapturingTrackOutput(trackOutput, controller) else trackOutput
        }

        override fun endTracks() = output.endTracks()
        override fun seekMap(seekMap: SeekMap) = output.seekMap(seekMap)
      })
    }

    override fun read(input: ExtractorInput, seekPosition: PositionHolder): Int = inner.read(input, seekPosition)
    override fun seek(position: Long, timeUs: Long) = inner.seek(position, timeUs)
    override fun release() = inner.release()
    override fun getUnderlyingImplementation(): Extractor = inner.getUnderlyingImplementation()
  }

  private class TimestampCapturingTrackOutput(
    private val delegate: TrackOutput,
    private val controller: PorticoLibassController,
  ) : TrackOutput {
    override fun format(format: Format) = delegate.format(format)
    override fun durationUs(durationUs: Long) = delegate.durationUs(durationUs)
    override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int =
        delegate.sampleData(input, length, allowEndOfInput, sampleDataPart)
    override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) =
        delegate.sampleData(data, length, sampleDataPart)
    override fun sampleMetadata(
      timeUs: Long,
      flags: Int,
      size: Int,
      offset: Int,
      cryptoData: TrackOutput.CryptoData?,
    ) {
      controller.commitExtractedSampleTime(timeUs)
      delegate.sampleMetadata(timeUs, flags, size, offset, cryptoData)
    }
  }
}
