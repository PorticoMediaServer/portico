#import "PorticoSubtitleOverlay.h"
#import "PorticoServerTrust.h"
#import "PorticoSubtitleSelection.h"
#import "PorticoSubtitlePayload.h"
#import "PorticoSubtitleClock.h"
#import "PorticoLocalSubtitle.h"
#import <CoreText/CoreText.h>
#import <TargetConditionals.h>
#import <Libporticosubtitle/PorticoSubtitleCore.h>
#import <stdatomic.h>
#import <stdlib.h>
#import <string.h>

static CGColorSpaceRef PorticoSubtitleColorSpace(void) {
 static CGColorSpaceRef colorSpace=NULL;
 static dispatch_once_t onceToken;
 dispatch_once(&onceToken,^{ colorSpace=CGColorSpaceCreateDeviceRGB(); });
 return colorSpace;
}

/* Reusable RGBA backing buffer with atomic in-use tracking so CGDataProviderCreateWithData
 * can expose zero-copy pixel memory safely without per-frame NSData allocations or use-after-free. */
@interface PSSubtitleBuffer : NSObject {
@public
 uint8_t *_bytes;
 size_t _capacity;
 atomic_bool _inUse;
}
- (BOOL)ensureCapacity:(size_t)size;
@end
@implementation PSSubtitleBuffer
- (instancetype)init {if((self=[super init])){atomic_init(&_inUse,false);}return self;}
- (BOOL)ensureCapacity:(size_t)size {
 if(size<=_capacity&&_bytes!=NULL)return YES;
 uint8_t *next=(uint8_t *)realloc(_bytes,size);
 if(!next)return NO;
 _bytes=next;_capacity=size;return YES;
}
- (void)dealloc {if(_bytes){free(_bytes);_bytes=NULL;_capacity=0;}}
@end

static void PorticoReleaseSubtitleBuffer(void *info,const void *data,size_t size) {
 (void)data;(void)size;
 PSSubtitleBuffer *buf=(__bridge_transfer PSSubtitleBuffer *)info;
 atomic_store_explicit(&buf->_inUse,false,memory_order_release);
}

typedef NS_ENUM(NSInteger,PSFetchFailure){PSFetchOK,PSFetchTransient,PSFetchDenied};

/* One bounded scoped fetch. No ambient credentials, redirect, cookies or URL cache. */
@interface PSFetch : NSObject<NSURLSessionDataDelegate>
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionDataTask *task;
@property(nonatomic,strong) NSMutableData *bytes;
@property(nonatomic) NSUInteger limit;
@property(nonatomic) PSFetchFailure failure;
@property(nonatomic,copy) void (^done)(NSData *,PSFetchFailure);
- (void)start:(NSURL *)url limit:(NSUInteger)limit done:(void (^)(NSData *,PSFetchFailure))done;
- (void)cancel;
- (void)complete:(PSFetchFailure)failure;
@end
@implementation PSFetch
- (void)start:(NSURL *)url limit:(NSUInteger)limit done:(void (^)(NSData *,PSFetchFailure))done {
 self.limit=limit;self.done=done;self.bytes=[NSMutableData new];
 NSURLSessionConfiguration *c=NSURLSessionConfiguration.ephemeralSessionConfiguration;c.URLCache=nil;c.HTTPCookieStorage=nil;c.URLCredentialStorage=nil;c.HTTPShouldSetCookies=NO;c.timeoutIntervalForRequest=90;c.timeoutIntervalForResource=180;
 self.session=[NSURLSession sessionWithConfiguration:c delegate:self delegateQueue:NSOperationQueue.mainQueue];
 self.task=[self.session dataTaskWithURL:url];[self.task resume];
}
- (void)cancel {self.done=nil;[self.task cancel];[self.session invalidateAndCancel];self.session=nil;self.task=nil;}
- (void)URLSession:(NSURLSession *)session didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition,NSURLCredential *))completion {[PorticoServerTrust handleChallenge:challenge completion:completion];}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))completion {self.failure=PSFetchDenied;completion(nil);[self complete:self.failure];}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completion {
 NSHTTPURLResponse *http=[response isKindOfClass:NSHTTPURLResponse.class]?(id)response:nil;
 if(self.failure!=PSFetchDenied&&http.statusCode>=500&&http.statusCode<=599)self.failure=PSFetchTransient;
 else if(http.statusCode!=200||response.expectedContentLength>(int64_t)self.limit)self.failure=PSFetchDenied;
 completion(self.failure==PSFetchOK?NSURLSessionResponseAllow:NSURLSessionResponseCancel);
 if(self.failure!=PSFetchOK)[self complete:self.failure];
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
 if(data.length>self.limit-self.bytes.length){self.failure=PSFetchDenied;[task cancel];[self complete:self.failure];return;}[self.bytes appendData:data];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
 PSFetchFailure failure=self.failure;
 if(failure==PSFetchOK&&error){
  // Certificate, trust and transport-policy failures are definitive, not an outage grace period.
  BOOL trust=[error.domain isEqual:NSURLErrorDomain]&&(error.code==NSURLErrorSecureConnectionFailed||error.code==NSURLErrorServerCertificateHasBadDate||error.code==NSURLErrorServerCertificateUntrusted||error.code==NSURLErrorServerCertificateHasUnknownRoot||error.code==NSURLErrorServerCertificateNotYetValid||error.code==NSURLErrorClientCertificateRejected||error.code==NSURLErrorClientCertificateRequired||error.code==NSURLErrorAppTransportSecurityRequiresSecureConnection);
  failure=trust?PSFetchDenied:PSFetchTransient;
 }
 if(failure==PSFetchOK&&!self.bytes.length)failure=PSFetchDenied;
 [self complete:failure];
}
- (void)complete:(PSFetchFailure)failure {
 void (^done)(NSData *,PSFetchFailure)=self.done;NSData *bytes=self.bytes;self.done=nil;
 if(failure==PSFetchOK)[self.session finishTasksAndInvalidate];else [self.session invalidateAndCancel];self.session=nil;self.task=nil;
 if(done)done(failure==PSFetchOK?bytes:nil,failure);
}
- (void)dealloc {[self cancel];}
@end

@implementation PorticoSubtitleOverlay {
 dispatch_queue_t _queue;PSRenderer *_renderer;NSMutableArray<PSSubtitleBuffer *> *_bufferPool;NSDictionary *_command;NSString *_source,*_loadedKey;NSUInteger _epoch;
 NSMutableArray<PSFetch *> *_fetches;BOOL _active,_busy,_loading,_loaded;NSUInteger _imageRevision;NSTimer *_retryTimer;
 BOOL _hasPendingRender,_redeliver;double _pendingSeconds;CGSize _pendingSize;
}
- (instancetype)init {if((self=[super init])){_queue=dispatch_queue_create("tv.getportico.subtitles.render",DISPATCH_QUEUE_SERIAL);_bufferPool=[NSMutableArray new];_fetches=[NSMutableArray new];}return self;}
- (BOOL)active {return _active;}
- (void)clearRenderer {
 _imageRevision++;_loaded=NO;_loadedKey=nil;_hasPendingRender=NO;
 dispatch_async(_queue,^{ps_close(self->_renderer);self->_renderer=NULL;[self->_bufferPool removeAllObjects];});if(self.onImage)self.onImage(nil);
}
- (void)imageDiscarded {_redeliver=YES;}
- (void)invalidate {
 _epoch++;_active=NO;_command=nil;_source=nil;_loading=NO;
 [_retryTimer invalidate];_retryTimer=nil;
 for(PSFetch *f in _fetches)[f cancel];[_fetches removeAllObjects];
 [self clearRenderer];
}
- (void)failed:(NSString *)error transient:(BOOL)transient {
 _loading=NO;[_retryTimer invalidate];_retryTimer=nil;
 if(!transient){
  // Fence both pending loads and queued images before clearing a revoked/invalid renderer.
  _epoch++;for(PSFetch *f in _fetches)[f cancel];[_fetches removeAllObjects];[self clearRenderer];
  // A saved or server-provided VTT reading can take over after a local or streamed original/font fails.
  if([NSURL URLWithString:_source].isFileURL||[_command[@"documentUrl"] isKindOfClass:NSString.class])_active=NO;
 }else{
  // Never wipe an already-loaded subtitle track on a transient network glitch.
  if(!_loaded){
   NSUInteger epoch=_epoch;__weak PorticoSubtitleOverlay *weakSelf=self;
   _retryTimer=[NSTimer timerWithTimeInterval:5 repeats:NO block:^(NSTimer *timer){PorticoSubtitleOverlay *s=weakSelf;if(!s||!s->_active||s->_epoch!=epoch)return;s->_retryTimer=nil;[s load];}];[NSRunLoop.mainRunLoop addTimer:_retryTimer forMode:NSRunLoopCommonModes];
  }
 }
 if(self.onStatus)self.onStatus(error);
}
/* The URL must belong to this media grant's resource, including each font and IDX companion. */
- (NSURL *)scoped:(id)value source:(NSString *)source resource:(NSString *)resource {
 if([NSURL URLWithString:source].isFileURL)return PorticoLocalSubtitleURL(value,source,self.allowsLocalFile);
 return PorticoScopedSubtitleURL(value,source,resource);
}
- (NSURL *)companion:(NSDictionary *)render source:(NSString *)source index:(NSURL *)index {
 if(![NSURL URLWithString:source].isFileURL)return PorticoVobSubCompanionURL(render,source,index);
 NSURL *pair=[self scoped:render[@"companionUrl"] source:source resource:nil];
 return [index.pathExtension.lowercaseString isEqual:@"idx"]&&[pair.pathExtension.lowercaseString isEqual:@"sub"]&&[[pair.path stringByDeletingPathExtension]isEqual:[index.path stringByDeletingPathExtension]]?pair:nil;
}
- (void)fetch:(NSURL *)url limit:(NSUInteger)limit epoch:(NSUInteger)epoch done:(void (^)(NSData *))done {
 if(url.isFileURL){
  NSString *source=[_source copy];BOOL (^allowed)(NSURL *)=[self.allowsLocalFile copy];__weak PorticoSubtitleOverlay *weakSelf=self;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{NSData *data=PorticoReadLocalSubtitle(url,source,limit,allowed);
   dispatch_async(dispatch_get_main_queue(),^{PorticoSubtitleOverlay *s=weakSelf;if(!s||s->_epoch!=epoch)return;if(!data){[s failed:@"subtitle_download_unavailable" transient:NO];return;}done(data);});
  });return;
 }
 PSFetch *f=[PSFetch new];[_fetches addObject:f];__weak PorticoSubtitleOverlay *weakSelf=self;
 [f start:url limit:limit done:^(NSData *data,PSFetchFailure failure){PorticoSubtitleOverlay *s=weakSelf;if(!s||s->_epoch!=epoch)return;
  [s->_fetches removeObject:f];if(!data){[s failed:failure==PSFetchTransient?@"subtitle_connection_failed":@"subtitle_unavailable" transient:failure==PSFetchTransient];return;}done(data);
 }];
}
- (void)loadFonts:(NSArray *)named index:(NSUInteger)index total:(NSUInteger)total fonts:(NSMutableArray *)fonts resource:(NSString *)resource epoch:(NSUInteger)epoch done:(void (^)(NSArray *))done {
 if(_epoch!=epoch||!_active)return;
 if(index==named.count){done(fonts);return;}
 NSDictionary *font=[named[index] isKindOfClass:NSDictionary.class]?named[index]:nil;
 NSString *name=font[@"name"];NSURL *address=[self scoped:font[@"url"] source:_source resource:resource];
 if(!address||![name isKindOfClass:NSString.class]||name.length>160||!name.length||total>=32*1024*1024){[self failed:@"subtitle_font_invalid" transient:NO];return;}
 __weak PorticoSubtitleOverlay *weakSelf=self;
 [self fetch:address limit:MIN(8*1024*1024,32*1024*1024-total) epoch:epoch done:^(NSData *bytes){
  PorticoSubtitleOverlay *view=weakSelf;if(!view||view->_epoch!=epoch)return;
  [fonts addObject:@{@"name":name,@"data":bytes}];
  [view loadFonts:named index:index+1 total:total+bytes.length fonts:fonts resource:resource epoch:epoch done:done];
 }];
}
- (NSString *)payloadKeyForCommand:(NSDictionary *)command url:(NSURL *)url {
 id rev=command[@"resourceRevision"]?:command[@"revision"]?:command[@"render"][@"revision"]?:@"";
 return [NSString stringWithFormat:@"%@|%@",url.absoluteString?:@"",rev];
}
- (void)apply:(NSDictionary *)command source:(NSString *)source {
 NSDictionary *render=[command[@"render"] isKindOfClass:NSDictionary.class]?command[@"render"]:nil;
 NSString *kind=render[@"kind"];
 if(![@[@"ass",@"pgs",@"vobsub",@"dvb"] containsObject:kind]){if(_active)[self invalidate];return;}
 if(!PorticoSubtitleOverlayOffsetUS(command)){[self invalidate];if(self.onStatus)self.onStatus(@"subtitle_source_invalid");return;}
 NSURL *url=[self scoped:render[@"url"] source:source resource:nil];
 if(!url||([kind isEqual:@"vobsub"]&&![self companion:render source:source index:url])){[self invalidate];if(self.onStatus)self.onStatus(@"subtitle_source_invalid");return;}
 if([_command isEqual:command]&&[_source isEqual:source])return;
 // Fetch the subtitle payload and attached fonts once per (url, rev). If only non-payload fields
 // (such as offset) changed for an already-loaded payload, retain the active renderer without re-fetching.
 NSString *key=[self payloadKeyForCommand:command url:url];
 BOOL sameStyle=[(_command[@"style"]?:@{}) isEqual:(command[@"style"]?:@{})];
 if(_active&&_loaded&&[_loadedKey isEqual:key]&&sameStyle&&[_source isEqual:source]){_command=[command copy];return;}
 [self invalidate];_active=YES;_command=[command copy];_source=[source copy];[self load];
}
- (void)load {
 if(_loading||!_active)return;
 NSURL *url=[self scoped:_command[@"render"][@"url"] source:_source resource:nil];
 NSString *payloadKey=[self payloadKeyForCommand:_command url:url];
 if(_loaded&&[_loadedKey isEqual:payloadKey])return;
 [_retryTimer invalidate];_retryTimer=nil;_loading=YES;
 NSUInteger epoch=_epoch;NSDictionary *render=_command[@"render"];NSString *kind=render[@"kind"];
 NSDictionary *style=[_command[@"style"] isKindOfClass:NSDictionary.class]?_command[@"style"]:@{};
 BOOL overrideStyle=[style[@"keepStyling"] isEqual:@NO]||[style[@"useSystemCaptionStyle"] isEqual:@YES];
 // 18 at PlayResY 360 equals 5.0% of picture height, matching Portico's inline text overlay scale.
 UILabel *appearance=[UILabel new];[PorticoSubtitleSelection applyCaptionAppearanceToLabel:appearance baseSize:18 style:style italic:NO];
 CGFloat red=1,green=1,blue=1,alpha=1;[appearance.textColor getRed:&red green:&green blue:&blue alpha:&alpha];
 uint32_t foreground=((uint32_t)lround(red*255)<<24)|((uint32_t)lround(green*255)<<16)|((uint32_t)lround(blue*255)<<8)|(uint32_t)lround((1-alpha)*255);
 red=green=blue=0;alpha=0;[appearance.backgroundColor getRed:&red green:&green blue:&blue alpha:&alpha];
 uint32_t background=((uint32_t)lround(red*255)<<24)|((uint32_t)lround(green*255)<<16)|((uint32_t)lround(blue*255)<<8)|(uint32_t)lround((1-alpha)*255);
 NSString *fontName=appearance.font.familyName;if(!fontName.length||[fontName hasPrefix:@"."])fontName=@"Helvetica Neue";double fontSize=appearance.font.pointSize;
 NSString *resource=[url.path stringByDeletingLastPathComponent];
 __weak PorticoSubtitleOverlay *weakSelf=self;
 [self fetch:url limit:64*1024*1024 epoch:epoch done:^(NSData *data){
  PorticoSubtitleOverlay *s=weakSelf;if(!s)return;
  void (^finish)(NSData *,NSArray *)=^(NSData *pair,NSArray *fonts){
   PorticoSubtitleOverlay *owner=weakSelf;if(!owner||owner->_epoch!=epoch)return;
   if(data.length+pair.length>64*1024*1024){[owner failed:@"subtitle_size_exceeded" transient:NO];return;}
   dispatch_async(owner->_queue,^{
    BOOL fontsValid=YES;PSFont attached[16]={0};for(NSUInteger i=0;i<fonts.count;i++){
     CFArrayRef descriptors=CTFontManagerCreateFontDescriptorsFromData((__bridge CFDataRef)fonts[i][@"data"]);BOOL valid=descriptors&&CFArrayGetCount(descriptors)>0;if(descriptors)CFRelease(descriptors);
     if(!valid){fontsValid=NO;break;}attached[i].name=[fonts[i][@"name"] UTF8String];attached[i].bytes=[fonts[i][@"data"] bytes];attached[i].size=[fonts[i][@"data"] length];}
    char error[256]={0};NSData *payload=[kind isEqual:@"ass"]?PorticoSanitizeASSPayload(data):data;
    PSRenderer *next=fontsValid?ps_open(kind.UTF8String,payload.bytes,payload.length,pair.bytes,pair.length,attached,fonts.count,error,sizeof(error)):NULL;
    if(next&&overrideStyle){BOOL box=[@[@"translucent",@"opaque"] containsObject:style[@"background"]];PSStyle override={fontName.UTF8String,fontSize,foreground,background,box?3:1,[style[@"position"] isEqual:@"top"]?8:2,[style[@"background"] isEqual:@"none"]?0:2,[style[@"background"] isEqual:@"shadow"]?2:0,[style[@"position"] isEqual:@"raised"]?.20:.08};ps_style(next,&override);}
    NSString *failure=next?@"":fontsValid?@"subtitle_decode_failed":@"subtitle_font_invalid";
    dispatch_async(dispatch_get_main_queue(),^{PorticoSubtitleOverlay *view=weakSelf;if(!view||view->_epoch!=epoch){dispatch_async(owner->_queue,^{ps_close(next);});return;}
     if(!next){[view failed:failure transient:NO];return;}
     view->_loading=NO;view->_loaded=YES;view->_loadedKey=[payloadKey copy];view->_imageRevision++;
     dispatch_async(view->_queue,^{ps_close(view->_renderer);view->_renderer=next;});
     if(view.onStatus)view.onStatus(failure);
    });
   });
  };
  if([kind isEqual:@"vobsub"]){
   NSURL *pair=[s companion:render source:s->_source index:url];if(!pair){[s failed:@"subtitle_source_invalid" transient:NO];return;}
   [s fetch:pair limit:64*1024*1024-data.length epoch:epoch done:^(NSData *bytes){finish(bytes,@[]);}];return;
  }
  if(render[@"fonts"]&&![render[@"fonts"] isKindOfClass:NSArray.class]){[s failed:@"subtitle_font_invalid" transient:NO];return;}
  NSArray *named=[render[@"fonts"] isKindOfClass:NSArray.class]?render[@"fonts"]:@[];
  if(named.count>16){[s failed:@"subtitle_font_invalid" transient:NO];return;}
  [s loadFonts:named index:0 total:0 fonts:[NSMutableArray new] resource:resource epoch:epoch done:^(NSArray *fonts){finish(nil,fonts);}];
 }];
}
- (PSSubtitleBuffer *)checkoutBufferForSize:(size_t)size {
 // Called exclusively on _queue. Reuse an idle buffer from our small double/triple-buffer pool
 // so CoreAnimation can safely finish compositing the previous CGImage while we write the next.
 for(PSSubtitleBuffer *candidate in _bufferPool){
  if(!atomic_load_explicit(&candidate->_inUse,memory_order_acquire)){
   if([candidate ensureCapacity:size]){
    atomic_store_explicit(&candidate->_inUse,true,memory_order_release);
    return candidate;
   }
  }
 }
 PSSubtitleBuffer *fresh=[PSSubtitleBuffer new];
 if(![fresh ensureCapacity:size])return nil;
 atomic_store_explicit(&fresh->_inUse,true,memory_order_release);
 if(_bufferPool.count<3)[_bufferPool addObject:fresh];
 return fresh;
}
- (void)renderAtSourceTime:(double)seconds size:(CGSize)pixels {
 if(!_active||!_loaded||!isfinite(seconds)||seconds<0||!isfinite(pixels.width)||!isfinite(pixels.height))return;
 int width=(int)llround(pixels.width),height=(int)llround(pixels.height);
 if(width<1||height<1)return;
 // Coalesce the latest render request while a render is in flight so paused/scrubbing redraws are not dropped.
 if(_busy){_hasPendingRender=YES;_pendingSeconds=seconds;_pendingSize=pixels;return;}
 _hasPendingRender=NO;
 // Cap subtitle raster surface to min(screenBounds, 1920x1080) (max ~8.3 MB RGBA instead of 37.7 MB at 4K).
#if !TARGET_OS_TV
 CGSize screenBounds=UIScreen.mainScreen.nativeBounds.size;
#else
 CGFloat screenScale=UIScreen.mainScreen.scale>0?UIScreen.mainScreen.scale:1.0;
 CGSize screenBounds=CGSizeMake(UIScreen.mainScreen.bounds.size.width*screenScale,UIScreen.mainScreen.bounds.size.height*screenScale);
#endif
 double maxW=1920.0,maxH=1080.0;
 if(screenBounds.width>0&&screenBounds.height>0){
  double screenLong=MAX(screenBounds.width,screenBounds.height),screenShort=MIN(screenBounds.width,screenBounds.height);
  if(width>=height){maxW=MIN(1920.0,screenLong);maxH=MIN(1080.0,screenShort);}
  else{maxW=MIN(1080.0,screenShort);maxH=MIN(1920.0,screenLong);}
 }
 double scale=MIN(1.0,MIN(maxW/width,maxH/height));
 width=MAX(1,(int)llround(width*scale));height=MAX(1,(int)llround(height*scale));
 NSNumber *offset=PorticoSubtitleOverlayOffsetUS(_command);
 if(!offset){[self invalidate];if(self.onStatus)self.onStatus(@"subtitle_source_invalid");return;}
 int64_t us=(int64_t)llround(seconds*1000000-offset.doubleValue);
 if(us<0){_redeliver=YES;if(self.onImage)self.onImage(nil);return;}
 NSUInteger epoch=_epoch,imageRevision=_imageRevision;BOOL redeliver=_redeliver;_redeliver=NO;_busy=YES;
 __weak PorticoSubtitleOverlay *weakSelf=self;
 dispatch_async(_queue,^{
  int w=0,h=0,changed=0;const uint8_t *rgba=ps_render(self->_renderer,us,width,height,&w,&h,&changed);
  if(redeliver)changed=1;
  UIImage *image=nil;if(rgba&&changed&&w>0&&h>0){
   size_t byteSize=(size_t)w*(size_t)h*4;
   PSSubtitleBuffer *buf=[self checkoutBufferForSize:byteSize];
   if(buf){
    memcpy(buf->_bytes,rgba,byteSize);
    void *retained=(__bridge_retained void *)buf;
    CGDataProviderRef provider=CGDataProviderCreateWithData(retained,buf->_bytes,byteSize,PorticoReleaseSubtitleBuffer);
    if(provider){
     CGImageRef cg=CGImageCreate(w,h,8,32,w*4,PorticoSubtitleColorSpace(),kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big,provider,NULL,NO,kCGRenderingIntentDefault);
     if(cg){image=[UIImage imageWithCGImage:cg];CGImageRelease(cg);}
     CGDataProviderRelease(provider);
    }else{
     PorticoReleaseSubtitleBuffer(retained,buf->_bytes,byteSize);
    }
   }
  }
  dispatch_async(dispatch_get_main_queue(),^{PorticoSubtitleOverlay *s=weakSelf;if(!s)return;s->_busy=NO;
   if(s->_active&&s->_loaded&&s->_epoch==epoch&&s->_imageRevision==imageRevision&&s.onImage){if(changed)s.onImage(image);}
   else if(changed)s->_redeliver=YES;
   if(s->_hasPendingRender){double pendingSeconds=s->_pendingSeconds;CGSize pendingSize=s->_pendingSize;s->_hasPendingRender=NO;[s renderAtSourceTime:pendingSeconds size:pendingSize];}
  });
 });
}
- (void)dealloc {[_retryTimer invalidate];for(PSFetch *f in _fetches)[f cancel];PSRenderer *r=_renderer;NSMutableArray *pool=_bufferPool;dispatch_async(_queue,^{ps_close(r);[pool removeAllObjects];});}
@end
