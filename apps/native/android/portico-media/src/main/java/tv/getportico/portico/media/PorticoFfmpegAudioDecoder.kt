package tv.getportico.portico.media

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.decoder.DecoderInputBuffer
import androidx.media3.decoder.SimpleDecoder
import androidx.media3.decoder.SimpleDecoderOutputBuffer
import java.nio.ByteBuffer
import java.util.Locale

/**
 * Media3 [SimpleDecoder] wrapping Portico's patent-clean LGPL-2.1 FFmpeg audio JNI bridge
 * (`portico_ffmpeg_audio_jni.c`).
 *
 * Converts planar/s16/s32/float decoded audio via `SwrContext` into interleaved PCM
 * (`ENCODING_PCM_16BIT` or `ENCODING_PCM_FLOAT`), downmixing to [maxOutputChannels] when the
 * downstream `AudioSink` supports fewer channels than the source stream.
 */
class PorticoFfmpegAudioDecoder(
  format: Format,
  numInputBuffers: Int = NUM_BUFFERS,
  numOutputBuffers: Int = NUM_BUFFERS,
  initialInputBufferSize: Int = INITIAL_INPUT_BUFFER_SIZE,
  private val outputFloat: Boolean = false,
  private val maxOutputChannels: Int = 0,
  private val backend: Backend = NativeBackend,
) : SimpleDecoder<DecoderInputBuffer, SimpleDecoderOutputBuffer, PorticoFfmpegAudioDecoderException>(
    @Suppress("UNCHECKED_CAST") (arrayOfNulls<DecoderInputBuffer>(numInputBuffers) as Array<DecoderInputBuffer>),
    @Suppress("UNCHECKED_CAST") (arrayOfNulls<SimpleDecoderOutputBuffer>(numOutputBuffers) as Array<SimpleDecoderOutputBuffer>),
) {
  /** Native bridge abstraction so JVM unit tests can exercise decode/reset/grow/release without `.so`. */
  interface Backend {
    fun initialize(
      mimeType: String,
      extraData: ByteArray?,
      outputFloat: Boolean,
      maxOutputChannels: Int,
      rawSampleRate: Int,
      rawChannelCount: Int,
    ): Long

    fun decode(
      handle: Long,
      inputData: ByteBuffer?,
      inputSize: Int,
      outputData: ByteBuffer,
      outputCapacity: Int,
    ): Int

    fun getPendingOutputSize(handle: Long): Int
    fun drainPendingOutput(handle: Long, outputData: ByteBuffer, outputCapacity: Int): Int
    fun reset(handle: Long, extraData: ByteArray?): Long
    fun release(handle: Long)
    fun getChannelCount(handle: Long): Int
    fun getSampleRate(handle: Long): Int
  }

  private object NativeBackend : Backend {
    override fun initialize(
      mimeType: String,
      extraData: ByteArray?,
      outputFloat: Boolean,
      maxOutputChannels: Int,
      rawSampleRate: Int,
      rawChannelCount: Int,
    ): Long = PorticoFfmpegAudioNative.nativeInitialize(
        mimeType, extraData, outputFloat, maxOutputChannels, rawSampleRate, rawChannelCount)

    override fun decode(
      handle: Long,
      inputData: ByteBuffer?,
      inputSize: Int,
      outputData: ByteBuffer,
      outputCapacity: Int,
    ): Int = PorticoFfmpegAudioNative.nativeDecode(handle, inputData, inputSize, outputData, outputCapacity)

    override fun getPendingOutputSize(handle: Long): Int =
        PorticoFfmpegAudioNative.nativeGetPendingOutputSize(handle)

    override fun drainPendingOutput(handle: Long, outputData: ByteBuffer, outputCapacity: Int): Int =
        PorticoFfmpegAudioNative.nativeDrainPendingOutput(handle, outputData, outputCapacity)

    override fun reset(handle: Long, extraData: ByteArray?): Long =
        PorticoFfmpegAudioNative.nativeReset(handle, extraData)

    override fun release(handle: Long) = PorticoFfmpegAudioNative.nativeRelease(handle)

    override fun getChannelCount(handle: Long): Int =
        PorticoFfmpegAudioNative.nativeGetChannelCount(handle)

    override fun getSampleRate(handle: Long): Int =
        PorticoFfmpegAudioNative.nativeGetSampleRate(handle)
  }

  val encoding: Int = if (outputFloat) C.ENCODING_PCM_FLOAT else C.ENCODING_PCM_16BIT

  private val mimeType: String
  private val extraData: ByteArray?
  @Volatile private var nativeHandle: Long = 0L
  @Volatile private var hasOutputFormat = false

  @Volatile var channelCount: Int = resolveInitialChannelCount(format.channelCount, maxOutputChannels)
    private set

  @Volatile var sampleRate: Int = if (format.sampleRate > 0) format.sampleRate else 48_000
    private set

  init {
    try {
      val mime = format.sampleMimeType
      if (mime == null || !PorticoFfmpegAudioLibrary.isMimeTypeAllowed(mime)) {
        throw PorticoFfmpegAudioDecoderException(
            "Refused unsupported or patent-restricted audio codec: $mime")
      }
      if (backend === NativeBackend && !PorticoFfmpegAudioLibrary.isAvailable()) {
        throw PorticoFfmpegAudioDecoderException("Portico LGPL FFmpeg audio native library is unavailable.")
      }
      mimeType = mime
      extraData = buildExtraData(mime, format.initializationData)
      val handle = backend.initialize(
          mimeType = mime,
          extraData = extraData,
          outputFloat = outputFloat,
          maxOutputChannels = maxOutputChannels,
          rawSampleRate = if (format.sampleRate > 0) format.sampleRate else 0,
          rawChannelCount = if (format.channelCount > 0) format.channelCount else 0,
      )
      if (handle == 0L) {
        throw PorticoFfmpegAudioDecoderException("Failed to initialize LGPL FFmpeg decoder for $mime.")
      }
      nativeHandle = handle
      val nativeCh = backend.getChannelCount(handle)
      val nativeRate = backend.getSampleRate(handle)
      if (nativeCh > 0) channelCount = nativeCh
      if (nativeRate > 0) sampleRate = nativeRate
      setInitialInputBufferSize(initialInputBufferSize)
    } catch (e: Throwable) {
      // SimpleDecoder's constructor starts its decode thread; stop it if init fails.
      super.release()
      throw e
    }
  }

  override fun getName(): String = "PorticoFfmpegAudioDecoder"

  override fun createInputBuffer(): DecoderInputBuffer =
      DecoderInputBuffer(DecoderInputBuffer.BUFFER_REPLACEMENT_MODE_DIRECT)

  override fun createOutputBuffer(): SimpleDecoderOutputBuffer =
      SimpleDecoderOutputBuffer { buffer -> releaseOutputBuffer(buffer) }

  override fun createUnexpectedDecodeException(error: Throwable): PorticoFfmpegAudioDecoderException =
      PorticoFfmpegAudioDecoderException("Unexpected LGPL FFmpeg audio decode error", error)

  override fun decode(
    inputBuffer: DecoderInputBuffer,
    outputBuffer: SimpleDecoderOutputBuffer,
    reset: Boolean,
  ): PorticoFfmpegAudioDecoderException? {
    val handle = nativeHandle
    if (handle == 0L) {
      return PorticoFfmpegAudioDecoderException("Decoder has already been released.")
    }
    if (reset) {
      val next = backend.reset(handle, extraData)
      if (next == 0L) {
        return PorticoFfmpegAudioDecoderException("Failed to reset LGPL FFmpeg audio decoder.")
      }
      nativeHandle = next
    }
    val isEos = inputBuffer.isEndOfStream
    val inputData = inputBuffer.data
    val inputSize = inputData?.limit() ?: 0
    if (!isEos && (inputData == null || inputSize <= 0)) {
      outputBuffer.init(inputBuffer.timeUs, 0)
      outputBuffer.shouldBeSkipped = true
      return null
    }

    val initialCapacity = if (outputFloat) OUTPUT_BUFFER_SIZE_32BIT else OUTPUT_BUFFER_SIZE_16BIT
    var outData = outputBuffer.init(inputBuffer.timeUs, initialCapacity)
    var result = if (isEos) {
      backend.decode(nativeHandle, null, 0, outData, initialCapacity)
    } else {
      backend.decode(nativeHandle, inputData, inputSize, outData, initialCapacity)
    }
    if (result == PorticoFfmpegAudioNative.ERROR_BUFFER_TOO_SMALL) {
      val needed = backend.getPendingOutputSize(nativeHandle)
      if (needed <= 0) {
        return PorticoFfmpegAudioDecoderException("Invalid pending PCM output size: $needed")
      }
      outData = outputBuffer.grow(needed)
      result = backend.drainPendingOutput(nativeHandle, outData, needed)
    }
    if (result < 0) {
      return PorticoFfmpegAudioDecoderException("LGPL FFmpeg decode failed (code=$result, mime=$mimeType)")
    }

    if (!hasOutputFormat && result > 0) {
      val ch = backend.getChannelCount(nativeHandle)
      val sr = backend.getSampleRate(nativeHandle)
      if (ch > 0 && sr > 0) {
        channelCount = ch
        sampleRate = sr
        hasOutputFormat = true
      }
    }

    outData.position(0)
    outData.limit(result)
    if (result == 0) {
      outputBuffer.shouldBeSkipped = true
    }
    return null
  }

  override fun release() {
    super.release()
    val handle = nativeHandle
    nativeHandle = 0L
    if (handle != 0L) {
      backend.release(handle)
    }
  }

  companion object {
    private const val NUM_BUFFERS = 16
    private const val INITIAL_INPUT_BUFFER_SIZE = 5760
    private const val OUTPUT_BUFFER_SIZE_16BIT = 65536
    private const val OUTPUT_BUFFER_SIZE_32BIT = OUTPUT_BUFFER_SIZE_16BIT * 2

    private fun resolveInitialChannelCount(sourceChannels: Int, maxOutputChannels: Int): Int {
      val base = if (sourceChannels > 0) sourceChannels else 2
      return if (maxOutputChannels > 0) minOf(base, maxOutputChannels) else base
    }

    /**
     * Converts Media3's `Format.initializationData` into the extradata byte layout expected by
     * FFmpeg's audio decoders (Xiph-laced headers for Vorbis, magic cookie for ALAC, `OpusHead`
     * for Opus, `AudioSpecificConfig` for AAC, STREAMINFO for FLAC).
     */
    fun buildExtraData(mimeType: String, initializationData: List<ByteArray>): ByteArray? {
      if (initializationData.isEmpty()) return null
      return when (mimeType.trim().lowercase(Locale.ROOT)) {
        MimeTypes.AUDIO_AAC, MimeTypes.AUDIO_OPUS, MimeTypes.AUDIO_FLAC ->
            initializationData[0].takeIf { it.isNotEmpty() }
        MimeTypes.AUDIO_ALAC -> buildAlacExtraData(initializationData)
        MimeTypes.AUDIO_VORBIS -> buildVorbisExtraData(initializationData)
        else -> null
      }
    }

    private fun buildAlacExtraData(initializationData: List<ByteArray>): ByteArray? {
      val raw = initializationData[0]
      if (raw.isEmpty()) return null
      // FFmpeg's ALAC decoder expects either a 36-byte full 'alac' atom or a 24-byte magic cookie.
      // If Media3 already passed the 24-byte cookie (without the 12-byte atom header), wrap it
      // in a standard 36-byte 'alac' atom so all FFmpeg versions accept it reliably.
      if (raw.size == 24) {
        val wrapped = ByteArray(36)
        wrapped[3] = 36 // atom size (big-endian)
        wrapped[4] = 'a'.code.toByte()
        wrapped[5] = 'l'.code.toByte()
        wrapped[6] = 'a'.code.toByte()
        wrapped[7] = 'c'.code.toByte()
        // bytes 8..11: version/flags = 0
        System.arraycopy(raw, 0, wrapped, 12, 24)
        return wrapped
      }
      return raw
    }

    private fun buildVorbisExtraData(initializationData: List<ByteArray>): ByteArray? {
      if (initializationData.size < 2) return initializationData[0].takeIf { it.isNotEmpty() }
      val header0 = initializationData[0]
      val header2 = initializationData[1]
      if (header0.isEmpty() || header2.isEmpty()) return null
      // Xiph lacing: 2 (number of laced packets - 1), header0 size, header1 size (0),
      // then header0 bytes followed by header2 bytes.
      val lace0Count = header0.size / 255 + 1
      val extra = ByteArray(1 + lace0Count + 1 + header0.size + header2.size)
      var offset = 0
      extra[offset++] = 2
      var remaining = header0.size
      while (remaining >= 255) {
        extra[offset++] = 0xFF.toByte()
        remaining -= 255
      }
      extra[offset++] = remaining.toByte()
      extra[offset++] = 0 // empty comment header
      System.arraycopy(header0, 0, extra, offset, header0.size)
      offset += header0.size
      System.arraycopy(header2, 0, extra, offset, header2.size)
      return extra
    }
  }
}
