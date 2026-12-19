#import <Foundation/Foundation.h>
#import <math.h>
#import "PorticoServerTrust.h"
#import "PorticoReadingStreamDriver.h"

typedef void (^PorticoTransportResolve)(id result);
typedef void (^PorticoTransportReject)(NSString *code,NSString *message,NSError *error);

// Queue HTTP requests carry a device proof. Never follow redirects, bypass TLS
// validation, or accumulate an unbounded response. There is no background media
// player here; Reading also uses this same transport for bounded binary reads.
//
// PERF-04: every request used to open its own NSURLSession, so each API call paid a new TCP
// connection and TLS handshake, and a 17th concurrent request was rejected outright. Now four
// shared, ephemeral, cookie-less, cache-less sessions (so connections and TLS sessions are
// reused), at most 12 requests in flight and up to 64 waiting, with control work first. The security bounds are
// unchanged and enforced per task: no redirects, 1 MB controls / 8 MB API GETs / up to 32 MB Reading bytes.
// Ordinary sessions use 15 s; subtitle uploads use 60 s idle / 110 s total.
// Paged owner metadata previews use caller cancellation and Foundation resource policy.
@interface PorticoQueueRequest : NSObject
@property(nonatomic,strong) NSURLSessionTask *task;
@property(nonatomic,strong) NSURLRequest *wire;
@property(nonatomic,strong) NSMutableData *data;
@property(nonatomic,strong) NSHTTPURLResponse *response;
@property(nonatomic,copy) PorticoTransportResolve resolve;
@property(nonatomic,copy) PorticoTransportReject reject;
@property(nonatomic,copy) NSString *identifier;
@property(nonatomic,weak) id owner;
@property(nonatomic) BOOL completed;
@property(nonatomic) BOOL started;
@property(nonatomic) BOOL critical;
@property(nonatomic) BOOL subtitleUpload;
@property(nonatomic) BOOL bulkPreview;
@property(nonatomic) NSUInteger responseLimit;
@property(nonatomic) BOOL binaryResponse;
@property(nonatomic) BOOL streamingResponse;
@property(nonatomic) BOOL streamOpened;
@property(nonatomic) BOOL streamEOF;
@property(nonatomic) BOOL streamRetired;
@property(nonatomic,strong) id<PorticoReadingStreamDriver> streamDriver;
@property(nonatomic) BOOL streamPullInFlight;
@property(nonatomic) uint64_t streamByteCount;
@property(nonatomic,copy) PorticoTransportResolve streamResolve;
@property(nonatomic,copy) PorticoTransportReject streamReject;
@property(nonatomic,copy) NSString *streamTerminalFailure;
/** Set before -finish: when the failure was a refused certificate. */
@property(nonatomic,copy) NSString *failureCode;
- (void)finish:(NSString *)failure;
- (NSArray<PorticoQueueRequest *> *)finishReturningReady:(NSString *)failure;
- (void)transportFailed:(NSError *)error;
- (NSArray<PorticoQueueRequest *> *)transportFailedReturningReady:(NSError *)error;
- (void)openStreamResponse:(NSHTTPURLResponse *)response;
- (void)deliverStream;
- (void)readStreamOwnedBy:(id)owner resolve:(PorticoTransportResolve)resolve reject:(PorticoTransportReject)reject;
@end
static NSMutableDictionary<NSString *,PorticoQueueRequest *> *PorticoQueueRequests;
static NSMutableArray<PorticoQueueRequest *> *PorticoQueueWaiting;
static NSInteger PorticoQueueActive, PorticoQueueReads;
static const NSInteger PorticoQueueMaxActive=12;
static const NSTimeInterval PorticoSubtitleUploadIdleTimeout=60,PorticoSubtitleUploadTimeout=110;
static const NSUInteger PorticoStreamChunkLimit=1048576,PorticoStreamPullLimit=49152;

static BOOL PorticoBulkMetadataPreview(NSURLRequest *wire) {
 return [wire.HTTPMethod isEqualToString:@"POST"]&&[wire.URL.path isEqualToString:@"/v1/metadata/bulk/preview"]&&wire.URL.query==nil;
}

static BOOL PorticoResponseHasContentEncoding(NSHTTPURLResponse *response) {
 for(id key in response.allHeaderFields){
  if([[key description] caseInsensitiveCompare:@"Content-Encoding"]==NSOrderedSame){
   NSString *value=[[response.allHeaderFields[key] description] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
   return value.length>0&&[value caseInsensitiveCompare:@"identity"]!=NSOrderedSame;
  }
 }
 return NO;
}
// NSURLSession transparently decompresses gzip/deflate/br response bodies while keeping the
// wire Content-Encoding and compressed Content-Length in allHeaderFields. Strip both on decoded
// non-HEAD responses (matching Android OkHttp) so callers never compare wire length to decoded bytes.
static NSDictionary *PorticoQueueResponseHeaders(NSHTTPURLResponse *response,BOOL stripDecodedBodyHeaders) {
 BOOL encoded=stripDecodedBodyHeaders&&PorticoResponseHasContentEncoding(response);
 NSMutableDictionary *headers=[NSMutableDictionary dictionary];
 for(id key in response.allHeaderFields){
  NSString *name=[key description];
  if(encoded&&([name caseInsensitiveCompare:@"Content-Encoding"]==NSOrderedSame||[name caseInsensitiveCompare:@"Content-Length"]==NSOrderedSame))continue;
  headers[name]=[response.allHeaderFields[key] description];
 }
 return headers;
}

@interface PorticoQueueTransport : NSObject<NSURLSessionDataDelegate,NSURLSessionTaskDelegate>
+ (void)launchRequests:(NSArray<PorticoQueueRequest *> *)initial;
+ (NSArray<PorticoQueueRequest *> *)release:(PorticoQueueRequest *)request;
@end
@implementation PorticoQueueTransport
+ (NSURLSession *)sessionFor:(BOOL)critical subtitleUpload:(BOOL)subtitleUpload bulkPreview:(BOOL)bulkPreview {
 static NSURLSession *reads,*writes,*uploads,*previews;static dispatch_once_t once;
 dispatch_once(&once,^{
  // Separate socket pools keep ten slow reads from occupying the control connections.
  // Resource timeouts apply to every task in a session, so uploads need a separate lane.
  for(NSInteger lane=0;lane<4;lane++){
   NSURLSessionConfiguration *configuration=NSURLSessionConfiguration.ephemeralSessionConfiguration;
   // A paged preview keeps Foundation's default resource lifetime; caller
   // cancellation owns the operation. Other lanes keep their existing timers.
   if(lane==3)configuration.timeoutIntervalForRequest=configuration.timeoutIntervalForResource;
   else {configuration.timeoutIntervalForRequest=lane==2?PorticoSubtitleUploadIdleTimeout:15;configuration.timeoutIntervalForResource=lane==2?PorticoSubtitleUploadTimeout:15;}configuration.HTTPShouldSetCookies=NO;configuration.HTTPCookieStorage=nil;configuration.URLCredentialStorage=nil;configuration.URLCache=nil;configuration.requestCachePolicy=NSURLRequestReloadIgnoringLocalCacheData;configuration.HTTPMaximumConnectionsPerHost=lane?2:10;
   NSOperationQueue *queue=[NSOperationQueue new];queue.maxConcurrentOperationCount=1;queue.name=lane==3?@"tv.getportico.metadata-preview":lane==2?@"tv.getportico.subtitle-uploads":lane?@"tv.getportico.control":@"tv.getportico.reads";
   NSURLSession *session=[NSURLSession sessionWithConfiguration:configuration delegate:[PorticoQueueTransport new] delegateQueue:queue];
   if(lane==3)previews=session;else if(lane==2)uploads=session;else if(lane)writes=session;else reads=session;
  }
 });
 return bulkPreview?previews:subtitleUpload?uploads:critical?writes:reads;
}
+ (NSURLSession *)sessionFor:(BOOL)critical subtitleUpload:(BOOL)subtitleUpload {
 return [self sessionFor:critical subtitleUpload:subtitleUpload bulkPreview:NO];
}
+ (NSURLSession *)sessionFor:(BOOL)critical {
 return [self sessionFor:critical subtitleUpload:NO];
}
/** Caller holds the class lock. Claims admission slots without acquiring any request lock or starting I/O. */
+ (NSArray<PorticoQueueRequest *> *)dequeueReady {
 NSMutableArray<PorticoQueueRequest *> *ready=[NSMutableArray array];
 while(PorticoQueueActive<PorticoQueueMaxActive&&PorticoQueueWaiting.count){
  NSUInteger index=[PorticoQueueWaiting indexOfObjectPassingTest:^BOOL(PorticoQueueRequest *r,NSUInteger i,BOOL *stop){return r.critical;}];
  if(index==NSNotFound){if(PorticoQueueReads>=10)break;index=0;}
  PorticoQueueRequest *next=PorticoQueueWaiting[index];[PorticoQueueWaiting removeObjectAtIndex:index];
  next.started=YES;PorticoQueueActive++;if(!next.critical)PorticoQueueReads++;
  [ready addObject:next];
 }
 return ready;
}
/** Starts admitted requests outside the class lock while checking `completed` under each request lock so
 * cancelled or timed-out waiting requests never create or resume an NSURLSessionTask. */
+ (void)launchRequests:(NSArray<PorticoQueueRequest *> *)initial {
 NSMutableArray<PorticoQueueRequest *> *pending=[initial mutableCopy];
 while(pending.count){
  PorticoQueueRequest *request=pending.firstObject;[pending removeObjectAtIndex:0];
  NSArray<PorticoQueueRequest *> *more=nil;
  @synchronized(request){
   if(request.completed)continue;
   if(request.streamingResponse){
    Class driverClass=NSClassFromString(@"PorticoReadingByteStream");
    if(!driverClass){more=[request finishReturningReady:@"network_stream_unavailable"];}
    else{
     id<PorticoReadingStreamDriver> driver=[driverClass new];
     request.streamDriver=driver;
     NSMutableURLRequest *wire=[request.wire mutableCopy];[NSURLProtocol setProperty:request.identifier forKey:@"portico.queue.stream" inRequest:wire];request.wire=wire;
     __weak PorticoQueueRequest *weakRequest=request;
     [driver openWithSession:[self sessionFor:request.critical] request:wire attached:^(NSURLSessionTask *task){
      PorticoQueueRequest *current=weakRequest;if(!current){[task cancel];return;}
      @synchronized(current){if(current.completed){[task cancel];return;}task.taskDescription=current.identifier;current.task=task;}
     } headers:^(NSHTTPURLResponse *response){
      PorticoQueueRequest *current=weakRequest;if(!current)return;
      @synchronized(current){[current openStreamResponse:response];}
     } failure:^(NSError *error){
      PorticoQueueRequest *current=weakRequest;if(!current)return;
      NSArray<PorticoQueueRequest *> *ready=nil;
      @synchronized(current){if(!current.completed)ready=[current transportFailedReturningReady:error];}
      if(ready.count)[PorticoQueueTransport launchRequests:ready];
     }];
    }
   }else{
    NSURLSessionDataTask *task=[[self sessionFor:request.critical subtitleUpload:request.subtitleUpload bulkPreview:request.bulkPreview] dataTaskWithRequest:request.wire];
    task.taskDescription=request.identifier;
    request.task=task;
    [task resume];
   }
  }
  if(more.count)[pending addObjectsFromArray:more];
 }
}
+ (void)submit:(PorticoQueueRequest *)request domain:(NSString *)domain busy:(NSString *)busy {
 NSArray<PorticoQueueRequest *> *ready=nil;
 BOOL rejected=NO,scheduleTimeout=NO;
 NSTimeInterval timeout=0;
 @synchronized(PorticoQueueRequest.class){
  if(!PorticoQueueRequests)PorticoQueueRequests=[NSMutableDictionary dictionary];if(!PorticoQueueWaiting)PorticoQueueWaiting=[NSMutableArray array];
  request.bulkPreview=PorticoBulkMetadataPreview(request.wire);
  request.critical=!request.bulkPreview&&![@[@"GET",@"HEAD"] containsObject:request.wire.HTTPMethod];
  if(request.bulkPreview){NSMutableURLRequest *wire=[request.wire mutableCopy];wire.timeoutInterval=[self sessionFor:NO subtitleUpload:NO bulkPreview:YES].configuration.timeoutIntervalForRequest;request.wire=wire;}
  NSUInteger reads=0;for(PorticoQueueRequest *r in PorticoQueueRequests.allValues)if(!r.critical)reads++;
  if(PorticoQueueRequests[request.identifier]||PorticoQueueRequests.count>=76||(!request.critical&&reads>=66)){rejected=YES;}
  else{
   PorticoQueueRequests[request.identifier]=request;[PorticoQueueWaiting addObject:request];
   timeout=request.subtitleUpload?PorticoSubtitleUploadTimeout:request.wire.timeoutInterval;
   scheduleTimeout=!request.bulkPreview;
   ready=[self dequeueReady];
  }
 }
 if(rejected){request.reject(domain,busy,nil);return;}
 // Include queue residence in the operation's deadline. Cancellation releases admission once.
 if(scheduleTimeout)dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(timeout*NSEC_PER_SEC)),dispatch_get_global_queue(QOS_CLASS_UTILITY,0),^{
  NSArray<PorticoQueueRequest *> *next=nil;
  @synchronized(request){if(!request.completed){request.failureCode=@"timeout";next=[request finishReturningReady:@"The request took too long."];}}
  if(next.count)[PorticoQueueTransport launchRequests:next];
 });
 if(ready.count)[self launchRequests:ready];
}
/** Caller holds the class lock. Returns newly admitted waiting requests to launch outside the lock. */
+ (NSArray<PorticoQueueRequest *> *)release:(PorticoQueueRequest *)request {
 if(!request.streamTerminalFailure&&PorticoQueueRequests[request.identifier]==request)[PorticoQueueRequests removeObjectForKey:request.identifier];
 if(!request.started){[PorticoQueueWaiting removeObjectIdenticalTo:request];return nil;}
 request.started=NO;
 PorticoQueueActive=MAX(0,PorticoQueueActive-1);if(!request.critical)PorticoQueueReads=MAX(0,PorticoQueueReads-1);
 return [self dequeueReady];
}
+ (void)cancelOwnedBy:(id)owner {
 NSArray<PorticoQueueRequest *> *owned;
 @synchronized(PorticoQueueRequest.class){owned=[PorticoQueueRequests.allValues filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(PorticoQueueRequest *r,NSDictionary *b){return r.owner==owner||r.owner==nil;}]];}
 NSMutableArray<PorticoQueueRequest *> *toLaunch=[NSMutableArray array];
 for(PorticoQueueRequest *request in owned){
  NSArray<PorticoQueueRequest *> *released=nil;
  @synchronized(request){
   request.streamRetired=YES;request.failureCode=@"cancelled";request.streamTerminalFailure=nil;
   if(request.completed){@synchronized(PorticoQueueRequest.class){released=[self release:request];}}
   else{released=[request finishReturningReady:@"The app reloaded."];}
  }
  if(released.count)[toLaunch addObjectsFromArray:released];
 }
 if(toLaunch.count)[self launchRequests:toLaunch];
}
- (PorticoQueueRequest *)requestFor:(NSURLSessionTask *)task {
 PorticoQueueRequest *request=nil;BOOL byStreamProperty=NO;
 @synchronized(PorticoQueueRequest.class){
  request=task.taskDescription?PorticoQueueRequests[task.taskDescription]:nil;
  if(!request){
   id identifier=task.originalRequest?[NSURLProtocol propertyForKey:@"portico.queue.stream" inRequest:task.originalRequest]:nil;
   request=[identifier isKindOfClass:NSString.class]?PorticoQueueRequests[identifier]:nil;
   byStreamProperty=request!=nil;
  }
 }
 if(!request)return nil;
 @synchronized(request){
  if(byStreamProperty&&request.streamDriver&&!request.completed&&!request.task&&[request.wire.URL isEqual:task.originalRequest.URL]){request.task=task;task.taskDescription=request.identifier;}
  return request.task==task?request:nil;
 }
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))completionHandler {
 completionHandler(nil);[[self requestFor:task] finish:@"Queue control redirects are not allowed."];
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
 PorticoQueueRequest *request=[self requestFor:task];
 if(!request){completionHandler(NSURLSessionResponseCancel);return;}
 NSArray<PorticoQueueRequest *> *ready=nil;
 @synchronized(request){
  if(request.completed){completionHandler(NSURLSessionResponseCancel);return;}
  // HEAD describes the complete resource, not bytes transferred in this response.
  BOOL head=[request.wire.HTTPMethod isEqualToString:@"HEAD"];
  if(![response isKindOfClass:NSHTTPURLResponse.class]||(!request.streamingResponse&&!head&&response.expectedContentLength>(long long)(request.responseLimit?:1048576))){
   completionHandler(NSURLSessionResponseCancel);ready=[request finishReturningReady:@"Queue response exceeded its limit."];
  }else{
   request.response=(NSHTTPURLResponse *)response;
   if(request.streamingResponse){
    if(request.streamDriver)completionHandler(NSURLSessionResponseAllow);
    else{completionHandler(NSURLSessionResponseCancel);ready=[request finishReturningReady:@"network_stream_driver_missing"];}
   }else{
    completionHandler(NSURLSessionResponseAllow);
   }
  }
 }
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
 PorticoQueueRequest *request=[self requestFor:task];if(!request)return;
 NSArray<PorticoQueueRequest *> *ready=nil;
 @synchronized(request){
  if(request.completed)return;
  if(request.streamingResponse){
   // There is no suspended-data-task fallback: only AsyncBytes supplies the body.
   if(!request.streamDriver)ready=[request finishReturningReady:@"network_stream_driver_missing"];
  }else{
   NSUInteger limit=request.responseLimit?:1048576;
   if(request.data.length>limit||data.length>limit-request.data.length)ready=[request finishReturningReady:@"Queue response exceeded its limit."];
   else [request.data appendData:data];
  }
 }
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
- (void)URLSession:(NSURLSession *)session didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completionHandler {
 [PorticoServerTrust handleChallenge:challenge completion:completionHandler];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
 PorticoQueueRequest *request=[self requestFor:task];if(!request)return;
 BOOL hasDriver=NO;@synchronized(request){hasDriver=request.streamDriver!=nil;}
 if(hasDriver){if(error)[request transportFailed:error];return;}
 [request transportFailed:error];
}
@end

@implementation PorticoQueueRequest
- (void)openStreamResponse:(NSHTTPURLResponse *)response {
 NSArray<PorticoQueueRequest *> *ready=nil;
 @synchronized(self){
  if(self.completed||self.streamOpened)return;
  if(![response.URL isEqual:self.wire.URL]){ready=[self finishReturningReady:@"network_stream_response_invalid"];}
  else{
   self.response=response;self.streamOpened=YES;
   PorticoTransportResolve resolve=self.resolve;self.resolve=nil;self.reject=nil;
   resolve(@{@"status":@(response.statusCode),@"headers":PorticoQueueResponseHeaders(response,YES)});
  }
 }
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
- (NSArray<PorticoQueueRequest *> *)transportFailedReturningReady:(NSError *)error {
 @synchronized(self){if(self.completed)return nil;
 PorticoQueueRequest *request=self;
 if([PorticoServerTrust isRefusal:error]){request.failureCode=@"certificate_untrusted";return [request finishReturningReady:@"The server's certificate is not trusted yet."];}
 // What the failure means to the person, as Android reports it: no answer in time, or nothing reached
 // the server. Anything else keeps the transport's own code (a write's outcome stays unknown).
 if([error.domain isEqualToString:NSURLErrorDomain])switch(error.code){
  case NSURLErrorTimedOut:request.failureCode=@"timeout";return [request finishReturningReady:@"The request took too long."];
  case NSURLErrorCannotFindHost:case NSURLErrorCannotConnectToHost:case NSURLErrorDNSLookupFailed:case NSURLErrorNotConnectedToInternet:
   request.failureCode=@"network";return [request finishReturningReady:@"The server could not be reached."];
  default:break;
 }
 return [request finishReturningReady:error?@"The queue request could not be confirmed.":nil];
 }
}
- (void)transportFailed:(NSError *)error {
 NSArray<PorticoQueueRequest *> *ready=[self transportFailedReturningReady:error];
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
/** Caller holds the request lock. Only a pending pull may resume the upstream task. */
- (void)deliverStream {
 if(!self.streamResolve||self.completed)return;
 if(self.data.length){
  NSUInteger length=MIN(self.data.length,PorticoStreamPullLimit);
  NSString *body=[[self.data subdataWithRange:NSMakeRange(0,length)] base64EncodedStringWithOptions:0];
  [self.data replaceBytesInRange:NSMakeRange(0,length) withBytes:NULL length:0];
  PorticoTransportResolve resolve=self.streamResolve;self.streamResolve=nil;self.streamReject=nil;
  resolve(@{@"done":@NO,@"bodyBase64":body});return;
 }
 if(self.streamEOF){
  PorticoTransportResolve resolve=self.streamResolve;self.streamResolve=nil;self.streamReject=nil;
  [self finish:nil];resolve(@{@"done":@YES,@"bodyBase64":@""});return;
 }
 if(self.streamDriver){
  if(self.streamPullInFlight)return;
  self.streamPullInFlight=YES;id<PorticoReadingStreamDriver> driver=self.streamDriver;
  [driver readWithCompletion:^(NSData *data,BOOL atEOF,NSError *error){
   NSArray<PorticoQueueRequest *> *ready=nil;
   @synchronized(self){
    if(self.completed||self.streamDriver!=driver)return;self.streamPullInFlight=NO;
    if(error){ready=[self transportFailedReturningReady:error];}
    else if(data.length>PorticoStreamPullLimit||(!data.length&&!atEOF)||self.streamByteCount>UINT64_MAX-data.length){ready=[self finishReturningReady:@"network_stream_read_invalid"];}
    else{
     self.streamByteCount+=data.length;
     // Content-Length describes encoded bytes; compare only an identity body.
     NSString *encoding=nil;for(id key in self.response.allHeaderFields)if([[key description] caseInsensitiveCompare:@"Content-Encoding"]==NSOrderedSame)encoding=[self.response.allHeaderFields[key] description];
     long long expected=([@[@204,@304] containsObject:@(self.response.statusCode)])?0:self.response.expectedContentLength;
     if(atEOF&&(!encoding.length||[encoding caseInsensitiveCompare:@"identity"]==NSOrderedSame)&&expected>=0&&self.streamByteCount!=(uint64_t)expected){ready=[self finishReturningReady:@"network_stream_incomplete"];}
     else{[self.data appendData:data];self.streamEOF=atEOF;[self deliverStream];}
    }
   }
   if(ready.count)[PorticoQueueTransport launchRequests:ready];
  }];
  return;
 }
 [self finish:@"network_stream_driver_missing"];
}
- (void)readStreamOwnedBy:(id)owner resolve:(PorticoTransportResolve)resolve reject:(PorticoTransportReject)reject {
 NSArray<PorticoQueueRequest *> *ready=nil;
 @synchronized(self){
  if(!self.streamingResponse||!self.streamOpened||!owner||self.owner!=owner||self.streamRetired){reject(@"cancelled",@"network_stream_retired",nil);return;}
  if(self.completed){
   NSString *code=self.failureCode?:@"queue_transport",*failure=self.streamTerminalFailure?:@"network_stream_retired";
   self.streamTerminalFailure=nil;@synchronized(PorticoQueueRequest.class){ready=[PorticoQueueTransport release:self];}
   reject(code,failure,nil);
  }else if(self.streamResolve){reject(@"queue_transport",@"network_stream_read_pending",nil);return;}
  else{self.streamResolve=resolve;self.streamReject=reject;[self deliverStream];}
 }
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
- (NSArray<PorticoQueueRequest *> *)finishReturningReady:(NSString *)failure {
 NSArray<PorticoQueueRequest *> *ready=nil;
 @synchronized(self) {if(self.completed)return nil;self.completed=YES;
 [self.streamDriver cancel];
 if(self.task)[self.task cancel];
 if(self.streamingResponse&&self.streamOpened&&failure&&!self.streamReject&&self.owner&&!self.streamRetired)self.streamTerminalFailure=failure;
 @synchronized(PorticoQueueRequest.class){ready=[PorticoQueueTransport release:self];}
 if(self.streamingResponse&&self.streamOpened){
  if(failure&&self.streamReject)self.streamReject(self.failureCode?:@"queue_transport",failure,nil);
  self.streamResolve=nil;self.streamReject=nil;
  // Retain only a bounded terminal error (no URL/body/credentials) for the next pull.
  // An abandoned handle expires instead of retaining queue admission indefinitely.
  if(self.streamTerminalFailure)dispatch_after(dispatch_time(DISPATCH_TIME_NOW,15*NSEC_PER_SEC),dispatch_get_global_queue(QOS_CLASS_UTILITY,0),^{
   NSArray<PorticoQueueRequest *> *more=nil;
   @synchronized(self){if(self.streamTerminalFailure){self.streamTerminalFailure=nil;@synchronized(PorticoQueueRequest.class){more=[PorticoQueueTransport release:self];}}}
   if(more.count)[PorticoQueueTransport launchRequests:more];
  });
 }else if(failure){self.reject(self.failureCode?:@"queue_transport",failure,nil);}else{
  NSString *body=self.binaryResponse?[self.data base64EncodedStringWithOptions:0]:[[NSString alloc] initWithData:self.data encoding:NSUTF8StringEncoding];
  if(!body||!self.response){self.reject(@"queue_transport",@"Invalid queue response.",nil);}else{
   self.resolve(@{@"status":@(self.response.statusCode),@"headers":PorticoQueueResponseHeaders(self.response,![self.wire.HTTPMethod isEqualToString:@"HEAD"]),self.binaryResponse?@"bodyBase64":@"body":body});
  }
 }
 self.resolve=nil;self.reject=nil;self.task=nil;self.streamDriver=nil;self.wire=nil;self.data=nil;self.response=nil;
 }
 return ready;
}
- (void)finish:(NSString *)failure {
 NSArray<PorticoQueueRequest *> *ready=[self finishReturningReady:failure];
 if(ready.count)[PorticoQueueTransport launchRequests:ready];
}
@end

/** A book's own address on the rebuilt server and nothing wider (API.md: /v1/media/{grant}/source, /parts/{path},
 * /pages/{n}). The grant is the exact form the server signs (`b.` and 118 base64url characters, reading.go sign), never
 * any segment. Returns "source", "pages" or "parts" for an allowed path and query, else nil. A part's path is decoded
 * once and refused if any segment is empty, `.` or `..`, or holds a slash, backslash, percent sign or control character
 * after that one decoding (so encoded and double-encoded slashes and dots are refused too). */
static NSString *PorticoReadingMediaKind(NSURLComponents *parts) {
 NSString *path=parts.percentEncodedPath,*query=parts.percentEncodedQuery;
 if(!path||parts.fragment)return nil;
 NSRegularExpression *shape=[NSRegularExpression regularExpressionWithPattern:@"^/v1/media/b\\.[A-Za-z0-9_-]{118}/(.+)$" options:0 error:nil];
 NSTextCheckingResult *match=[shape firstMatchInString:path options:0 range:NSMakeRange(0,path.length)];
 if(!match)return nil;
 NSString *rest=[path substringWithRange:[match rangeAtIndex:1]];
 if([rest isEqualToString:@"source"])return query?nil:@"source";
 if([rest rangeOfString:@"^pages/(?:0|[1-9][0-9]{0,9})$" options:NSRegularExpressionSearch].location!=NSNotFound)
  return !query||[query rangeOfString:@"^w=(?:0|[1-9][0-9]{0,5})$" options:NSRegularExpressionSearch].location!=NSNotFound?@"pages":nil;
 if(query||![rest hasPrefix:@"parts/"])return nil;
 NSArray<NSString *> *segments=[[rest substringFromIndex:6] componentsSeparatedByString:@"/"];
 NSCharacterSet *refused=[NSCharacterSet characterSetWithCharactersInString:@"/\\%"];
 for(NSString *segment in segments){
  NSString *decoded=segment.length?[segment stringByRemovingPercentEncoding]:nil;
  if(!decoded.length||[decoded isEqualToString:@"."]||[decoded isEqualToString:@".."]||[decoded rangeOfCharacterFromSet:refused].location!=NSNotFound
    ||[decoded rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound)return nil;
 }
 return @"parts";
}

/** Reading byte reads use the existing queue/trust/session/cancel machinery. This builder
 * grants no authority: the normal identity/certificate gate and server session still apply. */
static PorticoQueueRequest *PorticoReadingBytesRequest(id identifier,id rawURL,id method,id headers,id byteLimit,id owner,PorticoTransportResolve resolve,PorticoTransportReject reject) {
 BOOL valid=[identifier isKindOfClass:NSString.class]&&[identifier length]>0&&[identifier length]<=128&&[rawURL isKindOfClass:NSString.class]&&[rawURL length]>0&&[rawURL length]<=8192&&[method isKindOfClass:NSString.class]&&[@[@"GET",@"HEAD"] containsObject:method]&&[headers isKindOfClass:NSDictionary.class]&&[byteLimit isKindOfClass:NSNumber.class]&&CFGetTypeID((__bridge CFTypeRef)byteLimit)!=CFBooleanGetTypeID();
 double limit=valid?[byteLimit doubleValue]:0;
 valid=valid&&isfinite(limit)&&floor(limit)==limit&&limit>=1&&limit<=33554432;
 NSURLComponents *parts=valid?[NSURLComponents componentsWithString:rawURL]:nil;
 // HEAD only on a book's source; a part or a page is read whole with GET.
 NSString *kind=parts?PorticoReadingMediaKind(parts):nil;
 valid=valid&&parts.URL&&parts.host.length&&[@[@"https",@"http"] containsObject:parts.scheme]&&!parts.user&&!parts.password&&!parts.fragment&&kind
   &&([kind isEqualToString:@"source"]||[method isEqualToString:@"GET"]);
 if(valid)for(id name in headers)if(![name isKindOfClass:NSString.class]||![headers[name] isKindOfClass:NSString.class]
   // A byte range is asked only of the source, and only with GET.
   ||([name caseInsensitiveCompare:@"Range"]==NSOrderedSame&&!([kind isEqualToString:@"source"]&&[method isEqualToString:@"GET"]))){valid=NO;break;}
 if(!valid){reject(@"queue_transport",@"network_bytes_request_invalid",nil);return nil;}
 PorticoQueueRequest *request=[PorticoQueueRequest new];request.identifier=identifier;request.resolve=resolve;request.reject=reject;request.data=[NSMutableData data];request.owner=owner;request.binaryResponse=YES;request.responseLimit=(NSUInteger)limit;
 NSMutableURLRequest *wire=[NSMutableURLRequest requestWithURL:parts.URL cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:15];wire.HTTPMethod=method;
 for(NSString *name in headers)[wire setValue:headers[name] forHTTPHeaderField:name];
 request.wire=wire;return request;
}

/** Only a book's source GET may become a pull stream. */
static PorticoQueueRequest *PorticoReadingStreamRequest(id identifier,id rawURL,id headers,id owner,PorticoTransportResolve resolve,PorticoTransportReject reject) {
 NSURLComponents *parts=[rawURL isKindOfClass:NSString.class]?[NSURLComponents componentsWithString:rawURL]:nil;
 BOOL valid=parts&&!parts.query&&[PorticoReadingMediaKind(parts) isEqualToString:@"source"]&&[headers isKindOfClass:NSDictionary.class];
 if(valid)for(id name in headers)if(![name isKindOfClass:NSString.class]||[name caseInsensitiveCompare:@"Range"]==NSOrderedSame){valid=NO;break;}
 if(!valid){reject(@"queue_transport",@"network_stream_request_invalid",nil);return nil;}
 PorticoQueueRequest *request=PorticoReadingBytesRequest(identifier,rawURL,@"GET",headers,@(PorticoStreamChunkLimit),owner,resolve,reject);
 request.streamingResponse=YES;return request;
}

static void PorticoReadingStreamRead(id identifier,id owner,PorticoTransportResolve resolve,PorticoTransportReject reject) {
 PorticoQueueRequest *request;
 @synchronized(PorticoQueueRequest.class){request=[identifier isKindOfClass:NSString.class]?PorticoQueueRequests[identifier]:nil;}
 if(!request){reject(@"cancelled",@"network_stream_retired",nil);return;}
 [request readStreamOwnedBy:owner resolve:resolve reject:reject];
}
