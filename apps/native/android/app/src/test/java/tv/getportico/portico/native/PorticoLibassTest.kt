package tv.getportico.portico.native

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.text.CueGroup
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.text.CuesWithTiming
import androidx.media3.extractor.text.SubtitleParser
import androidx.media3.extractor.text.SubtitleTranscodingExtractorOutput
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import tv.getportico.portico.media.PorticoLibassController
import tv.getportico.portico.media.PorticoLibassExtractorFactory
import tv.getportico.portico.media.PorticoLibassNative
import tv.getportico.portico.media.PorticoLibassSubtitleParserFactory
import tv.getportico.portico.media.PorticoLibassSubtitleView

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoLibassTest {
  @After
  fun tearDown() {
    PorticoLibassNative.setAvailabilityOverrideForTest(null)
  }

  private val sampleHeader = """
      [Script Info]
      ScriptType: v4.00+
      PlayResX: 1920
      PlayResY: 1080

      [V4+ Styles]
      Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
      Style: Default,Arial,54,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,20,1

      [Events]
      Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
  """.trimIndent()

  private fun assFormat(id: String = "4", lang: String = "eng", label: String = "Signs & Songs"): Format =
      Format.Builder()
          .setId(id)
          .setSampleMimeType(MimeTypes.TEXT_SSA)
          .setLanguage(lang)
          .setLabel(label)
          .setInitializationData(listOf(
              "Format: Start, End, ReadOrder, Layer, Style, Name, MarginL, MarginR, MarginV, Effect, Text".toByteArray(Charsets.UTF_8),
              sampleHeader.toByteArray(Charsets.UTF_8),
          ))
          .build()

  @Test
  fun embeddedMkvHeaderChunkIngestionUsesRealMedia3PresentationTimeAndNeverScansSystemFonts() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(
        backend = backend,
        mainPoster = { it.run() },
        workerExecutor = Executor { it.run() },
        fontFileExists = { it == "/system/fonts/Roboto-Regular.ttf" || it == "/system/fonts/NotoSansCJK-Regular.ttc" },
    )
    val factory = PorticoLibassSubtitleParserFactory(controller)

    val fmt = assFormat()
    assertTrue(factory.supportsFormat(fmt))
    val parser = factory.create(fmt)

    // Activate embedded ASS track with +500ms offset
    assertTrue(controller.activateEmbeddedTrack(fmt, offsetMs = 500L))
    assertTrue(controller.isActive)
    assertTrue(controller.shouldSuppressPlainTextSubtitles)
    assertNull("libass must NEVER scan /system/fonts into heap", backend.lastFontsDir)
    assertEquals("/system/fonts/Roboto-Regular.ttf", backend.lastConfiguredFontPath)
    assertNotNull("CodecPrivate should have been sent to libass", backend.lastCodecPrivate)
    assertTrue(String(backend.lastCodecPrivate!!, Charsets.UTF_8).contains("[V4+ Styles]"))

    // Real Media3 1.10.1 MatroskaExtractor SSA sample shape: start is ALWAYS 0:00:00:00 and end is duration.
    // The true start time arrives at playback time on CueGroup.presentationTimeUs.
    val emittedCues = ArrayList<CuesWithTiming>()
    val sample = "Dialogue: 0:00:00:00,0:00:03:50,1,0,Default,,0,0,0,,{\\pos(960,540)}Styled sign".toByteArray(Charsets.UTF_8)
    parser.parse(sample, 0, sample.size, SubtitleParser.OutputOptions.allCues()) { emittedCues.add(it) }
    assertEquals(1, emittedCues.size)
    assertEquals("chunk must not be fed with 0ms before real sample presentation time arrives", 0, backend.chunks.size)

    // Media3 shifts sample start to real presentationTimeUs = 45.2s
    val cueGroupAt45s = CueGroup(emittedCues[0].cues, 45_200_000L)
    val visibleWhileActive = controller.onPlaybackCues(cueGroupAt45s)
    assertTrue("plain-text cues MUST be suppressed while libass is active", visibleWhileActive.isEmpty())
    assertEquals(1, backend.chunks.size)
    assertEquals(45_200L, backend.chunks[0].timecodeMs)
    assertEquals(3_500L, backend.chunks[0].durationMs)
    assertEquals("1,0,Default,,0,0,0,,{\\pos(960,540)}Styled sign", String(backend.chunks[0].data, Charsets.UTF_8))

    // Render frame applies subtitleOffsetMs (46000ms playback - 500ms offset = 45500ms libass time)
    val bmp = Bitmap.createBitmap(1280, 720, Bitmap.Config.ARGB_8888)
    assertEquals(PorticoLibassNative.RENDER_DRAWN, controller.renderFrame(46_000L, bmp, forceRender = true))
    assertEquals(45_500L, backend.lastRenderTimeMs)

    // Disabling libass at playback time strips hidden markers and preserves plain-text fallback cues!
    controller.disable()
    val visibleAfterDisable = controller.onPlaybackCues(cueGroupAt45s)
    assertEquals(1, visibleAfterDisable.size)
    assertEquals("Styled sign", visibleAfterDisable[0].text.toString())

    // CJK script selects CJK system font instead of Roboto tofu boxes
    assertEquals("/system/fonts/NotoSansCJK-Regular.ttc", controller.selectSystemFontForText("日本語の字幕"))

    // Re-activate and test seek reset + release
    assertTrue(controller.activateEmbeddedTrack(fmt, offsetMs = 0L))
    val flushesBefore = backend.flushCount
    parser.reset()
    assertEquals(flushesBefore + 1, backend.flushCount)

    controller.release()
    assertFalse(controller.isActive)
    assertFalse(controller.shouldSuppressPlainTextSubtitles)
    assertEquals(1, backend.releaseCount)
    bmp.recycle()
  }

  @Test
  fun unavailableLibassFallsBackTransparentlyToMedia3SsaParser() {
    val backend = FakeLibassBackend(available = false)
    val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() })
    val factory = PorticoLibassSubtitleParserFactory(controller)

    val fmt = assFormat()
    assertFalse(controller.isAvailable())
    assertFalse(controller.shouldSuppressPlainTextSubtitles)

    // Parser factory delegates cleanly to Media3's built-in SsaParser without crashing
    val parser = factory.create(fmt)
    val emitted = ArrayList<CuesWithTiming>()
    val sample = "Dialogue: 0:00:01:00,0:00:03:00,1,0,Default,,0,0,0,,Fallback plain text".toByteArray(Charsets.UTF_8)
    parser.parse(sample, 0, sample.size, SubtitleParser.OutputOptions.allCues()) { emitted.add(it) }

    assertEquals("SsaParser fallback should emit plain-text cues", 1, emitted.size)
    assertEquals("Fallback plain text", emitted[0].cues[0].text.toString())
    assertEquals(0, backend.createCount)
  }

  @Test
  fun sidecarAssAndAttachedFontsLoadViaOkHttpWithOffsetApplied() {
    val server = MockWebServer()
    val assScript = "$sampleHeader\nDialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,Hello sidecar\n"
    val fakeFontBytes = byteArrayOf(0x00, 0x01, 0x00, 0x00, 0x54, 0x54, 0x46, 0x21)
    server.enqueue(MockResponse().setResponseCode(200).setBody(assScript))
    server.enqueue(MockResponse().setResponseCode(200).setBody(okio.Buffer().write(fakeFontBytes)))
    server.start()

    try {
      val backend = FakeLibassBackend(available = true)
      val latch = CountDownLatch(1)
      var finalStatus: String? = null
      val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() })
      val client = OkHttpClient.Builder().build()

      val started = controller.loadSidecarUrl(
          url = server.url("/v1/media/subtitles/grant1/res1/1/original.ass").toString(),
          dataSourceFactory = OkHttpDataSource.Factory(client),
          fontUrls = listOf("CustomFont.ttf" to server.url("/v1/media/subtitles/grant1/res1/1/fonts/CustomFont.ttf").toString()),
          offsetMs = -250L,
          onStatus = { status ->
            finalStatus = status
            latch.countDown()
          },
      )
      assertTrue(started)
      assertTrue("sidecar fetch should complete promptly", latch.await(5, TimeUnit.SECONDS))
      assertEquals("", finalStatus)
      assertTrue(controller.isActive)
      assertTrue(controller.hasContent)
      assertEquals(1, backend.addedFonts.size)
      assertEquals("CustomFont.ttf", backend.addedFonts[0].first)
      assertTrue(String(backend.lastLoadedData!!, Charsets.UTF_8).contains("Hello sidecar"))

      // Negative offset (-250ms) advances subtitle clock (2000ms - (-250ms) = 2250ms)
      val bmp = Bitmap.createBitmap(640, 360, Bitmap.Config.ARGB_8888)
      controller.renderFrame(2_000L, bmp, forceRender = true)
      assertEquals(2_250L, backend.lastRenderTimeMs)
      bmp.recycle()
      controller.release()
      // The handle is freed on the worker, after whatever it is doing.
      assertTrue(backend.released.await(5, TimeUnit.SECONDS))
      assertEquals(1, backend.releaseCount)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun libassSubtitleViewLifecycleAllocatesCappedBitmapAndCleansUpDeterministically() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() })
    assertTrue(controller.loadSidecarData("$sampleHeader\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Test\n".toByteArray()))

    // 4K viewport caps backing bitmap to 1080p preserving aspect ratio
    assertEquals(1920 to 1080, PorticoLibassSubtitleView.computeBackingSize(3840, 2160))
    assertEquals(1920 to 800, PorticoLibassSubtitleView.computeBackingSize(3840, 1600))
    assertEquals(1280 to 720, PorticoLibassSubtitleView.computeBackingSize(1280, 720))

    val view = PorticoLibassSubtitleView(RuntimeEnvironment.getApplication())
    assertEquals(View.GONE, view.visibility)
    assertFalse(view.hasBackingBitmapForTest())
    assertFalse("render thread must be created lazily", view.hasActiveRenderThreadForTest())

    view.layout(0, 0, 1280, 720)
    view.bind(controller, active = true, positionMs = { 2_000L }, isPlaying = { false })
    assertEquals(View.VISIBLE, view.visibility)
    assertTrue("render worker should complete promptly", view.awaitRenderIdleForTest())
    assertTrue(view.hasBackingBitmapForTest())
    assertFalse("VSync must not run while paused", view.isVsyncScheduledForTest())
    assertEquals(1, backend.renderCalls)
    assertNotNull(backend.lastRenderThread)
    assertNotEquals("libass JNI rasterization must run off the UI main thread", Looper.getMainLooper().thread, backend.lastRenderThread)

    // Drawing front buffer on UI thread succeeds without recycled-bitmap errors
    val drawTarget = Bitmap.createBitmap(1280, 720, Bitmap.Config.ARGB_8888)
    view.draw(Canvas(drawTarget))

    // Second drawn frame swaps double buffers cleanly
    view.requestRender(force = true)
    assertTrue(view.awaitRenderIdleForTest())
    assertEquals(2, backend.renderCalls)
    view.draw(Canvas(drawTarget))

    // Unchanged frame performs zero redundant draws
    backend.nextRenderResult = PorticoLibassNative.RENDER_UNCHANGED
    view.requestRender(force = false)
    assertTrue(view.awaitRenderIdleForTest())
    assertEquals(3, backend.renderCalls)

    // Clearing hides view, recycles both backing bitmaps, and stops the render thread even while mounted
    view.clear()
    assertTrue(view.awaitRenderIdleForTest())
    assertEquals(View.GONE, view.visibility)
    assertFalse(view.hasBackingBitmapForTest())
    assertFalse(view.isVsyncScheduledForTest())
    val clearDeadline = System.currentTimeMillis() + 2_000L
    while (view.hasActiveRenderThreadForTest() && System.currentTimeMillis() < clearDeadline) {
      Thread.sleep(10)
    }
    assertFalse("render thread must exit cleanly on clear()", view.hasActiveRenderThreadForTest())

    // Rebinding after clear() lazily restarts the render thread and renders cleanly
    backend.nextRenderResult = PorticoLibassNative.RENDER_DRAWN
    view.bind(controller, active = true, positionMs = { 2_500L }, isPlaying = { false })
    assertEquals(View.VISIBLE, view.visibility)
    assertTrue(view.awaitRenderIdleForTest())
    assertTrue(view.hasBackingBitmapForTest())
    assertTrue(view.hasActiveRenderThreadForTest())
    assertEquals(4, backend.renderCalls)
    view.draw(Canvas(drawTarget))

    // Detaching stops the restarted HandlerThread cleanly without leaking threads or bitmaps
    val detachMethod = View::class.java.getDeclaredMethod("onDetachedFromWindow").apply { isAccessible = true }
    detachMethod.invoke(view)
    val deadline = System.currentTimeMillis() + 2_000L
    while (view.hasActiveRenderThreadForTest() && System.currentTimeMillis() < deadline) {
      Thread.sleep(10)
    }
    assertFalse("render thread must exit cleanly on detach", view.hasActiveRenderThreadForTest())
    assertFalse(view.hasBackingBitmapForTest())

    drawTarget.recycle()
    controller.release()
    assertEquals(1, backend.releaseCount)
  }

  @Test
  fun assSubtitleCommandParsingAndEmbeddedMatchingHandleRawAndTranscodedMimes() {
    assertNull(PorticoMedia3AssSubtitles.parseRequest(null))
    assertNull(PorticoMedia3AssSubtitles.parseRequest(mapOf("mode" to "off")))
    assertNull(PorticoMedia3AssSubtitles.parseRequest(mapOf("mode" to "track", "render" to mapOf("kind" to "pgs", "embedded" to mapOf("ordinal" to 0.0)))))

    val parsed = PorticoMedia3AssSubtitles.parseRequest(mapOf(
        "mode" to "track",
        "resourceId" to "sub-ass-1",
        "resourceRevision" to 2.0,
        "offsetUs" to "250000",
        "style" to mapOf("keepStyling" to true),
        "render" to mapOf(
            "kind" to "ass",
            "url" to "https://s/v1/media/subtitles/g/sub-ass-1/2/original.ass",
            "offsetMs" to 350.0,
            "fonts" to listOf(mapOf("name" to "Anime.ttf", "url" to "https://s/v1/media/subtitles/g/sub-ass-1/2/fonts/Anime.ttf")),
            "embedded" to mapOf("ordinal" to 1.0, "subtitleCount" to 2.0, "kindOrdinal" to 0.0, "kindCount" to 1.0, "language" to "jpn", "title" to "Signs"),
        ),
    ))
    assertNotNull(parsed)
    assertTrue(parsed!!.embeddedPresent)
    assertTrue(parsed.keepStyling)
    assertEquals(350L, parsed.offsetMs)
    assertEquals(1, parsed.fonts.size)

    // Matches Media3 1.10+ transcoded application/x-media3-cues with codecs=text/x-ssa
    val candidates = listOf(
        PorticoMedia3AssSubtitles.Candidate.fromFormat(
            "srt-0",
            Format.Builder().setId("1").setSampleMimeType(MimeTypes.APPLICATION_MEDIA3_CUES).setCodecs(MimeTypes.APPLICATION_SUBRIP).setLanguage("eng").build(),
        ),
        PorticoMedia3AssSubtitles.Candidate.fromFormat(
            "ass-1",
            Format.Builder().setId("9").setSampleMimeType(MimeTypes.APPLICATION_MEDIA3_CUES).setCodecs(MimeTypes.TEXT_SSA).setLanguage("ja").setLabel("Signs").build(),
        ),
    )
    assertEquals(
        PorticoMedia3AssSubtitles.Result.Matched("ass-1", "ordinal_verified"),
        PorticoMedia3AssSubtitles.match(candidates, parsed),
    )
  }

  @Test
  fun embeddedMkvExtractionTimeCaptureFeedsContinuousEventsSurvivesResetTrackSwitchAndDuplicateReadOrders() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(
        backend = backend,
        mainPoster = { it.run() },
        workerExecutor = Executor { it.run() },
        fontFileExists = { it == "/system/fonts/Roboto-Regular.ttf" },
    )
    val parserFactory = PorticoLibassSubtitleParserFactory(controller)
    val fmt = assFormat(id = "3", lang = "eng", label = "English Styled ASS")

    // Simulate Media3 MatroskaExtractor wrapped by PorticoLibassExtractorFactory + SubtitleTranscodingExtractorOutput.
    var capturedOutput: SubtitleTranscodingExtractorOutput? = null
    val fakeExtractor = object : Extractor {
      override fun sniff(input: ExtractorInput): Boolean = true
      override fun init(output: ExtractorOutput) {
        capturedOutput = SubtitleTranscodingExtractorOutput(output, parserFactory)
      }
      override fun read(input: ExtractorInput, seekPosition: PositionHolder): Int = Extractor.RESULT_END_OF_INPUT
      override fun seek(position: Long, timeUs: Long) {
        capturedOutput?.resetSubtitleParsers()
      }
      override fun release() {}
    }
    val wrappedFactory = PorticoLibassExtractorFactory(ExtractorsFactory { arrayOf(fakeExtractor) }, controller)
    val extractor = wrappedFactory.createExtractors()[0]

    val emittedTimesUs = ArrayList<Long>()
    extractor.init(object : ExtractorOutput {
      override fun track(id: Int, type: Int): TrackOutput = object : TrackOutput {
        override fun format(format: Format) {}
        override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int = 0
        override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) {}
        override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) {
          emittedTimesUs.add(timeUs)
        }
      }
      override fun endTracks() {}
      override fun seekMap(seekMap: SeekMap) {}
    })

    val textTrack = capturedOutput!!.track(3, C.TRACK_TYPE_TEXT)
    textTrack.format(fmt)

    fun emitMkvSample(sampleTimeUs: Long, line: String) {
      val bytes = line.toByteArray(Charsets.UTF_8)
      textTrack.sampleData(ParsableByteArray(bytes), bytes.size)
      textTrack.sampleMetadata(sampleTimeUs, C.BUFFER_FLAG_KEY_FRAME, bytes.size, 0, null)
    }

    // Samples extracted BEFORE activateEmbeddedTrack (TRACK_TYPE_TEXT initially disabled during prepare),
    // including duplicate ReadOrder=0 across distinct dialogue lines!
    emitMkvSample(0L, "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,T=000s")
    emitMkvSample(10_000_000L, "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,T=010s")
    assertEquals(listOf(0L, 10_000_000L), emittedTimesUs)
    assertEquals("no chunks fed before activation", 0, backend.chunks.size)

    // Activate embedded track: pre-extracted chunks replay immediately with deduplicated ReadOrders!
    val transcodedFmt = fmt.buildUpon()
        .setSampleMimeType(MimeTypes.APPLICATION_MEDIA3_CUES)
        .setCodecs(MimeTypes.TEXT_SSA)
        .build()
    assertTrue(controller.activateEmbeddedTrack(transcodedFmt, offsetMs = 0L))
    assertEquals(2, backend.chunks.size)
    assertEquals(0L, backend.chunks[0].timecodeMs)
    assertEquals(9_000L, backend.chunks[0].durationMs)
    assertEquals("0,0,Default,,0,0,0,,T=000s", String(backend.chunks[0].data, Charsets.UTF_8))
    assertEquals(10_000L, backend.chunks[1].timecodeMs)
    assertEquals(9_000L, backend.chunks[1].durationMs)
    assertEquals("1,0,Default,,0,0,0,,T=010s", String(backend.chunks[1].data, Charsets.UTF_8))

    // Continuous extraction during playback streams directly into libass with exact timestamps!
    emitMkvSample(20_000_000L, "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,T=020s")
    assertEquals(3, backend.chunks.size)
    assertEquals(20_000L, backend.chunks[2].timecodeMs)
    assertEquals("2,0,Default,,0,0,0,,T=020s", String(backend.chunks[2].data, Charsets.UTF_8))

    // Media3 MatroskaExtractor backward seek re-extracts earlier samples WITHOUT calling resetSubtitleParsers().
    // Re-emitted identical timed events must NOT be rewritten with a new ReadOrder or fed twice!
    emitMkvSample(10_000_000L, "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,T=010s")
    assertEquals("backward seek without parser reset must not duplicate lines", 3, backend.chunks.size)

    // Seek reset flushes libass and replays cached chunks cleanly so seeking backwards/forwards works.
    val flushesBefore = backend.flushCount
    backend.chunks.clear()
    extractor.seek(0L, 10_000_000L)
    assertEquals(flushesBefore + 1, backend.flushCount)
    assertEquals(3, backend.chunks.size)
    assertEquals(0L, backend.chunks[0].timecodeMs)
    assertEquals(10_000L, backend.chunks[1].timecodeMs)
    assertEquals(20_000L, backend.chunks[2].timecodeMs)

    // Track switch (disable -> re-activate) replays cached chunks immediately without losing playback cues!
    controller.disable()
    backend.chunks.clear()
    assertTrue(controller.activateEmbeddedTrack(transcodedFmt, offsetMs = 0L))
    assertEquals(3, backend.chunks.size)
    assertEquals(20_000L, backend.chunks[2].timecodeMs)

    // Further extraction after re-activation continues streaming cleanly.
    emitMkvSample(40_000_000L, "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,T=040s")
    assertEquals(4, backend.chunks.size)
    assertEquals(40_000L, backend.chunks[3].timecodeMs)

    controller.release()
  }

  @Test
  fun onPlaybackCuesDeduplicatesOverlappingCuesAndDuplicateReadOrderWithoutShiftingStartTime() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(
        backend = backend,
        mainPoster = { it.run() },
        workerExecutor = Executor { it.run() },
        fontFileExists = { it == "/system/fonts/Roboto-Regular.ttf" },
    )
    val factory = PorticoLibassSubtitleParserFactory(controller)
    val fmt = assFormat()
    val parser = factory.create(fmt)
    assertTrue(controller.activateEmbeddedTrack(fmt, offsetMs = 0L))

    val cuesA = ArrayList<CuesWithTiming>()
    val sampleA = "Dialogue: 0:00:00:00,0:00:05:00,0,0,Sign,,0,0,0,,SIGN".toByteArray(Charsets.UTF_8)
    parser.parse(sampleA, 0, sampleA.size, SubtitleParser.OutputOptions.allCues()) { cuesA.add(it) }

    val cuesB = ArrayList<CuesWithTiming>()
    val sampleB = "Dialogue: 0:00:00:00,0:00:09:00,0,0,Default,,0,0,0,,DIALOGUE".toByteArray(Charsets.UTF_8)
    parser.parse(sampleB, 0, sampleB.size, SubtitleParser.OutputOptions.allCues()) { cuesB.add(it) }

    // At t=10s both overlapping cues arrive together with duplicate ReadOrder=0
    controller.onPlaybackCues(CueGroup(cuesA[0].cues + cuesB[0].cues, 10_000_000L))
    assertEquals(2, backend.chunks.size)
    assertEquals(10_000L, backend.chunks[0].timecodeMs)
    assertEquals("0,0,Sign,,0,0,0,,SIGN", String(backend.chunks[0].data, Charsets.UTF_8))
    assertEquals(10_000L, backend.chunks[1].timecodeMs)
    assertEquals("1,0,Default,,0,0,0,,DIALOGUE", String(backend.chunks[1].data, Charsets.UTF_8))

    // At t=15s SIGN ends and TextRenderer re-emits DIALOGUE with presentationTimeUs=15s:
    // DIALOGUE must NOT be re-fed with shifted start time 15s!
    controller.onPlaybackCues(CueGroup(cuesB[0].cues, 15_000_000L))
    assertEquals(2, backend.chunks.size)

    controller.release()
  }

  @Test
  fun embeddedTrackReceivesItsAttachedFontsBeforeTheTrackIsMadeAndKeepsThemWhenTurnedOnAgain() {
    val server = MockWebServer()
    repeat(2) { server.enqueue(MockResponse().setResponseCode(200).setBody(okio.Buffer().write(byteArrayOf(0, 1, 0, 0)))) }
    server.start()
    try {
      val backend = FakeLibassBackend(available = true)
      val controller = PorticoLibassController(
          backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() },
          fontFileExists = { it == "/system/fonts/Roboto-Regular.ttf" },
      )
      val reader = OkHttpDataSource.Factory(OkHttpClient())
      val fonts = listOf("Signs.ttf", "Body.ttf").map { it to server.url("/v1/media/subtitles/g/r/1/fonts/$it").toString() }

      assertTrue(controller.activateEmbeddedTrack(assFormat(), fontUrls = fonts, dataSourceFactory = reader))
      assertEquals(listOf("font:Signs.ttf", "font:Body.ttf", "configure", "track"), backend.steps)
      assertTrue(controller.hasContent)

      controller.disable()
      assertTrue(controller.activateEmbeddedTrack(assFormat(), fontUrls = fonts, dataSourceFactory = reader))
      assertEquals("the same fonts are not fetched twice", 2, server.requestCount)
      assertEquals(1, backend.createCount)

      // Another title's track must not be drawn in these fonts.
      assertTrue(controller.activateEmbeddedTrack(assFormat(id = "9")))
      assertEquals(1, backend.releaseCount)
      assertEquals(2, backend.addedFonts.size)
      controller.release()
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun aSidecarThatGetsNoRendererFailsAndGivesPlainTextBack() {
    val server = MockWebServer()
    server.enqueue(MockResponse().setResponseCode(200).setBody("$sampleHeader\n"))
    server.start()
    try {
      val backend = FakeLibassBackend(available = true).apply { refuseHandle = true }
      val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() })
      var status: String? = null
      controller.loadSidecarUrl(server.url("/a.ass").toString(), OkHttpDataSource.Factory(OkHttpClient()), onStatus = { status = it })
      assertEquals("Styled ASS subtitles could not be loaded.", status)
      assertFalse(controller.isActive)
      assertFalse(controller.hasContent)
      assertFalse("plain-text subtitles must not stay hidden for a script nothing draws", controller.shouldSuppressPlainTextSubtitles)
      controller.release()
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun arrivingDialogueAsksForAnOrdinaryRenderAndDoesNotReportAStateChange() {
    val backend = FakeLibassBackend(available = true)
    val posted = ArrayList<Runnable>()
    val controller = PorticoLibassController(backend = backend, mainPoster = { posted.add(it) }, workerExecutor = Executor { it.run() })
    var states = 0
    var renders = 0
    controller.onStateChanged = { states++ }
    controller.addRenderListener { renders++ }
    fun deliver() { val due = posted.toList(); posted.clear(); due.forEach { it.run() } }

    val key = controller.registerEmbeddedTrack(assFormat())
    assertTrue(controller.activateEmbeddedTrack(assFormat()))
    deliver()
    assertTrue(states > 0)
    states = 0
    renders = 0

    repeat(50) { n ->
      controller.stageExtractedChunk(controller.registerPendingCueChunk(key, "$n,0,Default,,0,0,0,,line $n".toByteArray(), 1_000L))
      controller.commitExtractedSampleTime(n * 1_000_000L)
    }
    deliver()
    assertEquals(50, backend.chunks.size)
    assertEquals("a line extracted ahead of playback changes no state", 0, states)
    assertEquals("requests made before the main thread runs are one render", 1, renders)
    controller.release()
  }

  @Test
  fun mainAndLoaderThreadCallsReturnWhileAFrameIsBeingDrawn() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() })
    val key = controller.registerEmbeddedTrack(assFormat())
    assertTrue(controller.activateEmbeddedTrack(assFormat()))
    val ready = System.currentTimeMillis() + 5_000L
    while (!controller.hasContent && System.currentTimeMillis() < ready) Thread.sleep(5)
    assertTrue(controller.hasContent)

    val drawing = CountDownLatch(1)
    val finish = CountDownLatch(1)
    backend.whileRendering = { drawing.countDown(); finish.await(10, TimeUnit.SECONDS) }
    val target = Bitmap.createBitmap(16, 9, Bitmap.Config.ARGB_8888)
    val renderer = Thread { controller.renderFrame(0L, target, true) }.apply { start() }
    assertTrue(drawing.await(5, TimeUnit.SECONDS))

    val returned = CountDownLatch(1)
    Thread {
      controller.shouldSuppressPlainTextSubtitles
      controller.isAvailable()
      controller.setFrameSize(1280, 720)
      controller.setSubtitleOffsetMs(100L)
      controller.stageExtractedChunk(controller.registerPendingCueChunk(key, "0,0,Default,,0,0,0,,line".toByteArray(), 1_000L))
      controller.commitExtractedSampleTime(0L)
      controller.disable()
      controller.release()
      returned.countDown()
    }.start()
    val free = returned.await(2, TimeUnit.SECONDS)
    val freedEarly = backend.releaseCount
    finish.countDown()
    renderer.join(5_000L)
    assertTrue("a caller waited for the frame", free)
    assertEquals("the handle stays while a frame is drawn with it", 0, freedEarly)
    assertTrue(backend.released.await(5, TimeUnit.SECONDS))
    assertEquals("portico-libass", backend.releaseThread?.name)
    target.recycle()
  }

  @Test
  fun aLineInAnotherScriptAddsAFontAndKeepsTheOnesInUse() {
    val backend = FakeLibassBackend(available = true)
    val latin = "/system/fonts/Roboto-Regular.ttf"
    val arabic = "/system/fonts/NotoNaskhArabic-Regular.ttf"
    val thai = "/system/fonts/NotoSansThai-Regular.ttf"
    val looked = ArrayList<String>()
    val controller = PorticoLibassController(
        backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() },
        fontFileExists = { looked.add(it); it == latin || it == arabic || it == thai },
        readFontFile = { it.toByteArray() },
    )
    val key = controller.registerEmbeddedTrack(assFormat())
    assertTrue(controller.activateEmbeddedTrack(assFormat()))
    val configured = backend.configuredFonts
    val lines = listOf("\u0645\u0631\u062D\u0628\u0627", "\u0E2A\u0E27\u0E31\u0E2A\u0E14\u0E35", "\u0645\u0631\u062D\u0628\u0627 \u0E2A\u0E27", "Hello")
    lines.forEachIndexed { n, text ->
      controller.stageExtractedChunk(controller.registerPendingCueChunk(key, "$n,0,Default,,0,0,0,,$text".toByteArray(), 1_000L))
      controller.commitExtractedSampleTime(n * 1_000_000L)
    }
    assertEquals(4, backend.chunks.size)
    assertEquals(listOf("NotoNaskhArabic-Regular.ttf", "NotoSansThai-Regular.ttf"), backend.addedFonts.map { it.first })
    assertEquals("the default font is not replaced", latin, backend.lastConfiguredFontPath)
    assertEquals("the font set-up is not made again for each line", configured, backend.configuredFonts)
    assertEquals("a font file is looked for once", looked.size, looked.toSet().size)
    controller.release()
  }

  @Test
  fun onlyADeviceWithLittleMemoryLowersTheRendererCaches() {
    for (low in listOf(true, false)) {
      val backend = FakeLibassBackend(available = true)
      val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() }, lowMemory = low)
      assertTrue(controller.loadSidecarData("$sampleHeader\n".toByteArray()))
      assertEquals(if (low) listOf(2_000 to 24) else emptyList<Pair<Int, Int>>(), backend.cacheLimits)
      controller.release()
    }
  }

  /** A recording canvas: the pixels are read after the draw returns, as the system's render thread does. */
  private class RecordingCanvas(target: Bitmap) : Canvas(target) {
    override fun isHardwareAccelerated(): Boolean = true
  }

  @Test
  fun aBufferIsNotDrawnIntoAgainUntilTheFrameThatShowedItHasGone() {
    val backend = FakeLibassBackend(available = true)
    val controller = PorticoLibassController(backend = backend, mainPoster = { it.run() }, workerExecutor = Executor { it.run() })
    assertTrue(controller.loadSidecarData("$sampleHeader\n".toByteArray()))
    val main = org.robolectric.Shadows.shadowOf(Looper.getMainLooper())
    val view = PorticoLibassSubtitleView(RuntimeEnvironment.getApplication())
    view.layout(0, 0, 320, 180)
    view.bind(controller, active = true, positionMs = { 0L }, isPlaying = { false })
    assertTrue(view.awaitRenderIdleForTest())
    main.idle()
    val canvas = RecordingCanvas(Bitmap.createBitmap(320, 180, Bitmap.Config.ARGB_8888))
    fun render() { view.requestRender(force = true); assertTrue(view.awaitRenderIdleForTest()) }

    view.draw(canvas) // the first buffer is recorded
    render()
    view.draw(canvas) // the second replaces it; the first may still be read
    render()
    val (first, second, third) = backend.targets
    assertEquals(3, setOf(first, second, third).size)

    render() // the first is still on its way out, the second recorded, the third waiting to be shown
    assertEquals("no buffer is free, so nothing is drawn", 3, backend.targets.size)
    main.idle() // the frame that showed the first one has been handed over
    assertTrue(view.awaitRenderIdleForTest())
    assertEquals(4, backend.targets.size)
    assertTrue(backend.targets[3] === first)
    assertTrue("the forced request that waited is still forced", backend.lastForced)
    assertEquals(3, view.bufferCountForTest())

    view.clear()
    assertEquals(0, view.bufferCountForTest())
    controller.release()
  }

  private data class ChunkRecord(val data: ByteArray, val timecodeMs: Long, val durationMs: Long)

  private class FakeLibassBackend(private val available: Boolean) : PorticoLibassNative.Backend {
    var createCount = 0
    var flushCount = 0
    var releaseCount = 0
    var renderCalls = 0
    var lastRenderTimeMs = -1L
    @Volatile var lastRenderThread: Thread? = null
    var nextRenderResult = PorticoLibassNative.RENDER_DRAWN
    var lastCodecPrivate: ByteArray? = null
    var lastLoadedData: ByteArray? = null
    var lastFontsDir: String? = null
    var lastConfiguredFontPath: String? = null
    @Volatile var refuseHandle = false
    @Volatile var releaseThread: Thread? = null
    @Volatile var whileRendering: (() -> Unit)? = null
    @Volatile var lastForced = false
    var configuredFonts = 0
    val released = CountDownLatch(1)
    val steps = ArrayList<String>()
    val targets = ArrayList<Bitmap>()
    val cacheLimits = ArrayList<Pair<Int, Int>>()
    val addedFonts = ArrayList<Pair<String, ByteArray>>()
    val chunks = ArrayList<ChunkRecord>()

    override fun isAvailable(): Boolean = available
    override fun create(): Long = if (available && !refuseHandle) (++createCount).toLong() else 0L
    override fun setCacheLimits(handle: Long, glyphMax: Int, bitmapMaxMb: Int) { cacheLimits.add(glyphMax to bitmapMaxMb) }
    override fun setFontsDir(handle: Long, fontsDir: String?) { lastFontsDir = fontsDir }
    override fun addFont(handle: Long, name: String, data: ByteArray) { addedFonts.add(name to data); steps.add("font:$name") }
    override fun configureFonts(handle: Long, defaultFontPath: String?, defaultFamily: String?) { lastConfiguredFontPath = defaultFontPath; configuredFonts++; steps.add("configure") }
    override fun setFrameSize(handle: Long, width: Int, height: Int) {}
    override fun setStorageSize(handle: Long, width: Int, height: Int) {}
    override fun setFontScale(handle: Long, scale: Double) {}
    override fun createTrack(handle: Long): Boolean { steps.add("track"); return true }
    override fun loadData(handle: Long, data: ByteArray): Boolean { lastLoadedData = data; return true }
    override fun processCodecPrivate(handle: Long, data: ByteArray): Boolean { lastCodecPrivate = data; return true }
    override fun processData(handle: Long, data: ByteArray): Boolean = true
    override fun processChunk(handle: Long, data: ByteArray, timecodeMs: Long, durationMs: Long): Boolean {
      chunks.add(ChunkRecord(data, timecodeMs, durationMs))
      return true
    }
    override fun flushEvents(handle: Long) { flushCount++ }
    override fun renderFrame(handle: Long, timeMs: Long, bitmap: Bitmap, forceRender: Boolean): Int {
      renderCalls++
      lastRenderTimeMs = timeMs
      lastRenderThread = Thread.currentThread()
      targets.add(bitmap)
      lastForced = forceRender
      whileRendering?.invoke()
      return nextRenderResult
    }
    override fun release(handle: Long) { releaseCount++; releaseThread = Thread.currentThread(); released.countDown() }
  }
}
