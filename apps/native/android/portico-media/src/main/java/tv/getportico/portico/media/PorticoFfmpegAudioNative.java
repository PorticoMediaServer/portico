package tv.getportico.portico.media;

import java.nio.ByteBuffer;

/**
 * JNI declarations for `src/main/cpp/portico_ffmpeg_audio_jni.c`.
 *
 * <p>Kept as a plain Java utility class with static native methods so JNI symbol names stay
 * unambiguous across Kotlin compiler versions and ProGuard/R8 rules.
 */
public final class PorticoFfmpegAudioNative {
  public static final int ERROR_INVALID = -1;
  public static final int ERROR_DECODE = -2;
  public static final int ERROR_BUFFER_TOO_SMALL = -3;

  private PorticoFfmpegAudioNative() {}

  public static native boolean nativeIsCodecSupported(String mimeType);

  public static native long nativeInitialize(
      String mimeType,
      byte[] extraData,
      boolean outputFloat,
      int maxOutputChannels,
      int rawSampleRate,
      int rawChannelCount);

  public static native int nativeDecode(
      long handle,
      ByteBuffer inputData,
      int inputSize,
      ByteBuffer outputData,
      int outputCapacity);

  public static native int nativeGetPendingOutputSize(long handle);

  public static native int nativeDrainPendingOutput(
      long handle, ByteBuffer outputData, int outputCapacity);

  public static native long nativeReset(long handle, byte[] extraData);

  public static native void nativeRelease(long handle);

  public static native int nativeGetChannelCount(long handle);

  public static native int nativeGetSampleRate(long handle);
}
