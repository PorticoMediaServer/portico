/*
 * Native libass styled ASS/SSA subtitle renderer JNI bridge for Android Media3.
 *
 * Wraps libass's library, renderer, and track lifecycles with mutex protection so
 * loading and feeding a track (the controller's worker thread) and frame compositing
 * (the subtitle view's render thread) synchronize cleanly. Nothing here is called on
 * the UI thread: a render, or parsing a large script, can hold the mutex for long.
 *
 * Compositing composites ASS_Image glyph bitmaps directly into an Android ARGB_8888
 * premultiplied-alpha Bitmap via AndroidBitmap_lockPixels / unlockPixels and returns
 * a dirty state so unchanged frames perform zero redundant pixel writes.
 */
#include <android/bitmap.h>
#include <android/log.h>
#include <jni.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <ass/ass.h>
#include <ass/ass_types.h>

#define PORTICO_LIBASS_TAG "PorticoLibass"
#define PORTICO_LIBASS_RENDER_ERROR (-1)
#define PORTICO_LIBASS_RENDER_UNCHANGED (0)
#define PORTICO_LIBASS_RENDER_DRAWN (1)
#define PORTICO_LIBASS_RENDER_EMPTY (2)

typedef struct PorticoLibassContext {
    pthread_mutex_t lock;
    ASS_Library *library;
    ASS_Renderer *renderer;
    ASS_Track *track;
    int frame_width;
    int frame_height;
    int storage_width;
    int storage_height;
    int fonts_configured;
} PorticoLibassContext;

static void libass_msg_callback(int level, const char *fmt, va_list args, void *data) {
    (void)data;
    /* Forward only fatal/error diagnostics (level <= 1) to logcat to avoid log spam. */
    if (level <= 1 && fmt) {
        __android_log_vprint(ANDROID_LOG_WARN, PORTICO_LIBASS_TAG, fmt, args);
    }
}

static void composite_ass_images(
    uint8_t *pixels,
    uint32_t width,
    uint32_t height,
    uint32_t stride,
    ASS_Image *img) {
    for (; img != NULL; img = img->next) {
        if (!img->bitmap || img->w <= 0 || img->h <= 0 || img->stride <= 0) {
            continue;
        }
        /* libass color is 0xRRGGBBAA with inverted alpha (0 = opaque, 255 = transparent). */
        uint32_t color = img->color;
        uint32_t r = (color >> 24) & 0xFFu;
        uint32_t g = (color >> 16) & 0xFFu;
        uint32_t b = (color >> 8) & 0xFFu;
        uint32_t a_color = 255u - (color & 0xFFu);
        if (a_color == 0u) {
            continue;
        }

        int src_x0 = 0;
        int src_y0 = 0;
        int dst_x0 = img->dst_x;
        int dst_y0 = img->dst_y;
        int draw_w = img->w;
        int draw_h = img->h;

        if (dst_x0 < 0) {
            src_x0 = -dst_x0;
            draw_w += dst_x0;
            dst_x0 = 0;
        }
        if (dst_y0 < 0) {
            src_y0 = -dst_y0;
            draw_h += dst_y0;
            dst_y0 = 0;
        }
        if (dst_x0 >= (int)width || dst_y0 >= (int)height) {
            continue;
        }
        if (dst_x0 + draw_w > (int)width) {
            draw_w = (int)width - dst_x0;
        }
        if (dst_y0 + draw_h > (int)height) {
            draw_h = (int)height - dst_y0;
        }
        if (draw_w <= 0 || draw_h <= 0) {
            continue;
        }

        for (int y = 0; y < draw_h; y++) {
            const uint8_t *src_row =
                img->bitmap + (size_t)(src_y0 + y) * (size_t)img->stride + (size_t)src_x0;
            uint8_t *dst_row =
                pixels + (size_t)(dst_y0 + y) * (size_t)stride + (size_t)dst_x0 * 4u;
            for (int x = 0; x < draw_w; x++) {
                uint32_t cov = src_row[x];
                if (cov == 0u) {
                    continue;
                }
                uint32_t src_a = (a_color * cov + 127u) / 255u;
                if (src_a == 0u) {
                    continue;
                }
                /* Android ARGB_8888 is premultiplied RGBA bytes [R, G, B, A] in memory. */
                uint32_t src_r = (r * src_a + 127u) / 255u;
                uint32_t src_g = (g * src_a + 127u) / 255u;
                uint32_t src_b = (b * src_a + 127u) / 255u;

                uint8_t *dst = dst_row + (size_t)x * 4u;
                if (src_a == 255u || dst[3] == 0u) {
                    dst[0] = (uint8_t)src_r;
                    dst[1] = (uint8_t)src_g;
                    dst[2] = (uint8_t)src_b;
                    dst[3] = (uint8_t)src_a;
                } else {
                    uint32_t inv_a = 255u - src_a;
                    uint32_t out_r = src_r + ((uint32_t)dst[0] * inv_a + 127u) / 255u;
                    uint32_t out_g = src_g + ((uint32_t)dst[1] * inv_a + 127u) / 255u;
                    uint32_t out_b = src_b + ((uint32_t)dst[2] * inv_a + 127u) / 255u;
                    uint32_t out_a = src_a + ((uint32_t)dst[3] * inv_a + 127u) / 255u;
                    dst[0] = (uint8_t)(out_r > 255u ? 255u : out_r);
                    dst[1] = (uint8_t)(out_g > 255u ? 255u : out_g);
                    dst[2] = (uint8_t)(out_b > 255u ? 255u : out_b);
                    dst[3] = (uint8_t)(out_a > 255u ? 255u : out_a);
                }
            }
        }
    }
}

JNIEXPORT jlong JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeCreate(JNIEnv *env, jclass clazz) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)calloc(1, sizeof(PorticoLibassContext));
    if (!ctx) {
        return 0;
    }
    if (pthread_mutex_init(&ctx->lock, NULL) != 0) {
        free(ctx);
        return 0;
    }
    ctx->library = ass_library_init();
    if (!ctx->library) {
        pthread_mutex_destroy(&ctx->lock);
        free(ctx);
        return 0;
    }
    ass_set_message_cb(ctx->library, libass_msg_callback, NULL);
    ass_set_extract_fonts(ctx->library, 1);

    ctx->renderer = ass_renderer_init(ctx->library);
    if (!ctx->renderer) {
        ass_library_done(ctx->library);
        pthread_mutex_destroy(&ctx->lock);
        free(ctx);
        return 0;
    }
    return (jlong)(intptr_t)ctx;
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeSetCacheLimits(
    JNIEnv *env, jclass clazz, jlong handle, jint glyph_max, jint bitmap_max_mb) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    /* Zero asks libass for its own defaults; a negative limit has no meaning. */
    if (!ctx || glyph_max < 0 || bitmap_max_mb < 0) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->renderer) {
        ass_set_cache_limits(ctx->renderer, (int)glyph_max, (int)bitmap_max_mb);
    }
    pthread_mutex_unlock(&ctx->lock);
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeSetFontsDir(
    JNIEnv *env, jclass clazz, jlong handle, jstring fonts_dir) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx) {
        return;
    }
    const char *dir = fonts_dir ? (*env)->GetStringUTFChars(env, fonts_dir, NULL) : NULL;
    pthread_mutex_lock(&ctx->lock);
    if (ctx->library) {
        ass_set_fonts_dir(ctx->library, dir);
    }
    pthread_mutex_unlock(&ctx->lock);
    if (dir) {
        (*env)->ReleaseStringUTFChars(env, fonts_dir, dir);
    }
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeAddFont(
    JNIEnv *env, jclass clazz, jlong handle, jstring name, jbyteArray data) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !name || !data) {
        return;
    }
    jsize len = (*env)->GetArrayLength(env, data);
    if (len <= 0) {
        return;
    }
    const char *font_name = (*env)->GetStringUTFChars(env, name, NULL);
    if (!font_name) {
        return;
    }
    char *copy = (char *)malloc((size_t)len);
    if (copy) {
        (*env)->GetByteArrayRegion(env, data, 0, len, (jbyte *)copy);
        pthread_mutex_lock(&ctx->lock);
        if (ctx->library) {
            ass_add_font(ctx->library, font_name, copy, (int)len);
        }
        pthread_mutex_unlock(&ctx->lock);
        free(copy);
    }
    (*env)->ReleaseStringUTFChars(env, name, font_name);
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeConfigureFonts(
    JNIEnv *env,
    jclass clazz,
    jlong handle,
    jstring default_font_path,
    jstring default_family) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx) {
        return;
    }
    const char *font_path =
        default_font_path ? (*env)->GetStringUTFChars(env, default_font_path, NULL) : NULL;
    const char *family =
        default_family ? (*env)->GetStringUTFChars(env, default_family, NULL) : NULL;
    pthread_mutex_lock(&ctx->lock);
    if (ctx->renderer) {
        ass_set_fonts(
            ctx->renderer,
            font_path,
            family ? family : "sans-serif",
            ASS_FONTPROVIDER_AUTODETECT,
            NULL,
            1);
        ctx->fonts_configured = 1;
    }
    pthread_mutex_unlock(&ctx->lock);
    if (font_path) {
        (*env)->ReleaseStringUTFChars(env, default_font_path, font_path);
    }
    if (family) {
        (*env)->ReleaseStringUTFChars(env, default_family, family);
    }
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeSetFrameSize(
    JNIEnv *env, jclass clazz, jlong handle, jint width, jint height) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || width <= 0 || height <= 0) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->renderer && (ctx->frame_width != (int)width || ctx->frame_height != (int)height)) {
        ctx->frame_width = (int)width;
        ctx->frame_height = (int)height;
        ass_set_frame_size(ctx->renderer, ctx->frame_width, ctx->frame_height);
    }
    pthread_mutex_unlock(&ctx->lock);
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeSetStorageSize(
    JNIEnv *env, jclass clazz, jlong handle, jint width, jint height) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || width <= 0 || height <= 0) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->renderer &&
        (ctx->storage_width != (int)width || ctx->storage_height != (int)height)) {
        ctx->storage_width = (int)width;
        ctx->storage_height = (int)height;
        ass_set_storage_size(ctx->renderer, ctx->storage_width, ctx->storage_height);
    }
    pthread_mutex_unlock(&ctx->lock);
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeSetFontScale(
    JNIEnv *env, jclass clazz, jlong handle, jdouble scale) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !(scale > 0.0)) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->renderer) {
        ass_set_font_scale(ctx->renderer, (double)scale);
    }
    pthread_mutex_unlock(&ctx->lock);
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeCreateTrack(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx) {
        return JNI_FALSE;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->track) {
        ass_free_track(ctx->track);
        ctx->track = NULL;
    }
    if (ctx->library) {
        ctx->track = ass_new_track(ctx->library);
    }
    jboolean ok = ctx->track != NULL ? JNI_TRUE : JNI_FALSE;
    pthread_mutex_unlock(&ctx->lock);
    return ok;
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeLoadData(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray data) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !data) {
        return JNI_FALSE;
    }
    jsize len = (*env)->GetArrayLength(env, data);
    if (len <= 0) {
        return JNI_FALSE;
    }
    char *copy = (char *)malloc((size_t)len + 1u);
    if (!copy) {
        return JNI_FALSE;
    }
    (*env)->GetByteArrayRegion(env, data, 0, len, (jbyte *)copy);
    copy[len] = '\0';

    pthread_mutex_lock(&ctx->lock);
    if (ctx->track) {
        ass_free_track(ctx->track);
        ctx->track = NULL;
    }
    if (ctx->library) {
        ctx->track = ass_read_memory(ctx->library, copy, (size_t)len, NULL);
    }
    jboolean ok = ctx->track != NULL ? JNI_TRUE : JNI_FALSE;
    pthread_mutex_unlock(&ctx->lock);

    free(copy);
    return ok;
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeProcessCodecPrivate(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray data) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !data) {
        return JNI_FALSE;
    }
    jsize len = (*env)->GetArrayLength(env, data);
    if (len <= 0) {
        return JNI_FALSE;
    }
    char *copy = (char *)malloc((size_t)len);
    if (!copy) {
        return JNI_FALSE;
    }
    (*env)->GetByteArrayRegion(env, data, 0, len, (jbyte *)copy);

    pthread_mutex_lock(&ctx->lock);
    if (!ctx->track && ctx->library) {
        ctx->track = ass_new_track(ctx->library);
    }
    jboolean ok = JNI_FALSE;
    if (ctx->track) {
        ass_process_codec_private(ctx->track, copy, (int)len);
        ok = JNI_TRUE;
    }
    pthread_mutex_unlock(&ctx->lock);

    free(copy);
    return ok;
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeProcessData(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray data) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !data) {
        return JNI_FALSE;
    }
    jsize len = (*env)->GetArrayLength(env, data);
    if (len <= 0) {
        return JNI_FALSE;
    }
    char *copy = (char *)malloc((size_t)len);
    if (!copy) {
        return JNI_FALSE;
    }
    (*env)->GetByteArrayRegion(env, data, 0, len, (jbyte *)copy);

    pthread_mutex_lock(&ctx->lock);
    if (!ctx->track && ctx->library) {
        ctx->track = ass_new_track(ctx->library);
    }
    jboolean ok = JNI_FALSE;
    if (ctx->track) {
        ass_process_data(ctx->track, copy, (int)len);
        ok = JNI_TRUE;
    }
    pthread_mutex_unlock(&ctx->lock);

    free(copy);
    return ok;
}

JNIEXPORT jboolean JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeProcessChunk(
    JNIEnv *env,
    jclass clazz,
    jlong handle,
    jbyteArray data,
    jlong timecode_ms,
    jlong duration_ms) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !data) {
        return JNI_FALSE;
    }
    jsize len = (*env)->GetArrayLength(env, data);
    if (len <= 0) {
        return JNI_FALSE;
    }
    char *copy = (char *)malloc((size_t)len);
    if (!copy) {
        return JNI_FALSE;
    }
    (*env)->GetByteArrayRegion(env, data, 0, len, (jbyte *)copy);

    pthread_mutex_lock(&ctx->lock);
    if (!ctx->track && ctx->library) {
        ctx->track = ass_new_track(ctx->library);
    }
    jboolean ok = JNI_FALSE;
    if (ctx->track) {
        ass_process_chunk(
            ctx->track,
            copy,
            (int)len,
            (long long)timecode_ms,
            (long long)(duration_ms >= 0 ? duration_ms : 0));
        ok = JNI_TRUE;
    }
    pthread_mutex_unlock(&ctx->lock);

    free(copy);
    return ok;
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeFlushEvents(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->track) {
        ass_flush_events(ctx->track);
    }
    pthread_mutex_unlock(&ctx->lock);
}

JNIEXPORT jint JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeRenderFrame(
    JNIEnv *env,
    jclass clazz,
    jlong handle,
    jlong time_ms,
    jobject bitmap,
    jboolean force_render) {
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx || !bitmap) {
        return PORTICO_LIBASS_RENDER_ERROR;
    }

    AndroidBitmapInfo info;
    if (AndroidBitmap_getInfo(env, bitmap, &info) != ANDROID_BITMAP_RESULT_SUCCESS) {
        return PORTICO_LIBASS_RENDER_ERROR;
    }
    if (info.format != ANDROID_BITMAP_FORMAT_RGBA_8888 || info.width == 0 || info.height == 0) {
        return PORTICO_LIBASS_RENDER_ERROR;
    }

    pthread_mutex_lock(&ctx->lock);
    if (!ctx->renderer || !ctx->track) {
        pthread_mutex_unlock(&ctx->lock);
        return PORTICO_LIBASS_RENDER_EMPTY;
    }
    if (ctx->frame_width != (int)info.width || ctx->frame_height != (int)info.height) {
        ctx->frame_width = (int)info.width;
        ctx->frame_height = (int)info.height;
        ass_set_frame_size(ctx->renderer, ctx->frame_width, ctx->frame_height);
    }

    int detect_change = 0;
    ASS_Image *img = ass_render_frame(ctx->renderer, ctx->track, (long long)time_ms, &detect_change);
    if (detect_change == 0 && force_render != JNI_TRUE) {
        pthread_mutex_unlock(&ctx->lock);
        return PORTICO_LIBASS_RENDER_UNCHANGED;
    }

    void *pixels = NULL;
    if (AndroidBitmap_lockPixels(env, bitmap, &pixels) != ANDROID_BITMAP_RESULT_SUCCESS || !pixels) {
        pthread_mutex_unlock(&ctx->lock);
        return PORTICO_LIBASS_RENDER_ERROR;
    }

    memset(pixels, 0, (size_t)info.stride * (size_t)info.height);
    if (img != NULL) {
        composite_ass_images((uint8_t *)pixels, info.width, info.height, info.stride, img);
    }
    AndroidBitmap_unlockPixels(env, bitmap);

    jint result = img != NULL ? PORTICO_LIBASS_RENDER_DRAWN : PORTICO_LIBASS_RENDER_EMPTY;
    pthread_mutex_unlock(&ctx->lock);
    return result;
}

JNIEXPORT void JNICALL
Java_tv_getportico_portico_media_PorticoLibassNative_nativeRelease(
    JNIEnv *env, jclass clazz, jlong handle) {
    (void)env;
    (void)clazz;
    PorticoLibassContext *ctx = (PorticoLibassContext *)(intptr_t)handle;
    if (!ctx) {
        return;
    }
    pthread_mutex_lock(&ctx->lock);
    if (ctx->track) {
        ass_free_track(ctx->track);
        ctx->track = NULL;
    }
    if (ctx->renderer) {
        ass_renderer_done(ctx->renderer);
        ctx->renderer = NULL;
    }
    if (ctx->library) {
        ass_library_done(ctx->library);
        ctx->library = NULL;
    }
    pthread_mutex_unlock(&ctx->lock);
    pthread_mutex_destroy(&ctx->lock);
    free(ctx);
}
