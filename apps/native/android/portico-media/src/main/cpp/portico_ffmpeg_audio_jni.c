/*
 * Patent-clean LGPL-2.1 FFmpeg audio decoder JNI bridge for Android Media3.
 *
 * STRICT PATENT & LICENSING POLICY:
 *   Only expired-patent and open/PCM software audio decoders are permitted:
 *     ac3 (Dolby Digital — patents expired 2017), alac, flac, opus, vorbis,
 *     mp2, mp3, aac (fallback only), pcm_s16le, pcm_s24le, pcm_bluray, pcm_dvd.
 *   Patented software decoders (eac3 / E-AC-3, truehd, mlp, dts / dca) are
 *   EXPLICITLY DENIED here as well as in Kotlin/Java and FFmpeg configure flags.
 */
#include <ctype.h>
#include <jni.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavutil/avutil.h>
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/mem.h>
#include <libavutil/samplefmt.h>
#include <libswresample/swresample.h>

#define PORTICO_AUDIO_ERROR_INVALID (-1)
#define PORTICO_AUDIO_ERROR_DECODE (-2)
#define PORTICO_AUDIO_ERROR_BUFFER_TOO_SMALL (-3)

/* Maximum decoded PCM bytes buffered per single input packet (8 MiB safety cap). */
#define PORTICO_AUDIO_MAX_PACKET_PCM_BYTES (8 * 1024 * 1024)

typedef struct PorticoFfmpegAudioContext {
    AVCodecContext *codec_ctx;
    SwrContext *swr_ctx;
    AVFrame *frame;
    AVPacket *packet;

    int output_float;
    int max_output_channels;
    int configured_out_channels;
    int configured_out_rate;

    int swr_in_rate;
    enum AVSampleFormat swr_in_fmt;
    AVChannelLayout swr_in_layout;
    AVChannelLayout swr_out_layout;
    int swr_initialized;

    uint8_t *pcm_buf;
    size_t pcm_capacity;
    size_t pcm_len;
} PorticoFfmpegAudioContext;

static int ascii_strcasecmp(const char *a, const char *b) {
    if (!a || !b) {
        return a == b ? 0 : (a ? 1 : -1);
    }
    while (*a && *b) {
        int ca = tolower((unsigned char)*a);
        int cb = tolower((unsigned char)*b);
        if (ca != cb) {
            return ca - cb;
        }
        a++;
        b++;
    }
    return tolower((unsigned char)*a) - tolower((unsigned char)*b);
}

static int ascii_contains_ci(const char *haystack, const char *needle) {
    if (!haystack || !needle || !*needle) {
        return 0;
    }
    size_t needle_len = strlen(needle);
    for (const char *p = haystack; *p; p++) {
        size_t i = 0;
        while (i < needle_len && p[i] &&
               tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            i++;
        }
        if (i == needle_len) {
            return 1;
        }
    }
    return 0;
}

static int is_forbidden_mime(const char *mime) {
    if (!mime || !*mime) {
        return 1;
    }
    if (ascii_strcasecmp(mime, "audio/eac3") == 0 ||
        ascii_strcasecmp(mime, "audio/eac3-joc") == 0 ||
        ascii_strcasecmp(mime, "audio/true-hd") == 0 ||
        ascii_strcasecmp(mime, "audio/truehd") == 0 ||
        ascii_strcasecmp(mime, "audio/mlp") == 0 ||
        ascii_strcasecmp(mime, "audio/vnd.dts") == 0 ||
        ascii_strcasecmp(mime, "audio/vnd.dts.hd") == 0 ||
        ascii_strcasecmp(mime, "audio/vnd.dts.hd;profile=lbr") == 0 ||
        ascii_strcasecmp(mime, "audio/vnd.dts.uhd") == 0 ||
        ascii_strcasecmp(mime, "audio/vnd.dts.uhd;profile=p2") == 0) {
        return 1;
    }
    /* Defense-in-depth substring guard against parameterized patented Dolby/DTS MIME strings. */
    if (ascii_contains_ci(mime, "eac3") ||
        ascii_contains_ci(mime, "ec-3") ||
        ascii_contains_ci(mime, "true-hd") ||
        ascii_contains_ci(mime, "truehd") ||
        ascii_contains_ci(mime, "mlp") ||
        ascii_contains_ci(mime, "dts") ||
        ascii_contains_ci(mime, "dca")) {
        return 1;
    }
    return 0;
}

static int is_forbidden_codec_id(enum AVCodecID codec_id) {
    switch (codec_id) {
    case AV_CODEC_ID_EAC3:
    case AV_CODEC_ID_TRUEHD:
    case AV_CODEC_ID_MLP:
    case AV_CODEC_ID_DTS:
        return 1;
    default:
        return 0;
    }
}

static enum AVCodecID allowed_codec_id_for_mime(const char *mime) {
    if (is_forbidden_mime(mime)) {
        return AV_CODEC_ID_NONE;
    }
    if (ascii_strcasecmp(mime, "audio/ac3") == 0) {
        return AV_CODEC_ID_AC3;
    }
    if (ascii_strcasecmp(mime, "audio/alac") == 0) {
        return AV_CODEC_ID_ALAC;
    }
    if (ascii_strcasecmp(mime, "audio/flac") == 0) {
        return AV_CODEC_ID_FLAC;
    }
    if (ascii_strcasecmp(mime, "audio/opus") == 0) {
        return AV_CODEC_ID_OPUS;
    }
    if (ascii_strcasecmp(mime, "audio/vorbis") == 0) {
        return AV_CODEC_ID_VORBIS;
    }
    if (ascii_strcasecmp(mime, "audio/mpeg-L2") == 0) {
        return AV_CODEC_ID_MP2;
    }
    if (ascii_strcasecmp(mime, "audio/mpeg") == 0) {
        return AV_CODEC_ID_MP3;
    }
    if (ascii_strcasecmp(mime, "audio/mp4a-latm") == 0) {
        return AV_CODEC_ID_AAC;
    }
    if (ascii_strcasecmp(mime, "audio/x-pcm-s16le") == 0) {
        return AV_CODEC_ID_PCM_S16LE;
    }
    if (ascii_strcasecmp(mime, "audio/x-pcm-s24le") == 0) {
        return AV_CODEC_ID_PCM_S24LE;
    }
    if (ascii_strcasecmp(mime, "audio/x-pcm-bluray") == 0) {
        return AV_CODEC_ID_PCM_BLURAY;
    }
    if (ascii_strcasecmp(mime, "audio/x-pcm-dvd") == 0) {
        return AV_CODEC_ID_PCM_DVD;
    }
    return AV_CODEC_ID_NONE;
}

static void free_context(PorticoFfmpegAudioContext *ctx) {
    if (!ctx) {
        return;
    }
    if (ctx->swr_initialized) {
        av_channel_layout_uninit(&ctx->swr_in_layout);
        av_channel_layout_uninit(&ctx->swr_out_layout);
        ctx->swr_initialized = 0;
    }
    if (ctx->swr_ctx) {
        swr_free(&ctx->swr_ctx);
    }
    if (ctx->frame) {
        av_frame_free(&ctx->frame);
    }
    if (ctx->packet) {
        av_packet_free(&ctx->packet);
    }
    if (ctx->codec_ctx) {
        avcodec_free_context(&ctx->codec_ctx);
    }
    if (ctx->pcm_buf) {
        av_free(ctx->pcm_buf);
        ctx->pcm_buf = NULL;
    }
    free(ctx);
}

static int ensure_pcm_capacity(PorticoFfmpegAudioContext *ctx, size_t needed) {
    if (needed > PORTICO_AUDIO_MAX_PACKET_PCM_BYTES) {
        return 0;
    }
    if (needed <= ctx->pcm_capacity) {
        return 1;
    }
    size_t next = ctx->pcm_capacity > 0 ? ctx->pcm_capacity : 16384;
    while (next < needed) {
        if (next > PORTICO_AUDIO_MAX_PACKET_PCM_BYTES / 2) {
            next = needed;
            break;
        }
        next *= 2;
    }
    uint8_t *resized = (uint8_t *)av_realloc(ctx->pcm_buf, next);
    if (!resized) {
        return 0;
    }
    ctx->pcm_buf = resized;
    ctx->pcm_capacity = next;
    return 1;
}

static int ensure_resampler(PorticoFfmpegAudioContext *ctx, const AVFrame *frame) {
    int in_rate = frame->sample_rate > 0 ? frame->sample_rate : ctx->codec_ctx->sample_rate;
    if (in_rate <= 0) {
        return -1;
    }
    enum AVSampleFormat in_fmt = (enum AVSampleFormat)frame->format;
    if (in_fmt == AV_SAMPLE_FMT_NONE) {
        in_fmt = ctx->codec_ctx->sample_fmt;
    }
    if (in_fmt == AV_SAMPLE_FMT_NONE) {
        return -1;
    }

    AVChannelLayout in_layout = {0};
    int copy_ok = 0;
    if (frame->ch_layout.nb_channels > 0 && frame->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC) {
        copy_ok = av_channel_layout_copy(&in_layout, &frame->ch_layout) == 0;
    } else if (frame->ch_layout.nb_channels > 0) {
        av_channel_layout_default(&in_layout, frame->ch_layout.nb_channels);
        copy_ok = 1;
    } else if (ctx->codec_ctx->ch_layout.nb_channels > 0) {
        if (ctx->codec_ctx->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC) {
            copy_ok = av_channel_layout_copy(&in_layout, &ctx->codec_ctx->ch_layout) == 0;
        } else {
            av_channel_layout_default(&in_layout, ctx->codec_ctx->ch_layout.nb_channels);
            copy_ok = 1;
        }
    }
    if (!copy_ok || in_layout.nb_channels <= 0) {
        av_channel_layout_uninit(&in_layout);
        return -1;
    }

    int out_channels = ctx->configured_out_channels > 0
        ? ctx->configured_out_channels
        : in_layout.nb_channels;
    if (ctx->max_output_channels > 0 && out_channels > ctx->max_output_channels) {
        out_channels = ctx->max_output_channels;
    }
    if (out_channels <= 0) {
        out_channels = in_layout.nb_channels;
    }
    AVChannelLayout out_layout = {0};
    if (out_channels == in_layout.nb_channels && in_layout.order != AV_CHANNEL_ORDER_UNSPEC) {
        if (av_channel_layout_copy(&out_layout, &in_layout) != 0) {
            av_channel_layout_uninit(&in_layout);
            return -1;
        }
    } else {
        av_channel_layout_default(&out_layout, out_channels);
    }

    int unchanged = ctx->swr_initialized &&
                    ctx->swr_ctx != NULL &&
                    ctx->swr_in_rate == in_rate &&
                    ctx->swr_in_fmt == in_fmt &&
                    av_channel_layout_compare(&ctx->swr_in_layout, &in_layout) == 0 &&
                    av_channel_layout_compare(&ctx->swr_out_layout, &out_layout) == 0;
    if (unchanged) {
        av_channel_layout_uninit(&in_layout);
        av_channel_layout_uninit(&out_layout);
        return 0;
    }

    enum AVSampleFormat out_fmt = ctx->output_float ? AV_SAMPLE_FMT_FLT : AV_SAMPLE_FMT_S16;
    SwrContext *next_swr = NULL;
    int ret = swr_alloc_set_opts2(
        &next_swr,
        &out_layout,
        out_fmt,
        in_rate,
        &in_layout,
        in_fmt,
        in_rate,
        0,
        NULL);
    if (ret < 0 || !next_swr) {
        av_channel_layout_uninit(&in_layout);
        av_channel_layout_uninit(&out_layout);
        return -1;
    }
    ret = swr_init(next_swr);
    if (ret < 0) {
        swr_free(&next_swr);
        av_channel_layout_uninit(&in_layout);
        av_channel_layout_uninit(&out_layout);
        return -1;
    }

    if (ctx->swr_initialized) {
        av_channel_layout_uninit(&ctx->swr_in_layout);
        av_channel_layout_uninit(&ctx->swr_out_layout);
    }
    if (ctx->swr_ctx) {
        swr_free(&ctx->swr_ctx);
    }
    ctx->swr_ctx = next_swr;
    ctx->swr_in_rate = in_rate;
    ctx->swr_in_fmt = in_fmt;
    ctx->swr_in_layout = in_layout;
    ctx->swr_out_layout = out_layout;
    ctx->swr_initialized = 1;
    ctx->configured_out_channels = out_channels;
    ctx->configured_out_rate = in_rate;
    return 0;
}

static int apply_extradata(JNIEnv *env, AVCodecContext *codec_ctx, jbyteArray extra_data) {
    if (codec_ctx->extradata) {
        av_freep(&codec_ctx->extradata);
        codec_ctx->extradata_size = 0;
    }
    if (!extra_data) {
        return 1;
    }
    jsize len = (*env)->GetArrayLength(env, extra_data);
    if (len <= 0) {
        return 1;
    }
    uint8_t *buf = (uint8_t *)av_mallocz((size_t)len + AV_INPUT_BUFFER_PADDING_SIZE);
    if (!buf) {
        return 0;
    }
    (*env)->GetByteArrayRegion(env, extra_data, 0, len, (jbyte *)buf);
    codec_ctx->extradata = buf;
    codec_ctx->extradata_size = (int)len;
    return 1;
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeIsCodecSupported(
    JNIEnv *env, jclass clazz, jstring mime_type) {
    (void)clazz;
    if (!mime_type) {
        return JNI_FALSE;
    }
    const char *mime = (*env)->GetStringUTFChars(env, mime_type, NULL);
    if (!mime) {
        return JNI_FALSE;
    }
    enum AVCodecID codec_id = allowed_codec_id_for_mime(mime);
    (*env)->ReleaseStringUTFChars(env, mime_type, mime);
    if (codec_id == AV_CODEC_ID_NONE || is_forbidden_codec_id(codec_id)) {
        return JNI_FALSE;
    }
    const AVCodec *codec = avcodec_find_decoder(codec_id);
    return codec != NULL ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jlong JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeInitialize(
    JNIEnv *env,
    jclass clazz,
    jstring mime_type,
    jbyteArray extra_data,
    jboolean output_float,
    jint max_output_channels,
    jint raw_sample_rate,
    jint raw_channel_count) {
    (void)clazz;
    if (!mime_type) {
        return 0;
    }
    const char *mime = (*env)->GetStringUTFChars(env, mime_type, NULL);
    if (!mime) {
        return 0;
    }
    enum AVCodecID codec_id = allowed_codec_id_for_mime(mime);
    (*env)->ReleaseStringUTFChars(env, mime_type, mime);

    if (codec_id == AV_CODEC_ID_NONE || is_forbidden_codec_id(codec_id)) {
        return 0;
    }
    const AVCodec *codec = avcodec_find_decoder(codec_id);
    if (!codec) {
        return 0;
    }

    PorticoFfmpegAudioContext *ctx =
        (PorticoFfmpegAudioContext *)calloc(1, sizeof(PorticoFfmpegAudioContext));
    if (!ctx) {
        return 0;
    }
    ctx->output_float = output_float == JNI_TRUE ? 1 : 0;
    ctx->max_output_channels = max_output_channels > 0 ? (int)max_output_channels : 0;

    ctx->codec_ctx = avcodec_alloc_context3(codec);
    ctx->frame = av_frame_alloc();
    ctx->packet = av_packet_alloc();
    if (!ctx->codec_ctx || !ctx->frame || !ctx->packet) {
        free_context(ctx);
        return 0;
    }

    if (raw_sample_rate > 0) {
        ctx->codec_ctx->sample_rate = (int)raw_sample_rate;
        ctx->configured_out_rate = (int)raw_sample_rate;
    }
    if (raw_channel_count > 0) {
        av_channel_layout_default(&ctx->codec_ctx->ch_layout, (int)raw_channel_count);
        int out_ch = (int)raw_channel_count;
        if (ctx->max_output_channels > 0 && out_ch > ctx->max_output_channels) {
            out_ch = ctx->max_output_channels;
        }
        ctx->configured_out_channels = out_ch;
    }

    if (!apply_extradata(env, ctx->codec_ctx, extra_data)) {
        free_context(ctx);
        return 0;
    }

    if (avcodec_open2(ctx->codec_ctx, codec, NULL) < 0) {
        free_context(ctx);
        return 0;
    }

    if (ctx->codec_ctx->sample_rate > 0) {
        ctx->configured_out_rate = ctx->codec_ctx->sample_rate;
    }
    if (ctx->codec_ctx->ch_layout.nb_channels > 0) {
        int out_ch = ctx->codec_ctx->ch_layout.nb_channels;
        if (ctx->max_output_channels > 0 && out_ch > ctx->max_output_channels) {
            out_ch = ctx->max_output_channels;
        }
        ctx->configured_out_channels = out_ch;
    }

    return (jlong)(intptr_t)ctx;
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeDecode(
    JNIEnv *env,
    jclass clazz,
    jlong handle,
    jobject input_buffer,
    jint input_size,
    jobject output_buffer,
    jint output_capacity) {
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx || !ctx->codec_ctx || !output_buffer || output_capacity < 0) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }
    if (input_size < 0) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }
    int is_eos_drain = (input_buffer == NULL && input_size == 0);
    if (!is_eos_drain && input_size == 0) {
        ctx->pcm_len = 0;
        return 0;
    }
    if (!is_eos_drain && !input_buffer) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }

    uint8_t *in_ptr = is_eos_drain
        ? NULL
        : (uint8_t *)(*env)->GetDirectBufferAddress(env, input_buffer);
    uint8_t *out_ptr = (uint8_t *)(*env)->GetDirectBufferAddress(env, output_buffer);
    if ((!is_eos_drain && !in_ptr) || !out_ptr) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }

    ctx->pcm_len = 0;
    int send_ret;
    if (is_eos_drain) {
        send_ret = avcodec_send_packet(ctx->codec_ctx, NULL);
    } else {
        av_packet_unref(ctx->packet);
        ctx->packet->data = in_ptr;
        ctx->packet->size = (int)input_size;
        send_ret = avcodec_send_packet(ctx->codec_ctx, ctx->packet);
        ctx->packet->data = NULL;
        ctx->packet->size = 0;
    }
    if (send_ret == AVERROR_INVALIDDATA) {
        /* Corrupt OTA or damaged audio packet: flush and skip instead of ending playback. */
        avcodec_flush_buffers(ctx->codec_ctx);
        ctx->pcm_len = 0;
        return 0;
    }
    if (send_ret < 0 && send_ret != AVERROR(EAGAIN) && send_ret != AVERROR_EOF) {
        return PORTICO_AUDIO_ERROR_DECODE;
    }

    enum AVSampleFormat out_fmt = ctx->output_float ? AV_SAMPLE_FMT_FLT : AV_SAMPLE_FMT_S16;
    int bytes_per_sample = av_get_bytes_per_sample(out_fmt);
    if (bytes_per_sample <= 0) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }

    for (;;) {
        av_frame_unref(ctx->frame);
        int recv_ret = avcodec_receive_frame(ctx->codec_ctx, ctx->frame);
        if (recv_ret == AVERROR(EAGAIN) || recv_ret == AVERROR_EOF) {
            break;
        }
        if (recv_ret == AVERROR_INVALIDDATA) {
            avcodec_flush_buffers(ctx->codec_ctx);
            break;
        }
        if (recv_ret < 0) {
            ctx->pcm_len = 0;
            return PORTICO_AUDIO_ERROR_DECODE;
        }
        if (ctx->frame->nb_samples <= 0) {
            continue;
        }
        if (ensure_resampler(ctx, ctx->frame) != 0) {
            ctx->pcm_len = 0;
            return PORTICO_AUDIO_ERROR_DECODE;
        }

        int max_out_samples = swr_get_out_samples(ctx->swr_ctx, ctx->frame->nb_samples);
        if (max_out_samples <= 0) {
            continue;
        }
        size_t frame_bytes = (size_t)max_out_samples * (size_t)ctx->configured_out_channels * (size_t)bytes_per_sample;
        if (!ensure_pcm_capacity(ctx, ctx->pcm_len + frame_bytes)) {
            ctx->pcm_len = 0;
            return PORTICO_AUDIO_ERROR_DECODE;
        }
        uint8_t *dst_ptr = ctx->pcm_buf + ctx->pcm_len;
        int converted = swr_convert(
            ctx->swr_ctx,
            &dst_ptr,
            max_out_samples,
            (const uint8_t *const *)ctx->frame->extended_data,
            ctx->frame->nb_samples);
        if (converted < 0) {
            ctx->pcm_len = 0;
            return PORTICO_AUDIO_ERROR_DECODE;
        }
        ctx->pcm_len += (size_t)converted * (size_t)ctx->configured_out_channels * (size_t)bytes_per_sample;
    }

    if (ctx->pcm_len > (size_t)INT32_MAX) {
        ctx->pcm_len = 0;
        return PORTICO_AUDIO_ERROR_DECODE;
    }
    if (ctx->pcm_len > (size_t)output_capacity) {
        return PORTICO_AUDIO_ERROR_BUFFER_TOO_SMALL;
    }
    if (ctx->pcm_len > 0) {
        memcpy(out_ptr, ctx->pcm_buf, ctx->pcm_len);
    }
    jint written = (jint)ctx->pcm_len;
    ctx->pcm_len = 0;
    return written;
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeGetPendingOutputSize(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx || ctx->pcm_len > (size_t)INT32_MAX) {
        return 0;
    }
    return (jint)ctx->pcm_len;
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeDrainPendingOutput(
    JNIEnv *env, jclass clazz, jlong handle, jobject output_buffer, jint output_capacity) {
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx || !output_buffer || output_capacity < 0) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }
    if (ctx->pcm_len == 0) {
        return 0;
    }
    if (ctx->pcm_len > (size_t)output_capacity) {
        return PORTICO_AUDIO_ERROR_BUFFER_TOO_SMALL;
    }
    uint8_t *out_ptr = (uint8_t *)(*env)->GetDirectBufferAddress(env, output_buffer);
    if (!out_ptr) {
        return PORTICO_AUDIO_ERROR_INVALID;
    }
    memcpy(out_ptr, ctx->pcm_buf, ctx->pcm_len);
    jint written = (jint)ctx->pcm_len;
    ctx->pcm_len = 0;
    return written;
}

JNIEXPORT jlong JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeReset(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray extra_data) {
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx || !ctx->codec_ctx) {
        return 0;
    }
    ctx->pcm_len = 0;
    avcodec_flush_buffers(ctx->codec_ctx);
    if (extra_data != NULL) {
        /* Some codecs (e.g. Vorbis/ALAC) keep extradata immutable after open; flush is sufficient. */
        (void)env;
    }
    if (ctx->swr_ctx) {
        /* Reinitialize SwrContext cleanly so no stale resampler history leaks across a seek. */
        swr_init(ctx->swr_ctx);
    }
    return handle;
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeRelease(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    free_context(ctx);
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeGetChannelCount(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx) {
        return 0;
    }
    return (jint)ctx->configured_out_channels;
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoFfmpegAudioNative_nativeGetSampleRate(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoFfmpegAudioContext *ctx = (PorticoFfmpegAudioContext *)(intptr_t)handle;
    if (!ctx) {
        return 0;
    }
    return (jint)ctx->configured_out_rate;
}
