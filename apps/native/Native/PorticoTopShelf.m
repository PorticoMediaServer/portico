#import <React/RCTBridgeModule.h>
#import <Security/Security.h>
#import <TargetConditionals.h>
#if TARGET_OS_TV
#import <TVServices/TVServices.h>
#endif

/** Hands the home-screen shelf what it needs and nothing more: the server's address (shared
 * defaults, not secret) and a token that reads one small feed. SEC-19: the token lives in the
 * shared keychain access group `$(AppIdentifierPrefix)group.tv.getportico.app` declared in both
 * the app and shelf extension entitlements, never in shared defaults in Release builds. */
@interface PorticoTopShelf : NSObject <RCTBridgeModule> @end
@implementation PorticoTopShelf
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }
static NSString *const PorticoTopShelfGroup = @"group.tv.getportico.app";

/** Resolves `<AppIdentifierPrefix>group.tv.getportico.app` by inspecting the process's default
 * keychain access group so `kSecAttrAccessGroup` always matches the signed entitlement prefix. */
static NSString *PorticoTopShelfAccessGroup(void) {
  static NSString *cached = nil;
  @synchronized(PorticoTopShelf.class) {
    if (cached.length) return cached;
    NSDictionary *probe = @{
      (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService: @"tv.getportico.topshelf.access-group-probe",
      (__bridge id)kSecAttrAccount: @"probe",
    };
    NSMutableDictionary *query = [probe mutableCopy];
    query[(__bridge id)kSecReturnAttributes] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef attrs = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &attrs);
    if (status == errSecItemNotFound) {
      NSMutableDictionary *add = [probe mutableCopy];
      add[(__bridge id)kSecReturnAttributes] = @YES;
      add[(__bridge id)kSecValueData] = [NSData data];
      add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
      status = SecItemAdd((__bridge CFDictionaryRef)add, &attrs);
      SecItemDelete((__bridge CFDictionaryRef)probe);
    } else if (status == errSecSuccess) {
      SecItemDelete((__bridge CFDictionaryRef)probe);
    }
    NSString *defaultGroup = nil;
    if (status == errSecSuccess && attrs && CFGetTypeID(attrs) == CFDictionaryGetTypeID()) {
      id value = ((__bridge NSDictionary *)attrs)[(__bridge id)kSecAttrAccessGroup];
      if ([value isKindOfClass:NSString.class]) defaultGroup = value;
    }
    if (attrs) CFRelease(attrs);
    if (!defaultGroup.length) return nil;
    NSString *resolved = nil;
    if ([defaultGroup isEqualToString:PorticoTopShelfGroup] ||
        [defaultGroup hasSuffix:[@"." stringByAppendingString:PorticoTopShelfGroup]]) {
      resolved = defaultGroup;
    } else {
      NSString *bundleId = NSBundle.mainBundle.bundleIdentifier;
      if (bundleId.length) {
        if ([defaultGroup isEqualToString:bundleId]) {
          resolved = PorticoTopShelfGroup;
        } else if ([defaultGroup hasSuffix:[@"." stringByAppendingString:bundleId]]) {
          NSString *prefix = [defaultGroup substringToIndex:defaultGroup.length - bundleId.length];
          resolved = [prefix stringByAppendingString:PorticoTopShelfGroup];
        }
      }
    }
    if (resolved.length) cached = resolved;
    return resolved;
  }
}

static NSDictionary *PorticoTopShelfQuery(void) {
  NSString *accessGroup = PorticoTopShelfAccessGroup();
  if (!accessGroup.length) return nil;
  return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword, (__bridge id)kSecAttrService: @"tv.getportico.topshelf", (__bridge id)kSecAttrAccount: @"feed", (__bridge id)kSecAttrAccessGroup: accessGroup};
}
static BOOL PorticoTopShelfStoreToken(NSString *token) {
  NSDictionary *query = PorticoTopShelfQuery();
  if (!query) return !token.length;
  SecItemDelete((__bridge CFDictionaryRef)query);
  if (!token.length) return YES;
  NSMutableDictionary *item = [query mutableCopy];
  item[(__bridge id)kSecValueData] = [token dataUsingEncoding:NSUTF8StringEncoding];
  item[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
  return SecItemAdd((__bridge CFDictionaryRef)item, NULL) == errSecSuccess;
}
static BOOL PorticoTopShelfHasToken(void) {
  NSDictionary *base = PorticoTopShelfQuery();
  if (!base) return NO;
  NSMutableDictionary *query = [base mutableCopy];
  query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
  return SecItemCopyMatching((__bridge CFDictionaryRef)query, NULL) == errSecSuccess;
}

#if TARGET_OS_TV
/** The shelf's cached feed and posters: another viewer's must never be drawn. */
static void PorticoTopShelfClearCache(void) {
  NSURL *caches = [[NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:PorticoTopShelfGroup] URLByAppendingPathComponent:@"Library/Caches" isDirectory:YES];
  if (!caches) return;
  [NSFileManager.defaultManager removeItemAtURL:[caches URLByAppendingPathComponent:@"topshelf" isDirectory:YES] error:nil];
}
#endif

/** `owner` is whose shelf this is (server and profile): a token issued to another viewer, and
 * what was drawn for them, is replaced rather than reused. */
RCT_REMAP_METHOD(configure, configure:(NSString *)baseUrl token:(NSString *)token expiresAt:(NSString *)expiresAt owner:(NSString *)owner resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
#if TARGET_OS_TV
 if (![baseUrl isKindOfClass:NSString.class] || ![token isKindOfClass:NSString.class] || ![expiresAt isKindOfClass:NSString.class] || ![owner isKindOfClass:NSString.class] || token.length > 8192 || owner.length > 512) { reject(@"topshelf_invalid", @"The shelf configuration is invalid.", nil); return; }
 NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:PorticoTopShelfGroup];
 if (PorticoTopShelfStoreToken(token)) {
  [defaults removeObjectForKey:@"topshelf.token"];
 } else {
#if DEBUG
  // Unsigned Debug simulator runs may lack keychain entitlements; allow the shared-defaults
  // fallback only in Debug builds.
  NSLog(@"[TopShelf] shared keychain unavailable; storing the feed token in shared defaults (Debug only)");
  [defaults setObject:token forKey:@"topshelf.token"];
#else
  // SEC-19: Release builds must never persist the bearer token in plaintext NSUserDefaults.
  [defaults removeObjectForKey:@"topshelf.token"];
  NSLog(@"[TopShelf] shared keychain unavailable; refusing plaintext defaults fallback");
  reject(@"topshelf_keychain_unavailable", @"The shared keychain access group is unavailable.", nil);
  return;
#endif
 }
 if (![[defaults stringForKey:@"topshelf.owner"] isEqualToString:owner]) PorticoTopShelfClearCache();
 [defaults setObject:baseUrl forKey:@"topshelf.baseUrl"]; [defaults setObject:expiresAt forKey:@"topshelf.expiresAt"]; [defaults setObject:owner forKey:@"topshelf.owner"];
 [TVTopShelfContentProvider topShelfContentDidChange];
#endif
 resolve(nil);
}
/** The extension follows the resolved app catalogue, independent of the system locale. */
RCT_EXPORT_METHOD(setLocale:(NSString *)tag) {
#if TARGET_OS_TV
 if(![tag isKindOfClass:NSString.class]||!tag.length||tag.length>64||[tag rangeOfString:@"^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$" options:NSRegularExpressionSearch].location==NSNotFound)return;
 NSUserDefaults *defaults=[[NSUserDefaults alloc]initWithSuiteName:PorticoTopShelfGroup];
 if([[defaults stringForKey:@"topshelf.locale"] isEqualToString:tag])return;
 [defaults setObject:tag forKey:@"topshelf.locale"];[TVTopShelfContentProvider topShelfContentDidChange];
#endif
}
RCT_REMAP_METHOD(expiresAt, expiresAtWithResolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
 NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:PorticoTopShelfGroup];
#if TARGET_OS_TV
 // Move a token written by an earlier build out of shared defaults.
 NSString *legacy = [defaults stringForKey:@"topshelf.token"];
 if (legacy.length) {
  if (PorticoTopShelfStoreToken(legacy)) {
   [defaults removeObjectForKey:@"topshelf.token"];
   [TVTopShelfContentProvider topShelfContentDidChange];
  }
#if !DEBUG
  else {
   [defaults removeObjectForKey:@"topshelf.token"];
  }
#endif
 }
 // Without a token the shelf can't draw anything, so report nothing held and let the app renew.
#if DEBUG
 if (!PorticoTopShelfHasToken() && ![defaults stringForKey:@"topshelf.token"].length) { resolve((id)[NSNull null]); return; }
#else
 if (!PorticoTopShelfHasToken()) { resolve((id)[NSNull null]); return; }
#endif
#endif
 NSString *base = [defaults stringForKey:@"topshelf.baseUrl"], *expires = [defaults stringForKey:@"topshelf.expiresAt"], *owner = [defaults stringForKey:@"topshelf.owner"] ?: @"";
 resolve(base && expires ? @{@"baseUrl": base, @"expiresAt": expires, @"owner": owner} : (id)[NSNull null]);
}
RCT_REMAP_METHOD(clear, clearWithResolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
#if TARGET_OS_TV
 NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:PorticoTopShelfGroup];
 for (NSString *key in @[@"topshelf.baseUrl", @"topshelf.token", @"topshelf.expiresAt", @"topshelf.owner"]) [defaults removeObjectForKey:key];
 PorticoTopShelfStoreToken(nil);
 PorticoTopShelfClearCache();
 [TVTopShelfContentProvider topShelfContentDidChange];
#endif
 resolve(nil);
}
/** Called after something was watched, so the shelf's Continue Watching is not a day old. */
RCT_EXPORT_METHOD(changed) {
#if TARGET_OS_TV
 [TVTopShelfContentProvider topShelfContentDidChange];
#endif
}
@end
