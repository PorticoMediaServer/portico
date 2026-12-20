package tv.getportico.portico.native

import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.audio.AudioRendererEventListener
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.MediaCodecAudioRenderer
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import java.nio.ByteBuffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import tv.getportico.portico.media.PorticoFfmpegAudioDecoder
import tv.getportico.portico.media.PorticoFfmpegAudioDecoderException
import tv.getportico.portico.media.PorticoFfmpegAudioLibrary
import tv.getportico.portico.media.PorticoFfmpegAudioNative
import tv.getportico.portico.media.PorticoFfmpegAudioRenderer

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoFfmpegAudioTest {
  @After
  fun tearDown() {
    PorticoFfmpegAudioLibrary.setAvailabilityOverrideForTest(null)
    PorticoFfmpegAudioLibrary.setNativeCodecSupportOverrideForTest(null)
  }

  @Test
  fun allowlistAndStrictPatentDenylistEnforceLgplPolicy() {
    val allowedMimes = listOf(
        MimeTypes.AUDIO_AC3,
        MimeTypes.AUDIO_ALAC,
        MimeTypes.AUDIO_FLAC,
        MimeTypes.AUDIO_OPUS,
        MimeTypes.AUDIO_VORBIS,
        MimeTypes.AUDIO_MPEG_L2,
        MimeTypes.AUDIO_MPEG,
        MimeTypes.AUDIO_AAC,
        "audio/x-pcm-s16le",
        "audio/x-pcm-s24le",
        "audio/x-pcm-bluray",
        "audio/x-pcm-dvd",
    )
    for (mime in allowedMimes) {
      assertTrue("expected patent-clean MIME allowed: $mime", PorticoFfmpegAudioLibrary.isMimeTypeAllowed(mime))
    }

    val forbiddenMimes = listOf(
        MimeTypes.AUDIO_E_AC3,
        MimeTypes.AUDIO_E_AC3_JOC,
        MimeTypes.AUDIO_TRUEHD,
        "audio/truehd",
        "audio/mlp",
        MimeTypes.AUDIO_DTS,
        MimeTypes.AUDIO_DTS_HD,
        MimeTypes.AUDIO_DTS_EXPRESS,
        MimeTypes.AUDIO_DTS_X,
        "audio/vnd.dts.uhd",
        "audio/x-dca",
        "audio/ec-3",
        "audio/UNKNOWN",
        "",
        null,
    )
    for (mime in forbiddenMimes) {
      assertFalse("expected patented/unsupported MIME rejected: $mime", PorticoFfmpegAudioLibrary.isMimeTypeAllowed(mime))
    }

    for (codec in listOf("ac3", "alac", "flac", "opus", "vorbis", "mp2", "mp3", "aac", "pcm")) {
      assertTrue("expected patent-clean codec allowed: $codec", PorticoFfmpegAudioLibrary.isCodecNameAllowed(codec))
    }
    for (codec in listOf("eac3", "ec-3", "e-ac-3", "truehd", "true-hd", "mlp", "dts", "dca", "dtshd", "dts-hd", "dtsx")) {
      assertFalse("expected patented codec rejected: $codec", PorticoFfmpegAudioLibrary.isCodecNameAllowed(codec))
    }
  }

  @Test
  fun unavailableNativeLibraryDegradesGracefullyWithoutCrashing() {
    PorticoFfmpegAudioLibrary.setAvailabilityOverrideForTest(null)
    // On JVM unit-test hosts, libportico_media_jni.so is absent; isAvailable() must return false cleanly.
    assertFalse(PorticoFfmpegAudioLibrary.isAvailable())
    val ac3 = Format.Builder().setSampleMimeType(MimeTypes.AUDIO_AC3).setChannelCount(6).setSampleRate(48_000).build()
    assertFalse(PorticoFfmpegAudioLibrary.supportsFormat(ac3))
  }

  @Test
  fun rendererSupportsAllowedCodecsRejectsPatentedAndNegotiatesChannelsAndPcmEncoding() {
    PorticoFfmpegAudioLibrary.setAvailabilityOverrideForTest(true)
    val context = RuntimeEnvironment.getApplication()
    val sink = DefaultAudioSink.Builder(context).setEnableFloatOutput(true).build()
    val renderer = PorticoFfmpegAudioRenderer(audioSink = sink)

    // Patent-clean allowed formats are handled
    for (mime in listOf(MimeTypes.AUDIO_AC3, MimeTypes.AUDIO_ALAC, MimeTypes.AUDIO_FLAC, MimeTypes.AUDIO_OPUS, MimeTypes.AUDIO_VORBIS, MimeTypes.AUDIO_MPEG_L2, MimeTypes.AUDIO_MPEG)) {
      val fmt = Format.Builder().setSampleMimeType(mime).setChannelCount(2).setSampleRate(48_000).build()
      val cap = renderer.supportsFormat(fmt)
      assertEquals(
          "expected FORMAT_HANDLED for $mime",
          C.FORMAT_HANDLED,
          RendererCapabilities.getFormatSupport(cap),
      )
    }

    // Patented Dolby/DTS formats MUST ALWAYS be rejected regardless of availability
    for (mime in listOf(MimeTypes.AUDIO_E_AC3, MimeTypes.AUDIO_E_AC3_JOC, MimeTypes.AUDIO_TRUEHD, MimeTypes.AUDIO_DTS, MimeTypes.AUDIO_DTS_HD, MimeTypes.AUDIO_DTS_EXPRESS, MimeTypes.AUDIO_DTS_X)) {
      val fmt = Format.Builder().setSampleMimeType(mime).setChannelCount(6).setSampleRate(48_000).build()
      val cap = renderer.supportsFormat(fmt)
      assertEquals(
          "patented codec $mime must NEVER be handled by LGPL FFmpeg renderer",
          C.FORMAT_UNSUPPORTED_TYPE,
          RendererCapabilities.getFormatSupport(cap),
      )
    }

    // Encrypted streams are refused with FORMAT_UNSUPPORTED_DRM
    val encryptedAc3 = Format.Builder()
        .setSampleMimeType(MimeTypes.AUDIO_AC3)
        .setChannelCount(6)
        .setSampleRate(48_000)
        .setCryptoType(C.CRYPTO_TYPE_FRAMEWORK)
        .build()
    assertEquals(C.FORMAT_UNSUPPORTED_DRM, RendererCapabilities.getFormatSupport(renderer.supportsFormat(encryptedAc3)))
  }

  @Test
  fun outputConfigNegotiatesMultichannelPcmOrStereoDownmixAgainstAudioSink() {
    val ac3FiveOne = Format.Builder()
        .setSampleMimeType(MimeTypes.AUDIO_AC3)
        .setChannelCount(6)
        .setSampleRate(48_000)
        .build()

    // Sink supports 5.1 float directly -> preserves 6ch float PCM
    val multichannelFloat = PorticoFfmpegAudioRenderer.resolveOutputConfig(ac3FiveOne) { pcm ->
      if (pcm.channelCount == 6 && pcm.pcmEncoding == C.ENCODING_PCM_FLOAT) AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY
      else AudioSink.SINK_FORMAT_UNSUPPORTED
    }
    assertEquals(PorticoFfmpegAudioRenderer.OutputConfig(outputFloat = true, maxOutputChannels = 6), multichannelFloat)

    // Sink supports 5.1 16-bit PCM only -> preserves 6ch 16-bit PCM
    val multichannel16 = PorticoFfmpegAudioRenderer.resolveOutputConfig(ac3FiveOne) { pcm ->
      if (pcm.channelCount == 6 && pcm.pcmEncoding == C.ENCODING_PCM_16BIT) AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY
      else AudioSink.SINK_FORMAT_UNSUPPORTED
    }
    assertEquals(PorticoFfmpegAudioRenderer.OutputConfig(outputFloat = false, maxOutputChannels = 6), multichannel16)

    // Stereo-only sink (phone speaker / Bluetooth) -> falls back cleanly to 2ch stereo downmix
    val stereoDownmix = PorticoFfmpegAudioRenderer.resolveOutputConfig(ac3FiveOne) { pcm ->
      if (pcm.channelCount == 2 && pcm.pcmEncoding == C.ENCODING_PCM_16BIT) AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY
      else AudioSink.SINK_FORMAT_UNSUPPORTED
    }
    assertEquals(PorticoFfmpegAudioRenderer.OutputConfig(outputFloat = false, maxOutputChannels = 2), stereoDownmix)

    // Sink supporting nothing -> null (unsupported)
    val unsupported = PorticoFfmpegAudioRenderer.resolveOutputConfig(ac3FiveOne) { AudioSink.SINK_FORMAT_UNSUPPORTED }
    assertNull(unsupported)
  }

  @Test
  fun ffmpegRendererIsInsertedAfterMediaCodecRendererInRenderersFactories() {
    val context = RuntimeEnvironment.getApplication()
    val handler = Handler(Looper.getMainLooper())
    val listener = object : AudioRendererEventListener {}

    // Available -> PorticoFfmpegAudioRenderer appears strictly AFTER MediaCodecAudioRenderer / PorticoGainAudioRenderer
    PorticoFfmpegAudioLibrary.setAvailabilityOverrideForTest(true)
    val videoFactory = PorticoPassthroughRenderers(context, PorticoPassthroughPolicy())
    val videoRenderers = videoFactory.createRenderers(
        handler,
        object : androidx.media3.exoplayer.video.VideoRendererEventListener {},
        listener,
        { _ -> },
        { _ -> },
    )
    val videoAudioRenderers = videoRenderers.filter { it.trackType == C.TRACK_TYPE_AUDIO }
    val mediaCodecIdx = videoAudioRenderers.indexOfFirst { it is MediaCodecAudioRenderer }
    val ffmpegIdx = videoAudioRenderers.indexOfFirst { it is PorticoFfmpegAudioRenderer }
    assertTrue("MediaCodecAudioRenderer must be registered", mediaCodecIdx >= 0)
    assertTrue("PorticoFfmpegAudioRenderer must be registered when available", ffmpegIdx >= 0)
    assertTrue("PorticoFfmpegAudioRenderer must come AFTER MediaCodecAudioRenderer", ffmpegIdx > mediaCodecIdx)

    val musicFactory = PorticoAudioRenderers(context, PorticoAudioGain())
    val musicRenderers = musicFactory.createRenderers(
        handler,
        object : androidx.media3.exoplayer.video.VideoRendererEventListener {},
        listener,
        { _ -> },
        { _ -> },
    )
    val musicAudioRenderers = musicRenderers.filter { it.trackType == C.TRACK_TYPE_AUDIO }
    val gainIdx = musicAudioRenderers.indexOfFirst { it is PorticoGainAudioRenderer }
    val musicFfmpegIdx = musicAudioRenderers.indexOfFirst { it is PorticoFfmpegAudioRenderer }
    assertTrue("PorticoGainAudioRenderer must be registered", gainIdx >= 0)
    assertTrue("PorticoFfmpegAudioRenderer must come AFTER PorticoGainAudioRenderer", musicFfmpegIdx > gainIdx)

    // Unavailable -> PorticoFfmpegAudioRenderer is omitted cleanly
    PorticoFfmpegAudioLibrary.setAvailabilityOverrideForTest(false)
    val fallbackRenderers = videoFactory.createRenderers(
        handler,
        object : androidx.media3.exoplayer.video.VideoRendererEventListener {},
        listener,
        { _ -> },
        { _ -> },
    )
    assertTrue(fallbackRenderers.none { it is PorticoFfmpegAudioRenderer })
  }

  @Test
  fun decoderRefusesPatentedCodecsAndHandlesDecodeGrowResetAndRelease() {
    val fake = FakeAudioBackend()
    for (forbidden in listOf(MimeTypes.AUDIO_E_AC3, MimeTypes.AUDIO_TRUEHD, MimeTypes.AUDIO_DTS, MimeTypes.AUDIO_DTS_HD)) {
      try {
        val fmt = Format.Builder().setSampleMimeType(forbidden).setChannelCount(6).setSampleRate(48_000).build()
        PorticoFfmpegAudioDecoder(fmt, backend = fake)
        fail("Expected PorticoFfmpegAudioDecoder to reject $forbidden")
      } catch (_: PorticoFfmpegAudioDecoderException) {
        // Expected
      }
    }
    assertEquals("forbidden codecs must never invoke native initialize", 0, fake.initCount)

    // Allowed AC-3 decode with buffer-too-small grow retry, seek reset, and deterministic release
    val ac3 = Format.Builder()
        .setSampleMimeType(MimeTypes.AUDIO_AC3)
        .setChannelCount(6)
        .setSampleRate(48_000)
        .build()
    fake.simulateGrowBytes = 80_000
    val decoder = PorticoFfmpegAudioDecoder(
        format = ac3,
        outputFloat = false,
        maxOutputChannels = 2,
        backend = fake,
    )
    assertEquals(1, fake.initCount)
    assertEquals(2, decoder.channelCount)
    assertEquals(48_000, decoder.sampleRate)
    assertEquals(C.ENCODING_PCM_16BIT, decoder.encoding)

    val input = decoder.dequeueInputBuffer()!!
    input.ensureSpaceForWrite(16)
    input.data!!.put(ByteArray(16) { 0x2A })
    input.data!!.flip()
    input.timeUs = 1_250_000L
    decoder.queueInputBuffer(input)

    var output = decoder.dequeueOutputBuffer()
    val deadline = System.currentTimeMillis() + 5_000
    while (output == null && System.currentTimeMillis() < deadline) {
      Thread.sleep(5)
      output = decoder.dequeueOutputBuffer()
    }
    assertNotNull("decoded output buffer should arrive", output)
    assertEquals(1_250_000L, output!!.timeUs)
    assertEquals(80_000, output.data!!.remaining())
    assertEquals("drainPendingOutput should be called after grow", 1, fake.drainCount)
    output.release()

    decoder.flush()
    val afterSeek = decoder.dequeueInputBuffer()!!
    afterSeek.ensureSpaceForWrite(8)
    afterSeek.data!!.put(ByteArray(8) { 0x11 })
    afterSeek.data!!.flip()
    afterSeek.timeUs = 5_000_000L
    fake.simulateGrowBytes = 0
    decoder.queueInputBuffer(afterSeek)

    var seekOutput = decoder.dequeueOutputBuffer()
    while (seekOutput == null && System.currentTimeMillis() < deadline) {
      Thread.sleep(5)
      seekOutput = decoder.dequeueOutputBuffer()
    }
    assertNotNull(seekOutput)
    assertEquals(1, fake.resetCount)
    seekOutput!!.release()

    decoder.release()
    assertEquals("native release must be called once", 1, fake.releaseCount)
  }

  @Test
  fun extradataBuilderFormatsVorbisAlacAndOpusHeaders() {
    // ALAC 24-byte magic cookie wrapped into 36-byte 'alac' atom
    val alac24 = ByteArray(24) { (it + 1).toByte() }
    val alacExtra = PorticoFfmpegAudioDecoder.buildExtraData(MimeTypes.AUDIO_ALAC, listOf(alac24))!!
    assertEquals(36, alacExtra.size)
    assertEquals('a'.code.toByte(), alacExtra[4])
    assertEquals('l'.code.toByte(), alacExtra[5])
    assertEquals('a'.code.toByte(), alacExtra[6])
    assertEquals('c'.code.toByte(), alacExtra[7])
    assertArrayEquals(alac24, alacExtra.copyOfRange(12, 36))

    // Vorbis Xiph-laced header0 + empty comment + header2
    val h0 = ByteArray(30) { 0x01 }
    val h2 = ByteArray(64) { 0x05 }
    val vorbisExtra = PorticoFfmpegAudioDecoder.buildExtraData(MimeTypes.AUDIO_VORBIS, listOf(h0, h2))!!
    assertEquals(2.toByte(), vorbisExtra[0])
    assertEquals(30.toByte(), vorbisExtra[1])
    assertEquals(0.toByte(), vorbisExtra[2])
    assertArrayEquals(h0, vorbisExtra.copyOfRange(3, 33))
    assertArrayEquals(h2, vorbisExtra.copyOfRange(33, 97))

    // Opus passes OpusHead directly
    val opusHead = "OpusHead".toByteArray(Charsets.US_ASCII) + ByteArray(11)
    assertArrayEquals(opusHead, PorticoFfmpegAudioDecoder.buildExtraData(MimeTypes.AUDIO_OPUS, listOf(opusHead)))
  }

  private class FakeAudioBackend : PorticoFfmpegAudioDecoder.Backend {
    var initCount = 0
    var resetCount = 0
    var drainCount = 0
    var releaseCount = 0
    var simulateGrowBytes = 0
    private var outChannels = 2
    private var outRate = 48_000
    private var pendingBytes = 0

    override fun initialize(
      mimeType: String,
      extraData: ByteArray?,
      outputFloat: Boolean,
      maxOutputChannels: Int,
      rawSampleRate: Int,
      rawChannelCount: Int,
    ): Long {
      initCount++
      outChannels = if (maxOutputChannels > 0) minOf(rawChannelCount.coerceAtLeast(2), maxOutputChannels) else rawChannelCount.coerceAtLeast(2)
      outRate = if (rawSampleRate > 0) rawSampleRate else 48_000
      return 1001L
    }

    override fun decode(
      handle: Long,
      inputData: ByteBuffer,
      inputSize: Int,
      outputData: ByteBuffer,
      outputCapacity: Int,
    ): Int {
      if (simulateGrowBytes > outputCapacity) {
        pendingBytes = simulateGrowBytes
        return PorticoFfmpegAudioNative.ERROR_BUFFER_TOO_SMALL
      }
      val written = minOf(1024, outputCapacity)
      for (i in 0 until written) outputData.put(i, 0x33)
      return written
    }

    override fun getPendingOutputSize(handle: Long): Int = pendingBytes

    override fun drainPendingOutput(handle: Long, outputData: ByteBuffer, outputCapacity: Int): Int {
      drainCount++
      val written = minOf(pendingBytes, outputCapacity)
      for (i in 0 until written) outputData.put(i, 0x55)
      pendingBytes = 0
      return written
    }

    override fun reset(handle: Long, extraData: ByteArray?): Long {
      resetCount++
      pendingBytes = 0
      return handle
    }

    override fun release(handle: Long) {
      releaseCount++
    }

    override fun getChannelCount(handle: Long): Int = outChannels
    override fun getSampleRate(handle: Long): Int = outRate
  }
}
