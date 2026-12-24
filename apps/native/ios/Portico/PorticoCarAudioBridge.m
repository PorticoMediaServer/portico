#import <React/RCTBridgeModule.h>
#import <TargetConditionals.h>

#if TARGET_OS_IOS && !TARGET_OS_TV

/**
 * Optional React Native bridge (`NativeModules.PorticoCarAudio`) for updating or clearing the
 * sanitized Apple CarPlay audio browse snapshot (`PorticoCarPlayCatalog`).
 */
@interface PorticoCarAudio : NSObject <RCTBridgeModule>
@end

@implementation PorticoCarAudio
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }

RCT_EXPORT_METHOD(updateCatalog:(NSDictionary *)snapshot) {
  Class catalogClass = NSClassFromString(@"PorticoCarPlayCatalog");
  SEL sharedSelector = NSSelectorFromString(@"shared");
  SEL updateSelector = NSSelectorFromString(@"updateCatalog:");
  if ([catalogClass respondsToSelector:sharedSelector]) {
    id shared = ((id (*)(id, SEL))[catalogClass methodForSelector:sharedSelector])(catalogClass, sharedSelector);
    if ([shared respondsToSelector:updateSelector]) {
      ((void (*)(id, SEL, NSDictionary *))[shared methodForSelector:updateSelector])(shared, updateSelector, snapshot);
    }
  }
}

RCT_EXPORT_METHOD(clearCatalog) {
  Class catalogClass = NSClassFromString(@"PorticoCarPlayCatalog");
  SEL sharedSelector = NSSelectorFromString(@"shared");
  SEL clearSelector = NSSelectorFromString(@"clearCatalog");
  if ([catalogClass respondsToSelector:sharedSelector]) {
    id shared = ((id (*)(id, SEL))[catalogClass methodForSelector:sharedSelector])(catalogClass, sharedSelector);
    if ([shared respondsToSelector:clearSelector]) {
      ((void (*)(id, SEL))[shared methodForSelector:clearSelector])(shared, clearSelector);
    }
  }
}
@end

#endif
