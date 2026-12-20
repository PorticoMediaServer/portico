cmake_minimum_required(VERSION 3.22.1)
project(portico_media_jni C)

set(PORTICO_LIBAVCODEC "${PORTICO_MEDIA_ENGINE_DIR}/lib/${ANDROID_ABI}/libavcodec.so")
set(PORTICO_LIBSWRESAMPLE "${PORTICO_MEDIA_ENGINE_DIR}/lib/${ANDROID_ABI}/libswresample.so")
set(PORTICO_LIBAVUTIL "${PORTICO_MEDIA_ENGINE_DIR}/lib/${ANDROID_ABI}/libavutil.so")
set(PORTICO_LIBASS "${PORTICO_MEDIA_ENGINE_DIR}/lib/${ANDROID_ABI}/libass.so")

foreach(lib_path IN LISTS PORTICO_LIBAVCODEC PORTICO_LIBSWRESAMPLE PORTICO_LIBAVUTIL PORTICO_LIBASS)
  if(NOT EXISTS "${lib_path}")
    message(FATAL_ERROR "Missing media-engine library ${lib_path}. Run third_party/media-engine/build-android.sh, or pass -PporticoMediaEngineDir.")
  endif()
endforeach()

foreach(hdr IN ITEMS
    "include/libavcodec/avcodec.h"
    "include/libavutil/frame.h"
    "include/libswresample/swresample.h"
    "include/ass/ass.h"
    "include/ass/ass_types.h")
  if(NOT EXISTS "${PORTICO_MEDIA_ENGINE_DIR}/${hdr}")
    message(FATAL_ERROR "Missing media-engine header ${PORTICO_MEDIA_ENGINE_DIR}/${hdr}. Run third_party/media-engine/build-android.sh, or pass -PporticoMediaEngineDir.")
  endif()
endforeach()

add_library(avcodec SHARED IMPORTED)
set_target_properties(avcodec PROPERTIES IMPORTED_LOCATION "${PORTICO_LIBAVCODEC}")

add_library(swresample SHARED IMPORTED)
set_target_properties(swresample PROPERTIES IMPORTED_LOCATION "${PORTICO_LIBSWRESAMPLE}")

add_library(avutil SHARED IMPORTED)
set_target_properties(avutil PROPERTIES IMPORTED_LOCATION "${PORTICO_LIBAVUTIL}")

add_library(ass SHARED IMPORTED)
set_target_properties(ass PROPERTIES IMPORTED_LOCATION "${PORTICO_LIBASS}")

add_library(portico_media_jni SHARED
  portico_ffmpeg_audio_jni.c
  portico_libass_jni.c
)
set_target_properties(portico_media_jni PROPERTIES
  C_STANDARD 11
  C_STANDARD_REQUIRED ON
)
target_include_directories(portico_media_jni PRIVATE "${PORTICO_MEDIA_ENGINE_DIR}/include")
target_link_libraries(portico_media_jni PRIVATE
  avcodec
  swresample
  avutil
  ass
  jnigraphics
  log
)
