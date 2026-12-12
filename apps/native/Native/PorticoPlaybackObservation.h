#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>

/** Dimensions of an item's presentation/track size without forcing a 32BGRA GPU-to-CPU readback.
 * Dimensions alone do not identify bit depth, dynamic range, frame rate or the screen's output mode. */
static NSDictionary *PorticoObservedVideoSize(CGSize size) {
 if(!isfinite(size.width)||!isfinite(size.height))return @{};
 size_t width=(size_t)llround(fabs(size.width)),height=(size_t)llround(fabs(size.height));
 if(!width||!height||width>32768||height>32768)return @{};
 return @{@"video":@{@"width":@(width),@"height":@(height)}};
}

/** Dimensions of an actual decoded buffer when a frame capture is explicitly requested. */
static NSDictionary *PorticoObservedDecodedVideo(CVPixelBufferRef frame) {
 if(!frame)return @{};
 return PorticoObservedVideoSize(CGSizeMake((CGFloat)CVPixelBufferGetWidth(frame),(CGFloat)CVPixelBufferGetHeight(frame)));
}
