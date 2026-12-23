#import "PorticoPlaybackController.h"
#import "PorticoPlaybackFailures.h"
#import "PorticoServerTrust.h"
#import "PorticoAudioSelection.h"
#import "PorticoAudioRender.h"
#import "PorticoAudioSurfaceCoordinator.h"
#import "PorticoSubtitleSelection.h"
#import "PorticoSubtitleOverlay.h"
#import "PorticoPlaybackObservation.h"
#import "PorticoPresentationReadiness.h"
#import <TargetConditionals.h>
#import <UIKit/UIKit.h>
#import <AVKit/AVKit.h>
#import <sys/utsname.h>
#import <errno.h>
/** Device-fit settings for every video item (weak devices; not quality: the viewer's quality
 * choice stays with the server plan).
 * - iPhone/iPad: never pick an adaptive variant larger than the screen (a 4K rung on a 1080p
 *   phone costs bandwidth, decode power and battery for nothing).
 * - Apple TV HD and other 2 GB devices: cap the forward buffer at 30 s so a high-bitrate stream
 *   can't take memory the UI needs; newer devices keep AVPlayer's automatic buffering. */
/** A downloaded title plays in this controller like a streamed one. A file source is
 * accepted only inside the app's own Downloads folder (PorticoDownloads' root), resolved and
 * checked after symlinks, and never from anywhere else on the device. */
static BOOL PorticoAllowedLocalSource(NSURL *url) {
 if(!url.isFileURL||url.query.length||url.fragment.length)return NO;
 NSURL *base=[NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
 if(!base)return NO;
 NSString *root=[[[base URLByAppendingPathComponent:@"Downloads" isDirectory:YES] URLByResolvingSymlinksInPath].path stringByStandardizingPath];
 NSString *path=[[url URLByResolvingSymlinksInPath].path stringByStandardizingPath];
 BOOL directory=NO;
 return root.length&&[path hasPrefix:[root stringByAppendingString:@"/"]]&&[NSFileManager.defaultManager fileExistsAtPath:path isDirectory:&directory]&&!directory;
}
static BOOL PorticoPlaybackNumber(id value) {
 return [value isKindOfClass:NSNumber.class]&&CFGetTypeID((__bridge CFTypeRef)value)!=CFBooleanGetTypeID()&&isfinite([value doubleValue]);
}
static BOOL PorticoPlaybackInteger(id value,double minimum) {
 return PorticoPlaybackNumber(value)&&[value doubleValue]>=minimum&&[value doubleValue]<=9007199254740991.0&&floor([value doubleValue])==[value doubleValue];
}
static BOOL PorticoAllowedSource(NSURL *url) {
 if([@[@"http",@"https"] containsObject:url.scheme.lowercaseString])return url.host.length>0&&!url.user&&!url.password;
 return PorticoAllowedLocalSource(url);
}

static BOOL PorticoValidLocalParts(id value, NSString *source) {
 if(!value||value==NSNull.null)return YES;
 if(![value isKindOfClass:NSArray.class]||[value count]<2)return NO;
 double offset=0;
 for(id row in value){
  if(![row isKindOfClass:NSDictionary.class]||![row[@"url"]isKindOfClass:NSString.class]||!PorticoAllowedLocalSource([NSURL URLWithString:row[@"url"]]))return NO;
  for(NSString *key in @[@"offsetSeconds",@"durationSeconds",@"startSeconds"]){if(!PorticoPlaybackNumber(row[key])||[row[key]doubleValue]<0)return NO;}
  if(fabs([row[@"offsetSeconds"]doubleValue]-offset)>0.002||[row[@"durationSeconds"]doubleValue]<=0)return NO;
  if(row[@"sourceOffsetSeconds"]&&(!PorticoPlaybackNumber(row[@"sourceOffsetSeconds"])||[row[@"sourceOffsetSeconds"]doubleValue]<0))return NO;
  if(row[@"endSeconds"]&&(!PorticoPlaybackNumber(row[@"endSeconds"])||[row[@"endSeconds"]doubleValue]<=[row[@"startSeconds"]doubleValue]))return NO;
  offset=[row[@"offsetSeconds"]doubleValue]+[row[@"durationSeconds"]doubleValue];
 }
 return [value[0][@"url"]isEqual:source];
}

static void PorticoConfigureItem(AVPlayerItem *item) {
 static double memoryGB; static CGSize screenPixels; static dispatch_once_t once;
 dispatch_once(&once, ^{
  memoryGB = NSProcessInfo.processInfo.physicalMemory / 1073741824.0;
#if !TARGET_OS_TV
  CGSize native = UIScreen.mainScreen.nativeBounds.size; screenPixels = CGSizeMake(MAX(native.width, native.height), MIN(native.width, native.height));
#endif
 });
 if (memoryGB > 0 && memoryGB <= 2.5) item.preferredForwardBufferDuration = 30;
#if !TARGET_OS_TV
 if (screenPixels.width > 0) item.preferredMaximumResolution = screenPixels;
#endif
}
@interface PorticoPlaybackController ()
@property(nonatomic,copy) NSDictionary *command;
@end
@implementation PorticoPlaybackController {
 NSString *_listeningOwner; NSDictionary *_listeningAttachment; NSDictionary *_listeningState;
 NSInteger _listeningRouteRevision; BOOL _listeningRouteReady; NSDictionary *_listeningRender; NSString *_listeningOrigin; NSDictionary *_listeningSeek; BOOL _listeningAllowed; BOOL _applyingListening;
 PorticoAudioRender *_audioRender;
 PorticoSubtitleOverlay *_subtitleOverlay;
 AVPlayer *_player; id _timeObserver; id _subtitleTimeObserver; PorticoAudioSelection *_audioSelection; PorticoLocalAudioSelection *_localAudioSelection; PorticoSubtitleSelection *_subtitleSelection; NSString *_subtitleText;NSDictionary *_subtitleCue;
 NSDictionary *_binding; NSString *_lease; NSString *_owner; NSInteger _commandRevision; NSInteger _factSequence;
 BOOL _hasPlayed;double _previousProgress;BOOL _firstFrameEmitted;BOOL _displayReady;
 BOOL _routeSuspended; BOOL _routeResume; BOOL _routeSeeking; BOOL _routeFailed; NSInteger _routeEpoch; double _routePosition;
 NSInteger _acceptedSeekRevision; double _acceptedSeekTarget; NSDictionary *_seekAnswer; NSInteger _seekAnsweredAt; BOOL _seekRetired; BOOL _invalidated;
 NSString *_itemInstanceId; NSString *_source; NSString *_instanceId; NSInteger _intentId; NSInteger _seekRevision; BOOL _paused; BOOL _observing; BOOL _seeking; NSNumber *_timelineOriginMS;
 NSTimeInterval _lastSeekIssuedAt;
 NSInteger _handledAudioTrackRevision;
 /** `ready` for this item waits for its opening seek, so it never describes 0:00. */
 BOOL _readyAfterSeek;
 NSArray<NSDictionary *> *_localParts; NSUInteger _localPart; BOOL _localOpening;
 // The item whose status is observed, held so the observer always comes off the item it went on.
 AVPlayerItem *_observedItem;
 AVPlayerItemVideoOutput *_videoOutput; CVPixelBufferRef _capturedVideoFrame; CMTime _capturedVideoTime;
 // Portico's caption style from the subtitle command in force.
 NSDictionary *_subtitleStyle;
 // Television: the display is being asked to match the title before it is announced ready, so
 // the opening seconds are not played into a screen that is still changing mode.
 BOOL _displayWaiting; NSInteger _displayEpoch; __weak AVPlayerItem *_displayMatchedItem; id _displayStartObserver; id _displayEndObserver;
 // Only the exact criteria installed by this controller may be withdrawn.
#if TARGET_OS_TV
 AVDisplayCriteria *_ownedDisplayCriteria; __weak AVDisplayManager *_ownedDisplayManager;
#endif
 PorticoPiPState _pipState; NSInteger _pipStopTimeoutEpoch;
 BOOL _interruptedBySystem; BOOL _suppressTimeControlKVO;
 NSInteger _decoderRetryCount;
 // The item a retry is already scheduled for. One fault reaches us twice, as a failed status and as
 // a failure to play to the end; the second must not count as the retry having failed.
 __weak AVPlayerItem *_decoderRetryItem;
#if DEBUG
 BOOL _testSeekInjected; BOOL _testForceClamp;
#endif
}
/** KVO context for the AirPlay route (`externalPlaybackActive`). */
static void *PorticoExternalPlaybackContext=&PorticoExternalPlaybackContext;
/** KVO context for external system pause/resume (`timeControlStatus`). */
static void *PorticoTimeControlStatusContext=&PorticoTimeControlStatusContext;
- (void)pausePlayerInternally {
 BOOL prev=_suppressTimeControlKVO;_suppressTimeControlKVO=YES;
 [_player pause];
 _suppressTimeControlKVO=prev;
}
- (void)setPlayerRateInternally:(float)rate {
 BOOL prev=_suppressTimeControlKVO;_suppressTimeControlKVO=YES;
 _player.rate=rate;
 _suppressTimeControlKVO=prev;
}
- (void)attachPlayerObservers {
 // Prevent AVPlayer from auto-selecting embedded subtitle tracks and flashing unstyled captions.
 _player.appliesMediaSelectionCriteriaAutomatically=NO;
 [_player addObserver:self forKeyPath:@"externalPlaybackActive" options:0 context:PorticoExternalPlaybackContext];
 [_player addObserver:self forKeyPath:@"timeControlStatus" options:(NSKeyValueObservingOptionOld|NSKeyValueObservingOptionNew) context:PorticoTimeControlStatusContext];
 __weak PorticoPlaybackController *weakSelf=self;
 _timeObserver=[_player addPeriodicTimeObserverForInterval:CMTimeMake(1,2) queue:dispatch_get_main_queue() usingBlock:^(CMTime time){[weakSelf applyRouteResume];[weakSelf applyPendingSeek];[weakSelf emit:@"progress" error:nil];}];
 [self updateSubtitleTimeObserver];
}
- (void)tickPlainTextSubtitlesOnce {
 if(!_subtitleSelection.overlayActive||!_player.currentItem)return;
 CMTime time=_localParts.count?CMTimeMakeWithSeconds([self currentSubtitlePosition],1000000):_player.currentTime;
 [_subtitleSelection tick:time];
}
- (void)updateSubtitleTimeObserver {
 // Only register the 20 Hz plain-text subtitle observer while a timed-text overlay is active
 // on a non-audio-only video item outside PiP handoff.
 BOOL needed=!_invalidated&&_player!=nil&&_player.currentItem!=nil&&_listeningOwner==nil&&!_audioRender.active&&_subtitleSelection.overlayActive&&_pipState==PorticoPiPStateIdle;
 if(needed&&!_subtitleTimeObserver){
  __weak PorticoPlaybackController *weakSelf=self;
  _subtitleTimeObserver=[_player addPeriodicTimeObserverForInterval:CMTimeMake(1,20) queue:dispatch_get_main_queue() usingBlock:^(CMTime time){PorticoPlaybackController *view=weakSelf;if(view)[view->_subtitleSelection tick:view->_localParts.count?CMTimeMakeWithSeconds([view currentSubtitlePosition],1000000):time];}];
 }else if(!needed&&_subtitleTimeObserver){
  [_player removeTimeObserver:_subtitleTimeObserver];
  _subtitleTimeObserver=nil;
 }
}
- (void)detachPlayerObservers {
 if(_timeObserver){[_player removeTimeObserver:_timeObserver];_timeObserver=nil;}
 if(_subtitleTimeObserver){[_player removeTimeObserver:_subtitleTimeObserver];_subtitleTimeObserver=nil;}
 [_player removeObserver:self forKeyPath:@"externalPlaybackActive" context:PorticoExternalPlaybackContext];
 [_player removeObserver:self forKeyPath:@"timeControlStatus" context:PorticoTimeControlStatusContext];
}
- (PorticoPiPState)pipState { return _pipState; }
- (BOOL)pictureInPictureActive { return _pipState!=PorticoPiPStateIdle; }
- (void)transitionPiPState:(PorticoPiPState)state {
 if(_pipState==state)return;
 _pipState=state;
 NSInteger epoch=++_pipStopTimeoutEpoch;
 BOOL pipHandoff=(state==PorticoPiPStateStarting||state==PorticoPiPStateActive);
 [_subtitleSelection setPictureInPictureActive:pipHandoff style:_subtitleStyle];
 [self updateSubtitleTimeObserver];
 [[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackSubtitleChanged" object:self];
 if(state==PorticoPiPStateStopping){
  __weak PorticoPlaybackController *weakSelf=self;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(2.0*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
   PorticoPlaybackController *view=weakSelf;
   if(!view||view->_invalidated||view->_pipStopTimeoutEpoch!=epoch||view->_pipState!=PorticoPiPStateStopping)return;
   [view transitionPiPState:PorticoPiPStateIdle];
  });
 } else if(state==PorticoPiPStateIdle){
  // Reconcile any pause that landed while systemPaused was suppressed during PiP Starting/Stopping.
  AVPlayerItem *item=_player.currentItem;
  if(!_invalidated&&!_listeningOwner&&!_audioRender.active&&_lease.length&&_source.length&&!_paused&&!_seeking&&!_localOpening&&!_routeSuspended&&!_routeResume&&!_routeSeeking&&!_routeFailed&&!_displayWaiting&&item&&item.status==AVPlayerItemStatusReadyToPlay&&_player.timeControlStatus==AVPlayerTimeControlStatusPaused){
   double duration=CMTimeGetSeconds(item.duration),position=CMTimeGetSeconds(_player.currentTime);
   if(!(isfinite(duration)&&duration>0&&isfinite(position)&&position>=duration-1)){
    [self emit:@"systemPaused" error:nil];
   }
  }
 }
}
- (instancetype)init {
 if((self=[super init])){_listeningRouteReady=YES;_previousProgress=NAN;_paused=YES;_seekRevision=-1;_acceptedSeekRevision=-1;_instanceId=NSUUID.UUID.UUIDString;_player=[AVPlayer new];
 __weak PorticoPlaybackController *weakSelf=self;
 _audioRender=[PorticoAudioRender new];_audioRender.onFact=^(NSDictionary *renderFact){
  PorticoPlaybackController *owner=weakSelf;if(!owner||!owner->_audioRender.active||!owner->_source.length)return;
  NSMutableDictionary *fact=[renderFact mutableCopy];fact[@"intentId"]=@(owner->_intentId);fact[@"instanceId"]=owner->_instanceId;[owner publish:fact];
 };
 _audioSelection=[PorticoAudioSelection new];_audioSelection.onFact=^(NSDictionary *audioFact){
  PorticoPlaybackController *view=weakSelf;if(!view||!view.onFact||!view->_source.length)return;
  if([audioFact[@"audioBinding"][@"intentId"]integerValue]!=view->_intentId)return;
  NSMutableDictionary *fact=[audioFact mutableCopy];fact[@"intentId"]=@(view->_intentId);fact[@"instanceId"]=view->_instanceId;
  double position=[view sourcePosition];fact[@"position"]=@(isfinite(position)?position:0);fact[@"paused"]=@((BOOL)(view->_player.timeControlStatus==AVPlayerTimeControlStatusPaused&&!view->_seeking&&!view->_routeResume));[fact addEntriesFromDictionary:[view rateFacts]];[view publish:fact];
 };
 _localAudioSelection=[PorticoLocalAudioSelection new];_localAudioSelection.onFact=^(NSDictionary *localFact){
  PorticoPlaybackController *view=weakSelf;if(!view||!view->_source.length||![NSURL URLWithString:view->_source].isFileURL)return;
  NSMutableDictionary *fact=[localFact mutableCopy];fact[@"instanceId"]=view->_instanceId;fact[@"intentId"]=@(view->_intentId);
  double position=[view sourcePosition];fact[@"position"]=@(isfinite(position)?position:0);[view publish:fact];
 };
 _subtitleOverlay=[PorticoSubtitleOverlay new];_subtitleOverlay.onStatus=^(NSString *error){
  PorticoPlaybackController *view=weakSelf;if(!view)return;[view emit:@"subtitleStatus" error:error];
  if(error.length&&!view->_subtitleOverlay.active){
   NSDictionary *subtitles=[view scopedAudio:view->_command[@"subtitles"] binding:view->_binding];
   if([subtitles[@"documentUrl"]isKindOfClass:NSString.class])[view->_subtitleSelection apply:subtitles item:view->_player.currentItem source:view->_source];
  }
  [view updateSubtitleTimeObserver];
  [[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackSubtitleChanged" object:view];
 };
 _subtitleOverlay.allowsLocalFile=^BOOL(NSURL *url){return PorticoAllowedLocalSource(url);};
 _subtitleSelection=[PorticoSubtitleSelection new];_subtitleText=@"";
 _subtitleSelection.allowsLocalFile=^BOOL(NSURL *url){return PorticoAllowedLocalSource(url);};
 _subtitleSelection.onText=^(NSDictionary *cue){PorticoPlaybackController *view=weakSelf;if(!view)return;view->_subtitleCue=[cue copy];view->_subtitleText=[cue[@"text"] copy];[[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackSubtitleChanged" object:view];};
 _subtitleSelection.onStatus=^(NSString *error){[weakSelf emit:@"subtitleStatus" error:error];};
 [self attachPlayerObservers];
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(ended:) name:AVPlayerItemDidPlayToEndTimeNotification object:nil];
 // An item can stop without its status ever leaving ReadyToPlay: a stall when the buffer runs
 // dry, and a failure part-way through. Neither was observed, so a mid-film failure showed
 // nothing at all, not even a spinner.
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(stalled:) name:AVPlayerItemPlaybackStalledNotification object:nil];
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(failedToEnd:) name:AVPlayerItemFailedToPlayToEndTimeNotification object:nil];
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(audioSessionInterrupted:) name:AVAudioSessionInterruptionNotification object:nil];
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(audioRouteChanged:) name:AVAudioSessionRouteChangeNotification object:nil];
 [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(mediaServicesWereReset:) name:AVAudioSessionMediaServicesWereResetNotification object:nil];
 }return self;
}
- (BOOL)currentItemHasVideo {
 AVPlayerItem *item=_player.currentItem;
 if(!item)return NO;
 if(item.presentationSize.width>0&&item.presentationSize.height>0)return YES;
 for(AVPlayerItemTrack *track in item.tracks){
  if([track.assetTrack.mediaType isEqualToString:AVMediaTypeVideo]&&track.enabled)return YES;
 }
 return NO;
}
- (void)emitFirstFrameIfReady {
 if(_firstFrameEmitted||!_source.length||!_player.currentItem)return;
 if(_displayReady||(_player.currentItem.status==AVPlayerItemStatusReadyToPlay&&_hasPlayed&&[self currentItemHasVideo])){
  _hasPlayed=YES;_decoderRetryCount=0;_firstFrameEmitted=YES;[self emit:@"firstFrame" error:nil];
 }
}
- (void)displayReadyForLease:(NSString *)lease { if(![_lease isEqual:lease])return; _displayReady=YES; if(_source.length&&_player.currentItem){_hasPlayed=YES;[self emitFirstFrameIfReady];} }
- (void)displayNotReadyForLease:(NSString *)lease {
 if([_lease isEqual:lease])_displayReady=NO;
}
- (NSDictionary *)testStaleCommands {
#if DEBUG
 if(![NSProcessInfo.processInfo.environment[@"PORTICO_TEST_PLAYER_OWNERSHIP"] isEqualToString:@"1"]||!_command||_acceptedSeekRevision<1)return @{@"available":@NO};
 NSDictionary *before=_command;NSInteger revision=_commandRevision;NSString *item=_itemInstanceId;BOOL paused=_paused;double rate=[self desiredRate];
 NSMutableDictionary *trial=[before mutableCopy];trial[@"commandRevision"]=@(revision-1);trial[@"pendingSeek"]=NSNull.null;
 BOOL staleCommand=[self acceptCommand:trial]!=nil;
 trial=[before mutableCopy];trial[@"commandRevision"]=@(revision+1);trial[@"pendingSeek"]=@{@"revision":@(_acceptedSeekRevision),@"positionSeconds":@(_acceptedSeekTarget+1)};
 BOOL conflict=[self acceptCommand:trial]!=nil;
 trial=[before mutableCopy];trial[@"commandRevision"]=@(revision+1);trial[@"pendingSeek"]=@{@"revision":@(_acceptedSeekRevision-1),@"positionSeconds":@(_acceptedSeekTarget)};
 BOOL staleSeek=[self acceptCommand:trial]!=nil;
 trial=[before mutableCopy];trial[@"commandRevision"]=@(revision+1);trial[@"paused"]=@1;
 BOOL invalidPaused=[self acceptCommand:trial]!=nil;
 BOOL duplicate=[self acceptCommand:before]==nil;
 // DEBUG only: an empty controller proves permanent teardown without loading media.
 PorticoPlaybackController *closed=[PorticoPlaybackController new];NSDictionary *emptyLease=[closed acquire:@"terminal-test"];[closed invalidate];
 BOOL terminalAcquire=emptyLease&&[closed acquire:@"late-owner"]==nil;
 BOOL terminalCommand=[closed acceptCommand:before]!=nil;
 NSMutableDictionary *wrongAudioBinding=[_binding mutableCopy];wrongAudioBinding[@"sessionId"]=@"not-current-session";
 BOOL audioMismatch=[self scopedAudio:@{@"binding":wrongAudioBinding} binding:_binding]==nil;

 return @{@"available":@YES,@"terminalAcquireRejected":@(terminalAcquire),@"terminalCommandRejected":@(terminalCommand),@"audioMismatchDiscarded":@(audioMismatch),@"staleCommandRejected":@(staleCommand),@"conflictingSeekRejected":@(conflict),@"staleSeekRejected":@(staleSeek),@"invalidPausedRejected":@(invalidPaused),@"duplicateAccepted":@(duplicate),@"unchanged":@(_commandRevision==revision&&[_command isEqual:before]&&[_itemInstanceId isEqual:item]&&_paused==paused&&[self desiredRate]==rate),@"instanceId":_instanceId,@"itemInstanceId":item?:@"",@"commandRevision":@(revision),@"monotonicSeconds":@(NSProcessInfo.processInfo.systemUptime)};
#else
 return @{@"available":@NO};
#endif
}
- (void)testClampNext {
#if DEBUG
 if([NSProcessInfo.processInfo.environment[@"PORTICO_TEST_PLAYER_OWNERSHIP"] isEqualToString:@"1"])_testForceClamp=YES;
#endif
}
static __weak PorticoPlaybackController *PorticoSharedPlaybackController;
+ (PorticoPlaybackController *)shared { return PorticoSharedPlaybackController; }
+ (void)setShared:(PorticoPlaybackController *)controller { PorticoSharedPlaybackController = controller; }
- (BOOL)listeningActive { return _listeningOwner != nil; }
- (double)currentSourcePosition { return [self sourcePosition]; }
- (double)currentSubtitlePosition {
 if(!_localParts.count)return [self sourcePosition];
 NSDictionary *part=_localParts[_localPart];
 return [(part[@"sourceOffsetSeconds"]?:part[@"offsetSeconds"])doubleValue]+MAX(0,CMTimeGetSeconds(_player.currentTime)-[part[@"startSeconds"]doubleValue]);
}
- (BOOL)subtitleOverlayActive { return _subtitleOverlay.active||_subtitleSelection.overlayActive; }
- (NSDictionary *)externalPresentationBinding {
 if(!_lease.length||![_binding[@"lease"] isEqual:_lease]||_invalidated||_audioRender.active||_displayWaiting||_routeSuspended||_routeResume||_routeSeeking||_routeFailed||_seeking||[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class]||!_player.currentItem||_player.currentItem.status!=AVPlayerItemStatusReadyToPlay||_observedItem!=_player.currentItem)return nil;
 return [_binding copy];
}
- (NSDictionary *)playbackBinding {return !_invalidated&&_lease.length&&[_binding[@"lease"] isEqual:_lease]?[_binding copy]:nil;}
- (BOOL)playbackIntended {return !_invalidated&&!_listeningOwner&&!_audioRender.active&&_lease.length>0&&_source.length>0&&!_paused;}
- (void)clearCapturedVideoFrame {
 if(_capturedVideoFrame){CVPixelBufferRelease(_capturedVideoFrame);_capturedVideoFrame=NULL;}
 _capturedVideoTime=kCMTimeInvalid;
}
- (AVPlayerItemVideoOutput *)ensureVideoOutputForItem:(AVPlayerItem *)item {
 if(!item||item!=_observedItem)return nil;
 if(!_videoOutput){
  _videoOutput=[[AVPlayerItemVideoOutput alloc]initWithPixelBufferAttributes:@{(id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_32BGRA)}];
  _videoOutput.suppressesPlayerRendering=NO;
  [item addOutput:_videoOutput];
 }
 return _videoOutput;
}
- (CVPixelBufferRef)copyVideoFrameForBinding:(NSDictionary *)binding displayTime:(CMTime *)displayTime transform:(CGAffineTransform *)transform {
 if(!NSThread.isMainThread||![binding isEqual:self.externalPresentationBinding])return NULL;
 AVPlayerItem *item=_observedItem;
 AVPlayerItemVideoOutput *output=[self ensureVideoOutputForItem:item];
 if(!output)return NULL;
 CMTime now=item.currentTime,actual=kCMTimeInvalid;
 if(!CMTIME_IS_NUMERIC(now))return NULL;
 CVPixelBufferRef frame=[output copyPixelBufferForItemTime:now itemTimeForDisplay:&actual];
 if(frame){size_t width=CVPixelBufferGetWidth(frame),height=CVPixelBufferGetHeight(frame);if(!width||!height||width>8192||height>8192||width*height>16777216){CVPixelBufferRelease(frame);[self clearCapturedVideoFrame];return NULL;}}
 if(frame){[self clearCapturedVideoFrame];_capturedVideoFrame=frame;_capturedVideoTime=actual;}
 // A paused frame may have already been consumed by a previous request. Reuse only the
 // actual decoded buffer from this same item/binding and within one frame's coarse budget.
 if(!_capturedVideoFrame||!CMTIME_IS_NUMERIC(_capturedVideoTime)||fabs(CMTimeGetSeconds(CMTimeSubtract(now,_capturedVideoTime)))>.25||item!=_player.currentItem||![binding isEqual:self.externalPresentationBinding])return NULL;
 if(displayTime)*displayTime=_capturedVideoTime;
 if(transform){*transform=CGAffineTransformIdentity;for(AVPlayerItemTrack *track in item.tracks)if([track.assetTrack.mediaType isEqual:AVMediaTypeVideo]){*transform=track.assetTrack.preferredTransform;break;}}
 return CVPixelBufferRetain(_capturedVideoFrame);
}
- (PorticoSubtitleOverlay *)subtitleOverlay { return _subtitleOverlay; }
- (AVPlayer *)player { return _player; }
- (NSString *)lease { return _lease; }
- (NSDictionary *)subtitleCue {return _subtitleCue?:@{};}
- (NSDictionary *)subtitleStyle {return _subtitleStyle?:@{};}
- (NSString *)subtitleText { return _subtitleText?:@""; }
- (void)invalidate {_invalidated=YES;self.onFact=nil;[self releaseLease:_lease];}
- (NSDictionary *)acquire:(NSString *)owner {
 if(_invalidated)return nil;
 if(![owner isKindOfClass:NSString.class]||owner.length<1||owner.length>128)return nil;
 if(_lease && ![_owner isEqual:owner]) return nil;
 if(!_lease){_owner=[owner copy];_lease=NSUUID.UUID.UUIDString;_commandRevision=0;_factSequence=0;[PorticoAudioSurfaceCoordinator.shared videoWillStart];}
 return @{ @"lease":_lease, @"instanceId":_instanceId, @"engine":@"native" };
}
- (void)releaseLease:(NSString *)lease {
 if(![_lease isEqual:lease])return;
 [_audioRender invalidate];
 [_subtitleSelection setPictureInPictureActive:NO style:nil];
 [_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[_player.currentItem cancelPendingSeeks];[self pausePlayerInternally];[_player replaceCurrentItemWithPlayerItem:nil];[self updateSubtitleTimeObserver];_firstFrameEmitted=NO;_displayReady=NO;
 _source=nil;_binding=nil;_command=nil;_seekAnswer=nil;_timelineOriginMS=nil;_lease=nil;_owner=nil;_seeking=NO;_routeSuspended=NO;_routeResume=NO;_routeSeeking=NO;_routeFailed=NO;_firstFrameEmitted=NO;_displayReady=NO;_routeEpoch++;
 _subtitleStyle=nil;_displayWaiting=NO;_displayEpoch++;_pipState=PorticoPiPStateIdle;_pipStopTimeoutEpoch++;_interruptedBySystem=NO;_decoderRetryCount=0;
#if TARGET_OS_TV
 [self endDisplayObservation];[self clearOwnedDisplayCriteria];
#endif
 [[NSNotificationCenter defaultCenter] postNotificationName:@"PorticoPlaybackAttachmentChanged" object:self];
 // The audio session a video activated is given back, so music another app was playing may
 // resume. Not while this app plays on: its own music, the next title, or the other engine.
 [PorticoAudioSurfaceCoordinator.shared videoEndedForOwner:self];
}
/** Audio session interruptions (calls, Siri, alarms) and media-services resets. */
- (void)audioSessionInterrupted:(NSNotification *)note {
 if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self audioSessionInterrupted:note];});return;}
 if(_invalidated||_listeningOwner||_audioRender.active||!_lease||!_source.length)return;
 NSUInteger type=[note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
 if(type==AVAudioSessionInterruptionTypeBegan){
  if([PorticoAudioSurfaceCoordinator interruptionWasSuspended:note])return;
  if(!_paused){
   _interruptedBySystem=YES;
   [self pausePlayerInternally];
   [self emit:@"systemPaused" error:nil];
  }
 }else if(type==AVAudioSessionInterruptionTypeEnded&&_interruptedBySystem){
  _interruptedBySystem=NO;
  AVAudioSessionInterruptionOptions options=[note.userInfo[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue];
  if((options&AVAudioSessionInterruptionOptionShouldResume)!=0){
   [self configureVideoAudioSession];
   [self emit:@"systemResumed" error:nil];
   [[NSNotificationCenter defaultCenter] postNotificationName:@"PorticoPlaybackExternalResume" object:self];
  }
 }
}
- (void)audioRouteChanged:(NSNotification *)note {
 if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self audioRouteChanged:note];});return;}
 if(_invalidated||_listeningOwner||_audioRender.active||!_lease||!_source.length)return;
 NSUInteger reason=[note.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue];
 if(reason==AVAudioSessionRouteChangeReasonOldDeviceUnavailable&&!_paused){
  [self pausePlayerInternally];
  [self emit:@"systemPaused" error:nil];
 }
}
- (void)mediaServicesWereReset:(NSNotification *)note {
 if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self mediaServicesWereReset:note];});return;}
 if(_invalidated||_listeningOwner||_audioRender.active)return;
 double position=(_routeResume||_routeFailed)?_routePosition:[self sourcePosition];
 BOOL reopen=_player.currentItem!=nil&&_lease.length&&_source.length;
 [self pausePlayerInternally];
 [_player.currentItem cancelPendingSeeks];
 [self removeObservation];
 [self detachPlayerObservers];
 _player=[AVPlayer new];
 [self attachPlayerObservers];
 _pipState=PorticoPiPStateIdle;_pipStopTimeoutEpoch++;_interruptedBySystem=NO;
 [[NSNotificationCenter defaultCenter] postNotificationName:@"PorticoPlaybackAttachmentChanged" object:self];
 _routeEpoch++;reopen=reopen&&[self reopenAt:position];
#if TARGET_OS_TV
 if(!reopen)[self clearOwnedDisplayCriteria];
#else
 (void)reopen;
#endif
}
/** What the player holds now: the downloaded part being played, or the source itself. */
- (NSURL *)activeURL {
 NSString *part=_localPart<_localParts.count?_localParts[_localPart][@"url"]:nil;
 return [NSURL URLWithString:part?:_source?:@""];
}
/** Opens the same media again after the player or its decoder was lost, and carries on where it was.
 * A seek that had not landed is asked for again on the new item: its answer went with the old one. */
- (BOOL)reopenAt:(double)position {
 NSURL *url=[self activeURL];if(!url||!PorticoAllowedSource(url))return NO;
 NSDictionary *pending=[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class]?_command[@"pendingSeek"]:nil;
 BOOL unsettled=pending&&((_seeking&&!_localOpening)||[pending[@"revision"] integerValue]>_seekRevision);
 if(unsettled)_seekRevision=-1;
 _routePosition=isfinite(position)&&position>=0?position:0;
 _routeResume=!unsettled&&_routePosition>0.5;_routeSeeking=NO;_routeFailed=NO;
 [self openItem:url];return YES;
}
- (NSString *)acceptCommand:(NSDictionary *)command {
 if(_invalidated)return @"Playback controller is closed.";
 if(![command isKindOfClass:NSDictionary.class]||![command[@"binding"]isKindOfClass:NSDictionary.class])return @"Invalid playback binding.";
 if(command[@"matchDynamicRange"] && ![command[@"matchDynamicRange"] isEqual:@"auto"] && ![command[@"matchDynamicRange"] isEqual:@"off"])return @"Invalid dynamic range matching choice.";
 if(_listeningOwner && !_applyingListening) {
  // Delayed JS commands may attach the current visual surface, but cannot undo
  // native Pause, timers, an interruption or authority expiry.
  if(![_listeningState[@"media"] isKindOfClass:NSDictionary.class])return nil;
  if(![command[@"listeningOwner"] isEqual:_listeningOwner] || ![command[@"binding"][@"sessionId"] isEqual:_listeningState[@"playbackId"]] || ![command[@"binding"][@"generation"] isEqual:_listeningState[@"media"][@"generation"]])return nil;
  if(![_lease isEqual:command[@"binding"][@"lease"]])return @"Playback lease is no longer active.";
  [self applyListeningCommand:command];return nil;
 }
 id localTrack=command[@"localAudioTrack"];
 if(localTrack&&localTrack!=NSNull.null&&(![localTrack isKindOfClass:NSDictionary.class]||!PorticoPlaybackInteger(localTrack[@"revision"],1)||!PorticoPlaybackInteger(localTrack[@"catalogRevision"],1)||![localTrack[@"trackId"]isKindOfClass:NSString.class]||![localTrack[@"trackId"]length]||[localTrack[@"trackId"]length]>512||![command[@"source"]isKindOfClass:NSString.class]||![NSURL URLWithString:command[@"source"]].isFileURL))return @"Invalid local audio track command.";
 NSDictionary *binding=command[@"binding"];
 if(![binding isKindOfClass:NSDictionary.class]||![_lease isEqual:binding[@"lease"]])return @"Playback lease is no longer active.";
 if(![command[@"paused"] isKindOfClass:NSNumber.class]||CFGetTypeID((__bridge CFTypeRef)command[@"paused"])!=CFBooleanGetTypeID())return @"Invalid paused flag.";
 if(![command[@"source"] isKindOfClass:NSString.class]||!PorticoPlaybackNumber(command[@"rate"]))return @"Invalid playback command.";
 if(!PorticoValidLocalParts(command[@"localParts"],command[@"source"]))return @"Invalid downloaded files.";
 for(NSString *field in @[@"intentId",@"generation"]){id value=binding[field];if(!PorticoPlaybackInteger(value,1))return @"Invalid playback binding.";}
 id value=command[@"commandRevision"];if(!PorticoPlaybackInteger(value,1))return @"Invalid playback revision.";
 NSInteger revision=[command[@"commandRevision"] integerValue];
 if(revision<_commandRevision)return @"Stale playback command.";
 if(revision==_commandRevision)return [_command isEqual:command]?nil:@"Conflicting playback command.";
 if(![binding[@"sessionId"] isKindOfClass:NSString.class]||![binding[@"itemId"] isKindOfClass:NSString.class])return @"Invalid playback binding.";
 id clock=command[@"timelineOriginMs"];BOOL linear=clock&&clock!=NSNull.null;
 if(linear&&(![clock isKindOfClass:NSNumber.class]||CFGetTypeID((__bridge CFTypeRef)clock)==CFBooleanGetTypeID()||!isfinite([clock doubleValue])||[clock doubleValue]<=0||[clock doubleValue]>9007199254740991.0||floor([clock doubleValue])!=[clock doubleValue]))return @"Invalid channel clock.";
 id connection=command[@"connectionState"],route=command[@"routeRevision"];
 if((connection&&connection!=NSNull.null&&(![@[@"ready",@"verifying"] containsObject:connection]||!PorticoPlaybackInteger(route,0)))||(route&&route!=NSNull.null&&!PorticoPlaybackInteger(route,0)))return @"Invalid route transition.";
 if(PorticoPlaybackInteger(_command[@"routeRevision"],0)&&(!PorticoPlaybackInteger(route,0)||[route doubleValue]<[_command[@"routeRevision"] doubleValue]))return @"Stale route transition.";
 if(_binding){
  NSInteger intent=[binding[@"intentId"] integerValue],old=[_binding[@"intentId"] integerValue];
  BOOL sameBinding=[_binding isEqual:binding],sameSource=[_source isEqual:command[@"source"]];
  NSURL *oldURL=[NSURL URLWithString:_source?:@""],*nextURL=[NSURL URLWithString:command[@"source"]];
  BOOL sameResource=oldURL&&nextURL&&[oldURL.path isEqual:nextURL.path]&&[(oldURL.query?:@"") isEqual:(nextURL.query?:@"")]&&!nextURL.user.length&&!nextURL.password.length&&!nextURL.fragment.length;
  BOOL routeChange=sameBinding&&sameResource&&PorticoPlaybackInteger(route,0)&&[route doubleValue]>(PorticoPlaybackInteger(_command[@"routeRevision"],0)?[_command[@"routeRevision"] doubleValue]:0);
  BOOL same=sameBinding&&(sameSource||routeChange);
  // A channel's next window, or the session planned again in place (a quality, version, audio or
  // subtitle change): a newer generation of the same playback, under the same lease and intent.
  BOOL replanned=intent==old&&[binding[@"lease"] isEqual:_binding[@"lease"]]&&[binding[@"sessionId"] isEqual:_binding[@"sessionId"]]&&[binding[@"itemId"] isEqual:_binding[@"itemId"]]&&[binding[@"generation"] longLongValue]>[_binding[@"generation"] longLongValue];
  if(intent<old||(intent==old&&!same&&!replanned))return @"Stale playback binding.";
  if(same&&((_timelineOriginMS!=nil)!=linear||linear&&![_timelineOriginMS isEqual:clock]))return @"Channel clock changed within a binding.";
 }


 id pending=command[@"pendingSeek"];
 if(pending && pending!=NSNull.null){if(![pending isKindOfClass:NSDictionary.class])return @"Invalid seek command.";for(NSString *field in @[@"revision",@"positionSeconds"]){id number=pending[field];double v=PorticoPlaybackNumber(number)?[number doubleValue]:NAN;if(!isfinite(v)||fabs(v)>9007199254740991.0||v<0&&(!linear||[field isEqual:@"revision"]))return @"Invalid seek command.";}if([pending[@"revision"] doubleValue]<1||floor([pending[@"revision"]doubleValue])!=[pending[@"revision"]doubleValue])return @"Invalid seek revision.";}
 BOOL sameBinding=[_binding isEqual:binding];
 BOOL hasPending=[pending isKindOfClass:NSDictionary.class];
 NSInteger incoming=hasPending?[pending[@"revision"] integerValue]:-1;
 double target=hasPending?[pending[@"positionSeconds"] doubleValue]:0;
 if(sameBinding&&hasPending){
  if(incoming<_acceptedSeekRevision)return @"Stale seek command.";
  if(incoming==_acceptedSeekRevision&&(_seekRetired||target!=_acceptedSeekTarget))return @"Conflicting or retired seek command.";
 }
 NSDictionary *render=[command[@"audioRender"]isKindOfClass:NSDictionary.class]?command[@"audioRender"]:nil;
 if(command[@"audioRender"]&&command[@"audioRender"]!=NSNull.null&&!render)return @"Invalid audio render command.";
 if(render){if(linear||[command[@"rate"]doubleValue]<.25||[command[@"rate"]doubleValue]>4)return @"Unsupported audio render context.";// A v1 plan names its own media (amendment: opaque ids, not the session's); the
  // listening owner has already bound it to the session it plays.
  // Only the v1 owner's bindings say so; a /v2 plan keeps the plan-vs-binding check.
  NSDictionary *renderBinding=binding;if(_applyingListening&&[render[@"opaqueBinding"] isEqual:@YES]&&[render[@"plan"] isKindOfClass:NSDictionary.class])renderBinding=@{@"sessionId":render[@"plan"][@"sessionId"]?:@"",@"generation":render[@"plan"][@"generation"]?:@0};
  NSString *error=[PorticoAudioRender validate:render source:command[@"source"] binding:renderBinding];if(error)return error;}
 // All validation precedes mutation. Equal live seek permits newer pause/rate commands.
 if(!sameBinding){_acceptedSeekRevision=-1;_seekRetired=NO;[self clearCapturedVideoFrame];}
 if(hasPending){_acceptedSeekRevision=incoming;_acceptedSeekTarget=target;_seekRetired=NO;}
 else if(_acceptedSeekRevision>=0)_seekRetired=YES;
 _timelineOriginMS=linear?[clock copy]:nil;
 _commandRevision=revision;_binding=[binding copy];[self setCommand:command];
 [[NSNotificationCenter defaultCenter] postNotificationName:@"PorticoPlaybackAttachmentChanged" object:self];
 return nil;
}
// Box logical expressions as BOOL: Objective-C &&/|| return int, which the
// React bridge otherwise exposes as 0/1 instead of the required booleans.
#if DEBUG
- (void)debugAudioConfigurationChange {[_audioRender debugConfigurationChange];}
#endif
- (NSDictionary *)listeningSnapshot {
 if(_audioRender.active){NSMutableDictionary *snapshot=[[_audioRender snapshot] mutableCopy];snapshot[@"binding"]=_binding?:NSNull.null;snapshot[@"commandRevision"]=@(_commandRevision);snapshot[@"seeking"]=@((BOOL)([snapshot[@"seeking"]boolValue]||[_command[@"pendingSeek"]isKindOfClass:NSDictionary.class]));return snapshot;}
 double position=[self sourcePosition];return @{@"binding":_binding?:NSNull.null,@"commandRevision":@(_commandRevision),@"positionSeconds":@(isfinite(position)?MAX(0,position):0),@"observed":@((BOOL)(isfinite(position)&&_player.currentItem&&_player.currentItem.status==AVPlayerItemStatusReadyToPlay)),@"ready":@((BOOL)(_player.currentItem&&_player.currentItem.status==AVPlayerItemStatusReadyToPlay)),@"seeking":@((BOOL)(_seeking||[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class])),@"effectiveRate":@(_player.rate),@"supportedRates":[self supportedRates],@"rateWaiting":@((BOOL)(_player.timeControlStatus==AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate)),@"rateError":[self rateFacts][@"rateError"],@"rendering":@NO};
}
- (void)listeningOwner:(NSString *)owner state:(NSDictionary *)state origin:(NSString *)origin allowed:(BOOL)allowed seek:(NSDictionary *)seek render:(NSDictionary *)render {
 BOOL changed=![_listeningOwner isEqual:owner];
 if(changed){[_player pause];[_audioRender pauseOutput];
#if TARGET_OS_TV
  [self clearOwnedDisplayCriteria];
#endif
 }
 _listeningOwner=[owner copy];_listeningState=[state copy];_listeningOrigin=[origin copy];_listeningAllowed=allowed;_listeningSeek=[seek copy];_listeningRender=[render copy];
 [self updateSubtitleTimeObserver];
 if(!_listeningAllowed){[_player pause];[_audioRender pauseOutput];}
 [self applyListeningCommand:nil];
}
- (void)clearListeningOwner:(NSString *)owner {
 if(![_listeningOwner isEqual:owner])return;
 [_player pause];_listeningAllowed=NO;_listeningOwner=nil;_listeningAttachment=nil;_listeningState=nil;_listeningOrigin=nil;_listeningSeek=nil;_listeningRender=nil;
 // Retire transport too: a retained pre-pause command must not restart AVPlayer.
 if(_lease)[self releaseLease:_lease];
}
- (void)resetListeningEngine:(NSString *)owner {
 if(![_listeningOwner isEqual:owner])return;
 _listeningAttachment=_binding?@{@"binding":_binding}:nil;
 [_audioRender invalidate];
 [self pausePlayerInternally];[_player.currentItem cancelPendingSeeks];[self removeObservation];[_audioSelection invalidate];[_subtitleSelection invalidate];[_subtitleOverlay invalidate];
 [self detachPlayerObservers];
 _player=[AVPlayer new];[self attachPlayerObservers];_source=nil;_binding=nil;_command=nil;_seekAnswer=nil;_seeking=NO;_seekRevision=-1;_acceptedSeekRevision=-1;_seekRetired=NO;_firstFrameEmitted=NO;_displayReady=NO;
 [[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackAttachmentChanged" object:self];
}
- (void)listeningRoute:(NSString *)owner ready:(BOOL)ready revision:(NSInteger)revision {
 if(_listeningOwner&&(![_listeningOwner isEqual:owner]||revision<_listeningRouteRevision))return;
 _listeningRouteRevision=revision;_listeningRouteReady=ready;
 if(!ready){[_player pause];[_audioRender pauseOutput];}
}
- (void)applyListeningCommand:(NSDictionary *)attachment {
 if(attachment)_listeningAttachment=[attachment copy];
 else attachment=_listeningAttachment;
 if(!_lease||(!_binding&&!attachment[@"binding"])||![_listeningState[@"media"] isKindOfClass:NSDictionary.class])return;
 NSDictionary *media=_listeningState[@"media"],*desired=_listeningState[@"desired"];
 NSMutableDictionary *binding=[(_binding?:attachment[@"binding"]) mutableCopy];
 BOOL changed=![binding[@"sessionId"] isEqual:media[@"id"]]||![binding[@"generation"] isEqual:media[@"generation"]];
 if(changed){binding[@"intentId"]=@([binding[@"intentId"] integerValue]+1);binding[@"sessionId"]=media[@"id"];binding[@"generation"]=media[@"generation"];binding[@"itemId"]=desired[@"context"][@"itemId"];}
 double denominator=[desired[@"rate"][@"denominator"] doubleValue];double rate=denominator>0?[desired[@"rate"][@"numerator"] doubleValue]/denominator:1;
 NSMutableDictionary *command=[@{@"binding":binding,@"commandRevision":@(_commandRevision+1),@"source":[_listeningOrigin stringByAppendingString:media[@"streamUrl"]],@"connectionState":_listeningRouteReady?@"ready":@"verifying",@"routeRevision":@(_listeningRouteRevision),@"paused":@((BOOL)(!_listeningAllowed||![desired[@"state"] isEqual:@"playing"])),@"rate":@(rate),@"timelineOriginMs":NSNull.null,@"pendingSeek":_listeningSeek?:NSNull.null,@"audioRender":_listeningRender?:NSNull.null,@"audio":attachment[@"audio"]?:_command[@"audio"]?:NSNull.null,@"subtitles":attachment[@"subtitles"]?:_command[@"subtitles"]?:NSNull.null} mutableCopy];
 if(attachment[@"matchDynamicRange"])command[@"matchDynamicRange"]=attachment[@"matchDynamicRange"];
 // Skip no-op updates so native facts do not churn the JS command barrier.
 NSMutableDictionary *before=[_command mutableCopy],*after=[command mutableCopy];[before removeObjectForKey:@"commandRevision"];[after removeObjectForKey:@"commandRevision"];
 if([before isEqual:after])return;
 _applyingListening=YES;NSString *error=[self acceptCommand:command];_applyingListening=NO;
 if(error){[_player pause];[_audioRender pauseOutput];[self publish:[@{@"type":@"error",@"error":error,@"position":@([self sourcePosition])} mutableCopy]];}
}
- (void)publish:(NSMutableDictionary *)fact {
 // The native bridge carries status codes. The common UI boundary owns catalogue copy.
 for(NSString *key in @[@"error",@"rateError"]){
  id value=fact[key];if(![value isKindOfClass:NSString.class]||![value length])continue;
  NSCharacterSet *invalid=[[NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyz0123456789_"] invertedSet];
  if([value length]>96||[value rangeOfCharacterFromSet:invalid].location!=NSNotFound)fact[key]=[key isEqual:@"rateError"]?@"playback_rate_unavailable":@"playback_failed";
 }

 if(!self.onFact||!_binding||!_lease||_routeSuspended||((_routeResume||_routeSeeking||_routeFailed)&&![fact[@"type"] isEqual:@"error"]))return;
 fact[@"itemInstanceId"]=_itemInstanceId?:@"";fact[@"binding"]=_binding;fact[@"factSequence"]=@(++_factSequence);fact[@"lastCommandRevision"]=@(_commandRevision);fact[@"seeking"]=@((BOOL)(_seeking||[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class]));
 // Source/display/seek/route settlement is acknowledged by the actual native getter,
 // independently of ready/firstFrame and of AVKit's eventual PiP request outcome.
 fact[@"externalPresentationBinding"]=PorticoExternalPresentationBindingFact(self.externalPresentationBinding,fact[@"binding"],_lease);
 self.onFact(fact);
}
- (NSDictionary *)scopedAudio:(id)value binding:(NSDictionary *)binding {
 NSDictionary *audio=[value isKindOfClass:NSDictionary.class]?value:nil;
 NSDictionary *audioBinding=[audio[@"binding"] isKindOfClass:NSDictionary.class]?audio[@"binding"]:nil;
 for(NSString *field in @[@"intentId",@"sessionId",@"generation"]){if(![audioBinding[field] isEqual:binding[field]])return nil;}
 return audio;
}
- (NSUInteger)localPartAt:(double)seconds {
 NSUInteger part=0; for(NSUInteger n=0;n<_localParts.count;n++){if(seconds>=[_localParts[n][@"offsetSeconds"]doubleValue])part=n;} return part;
}
- (double)localFilePosition:(double)seconds {
 if(!_localParts.count)return seconds;
 NSDictionary *part=_localParts[_localPart];return [part[@"startSeconds"]doubleValue]+MAX(0,seconds-[part[@"offsetSeconds"]doubleValue]);
}
- (void)openItem:(NSURL *)url {
 [_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[_player.currentItem cancelPendingSeeks];[self pausePlayerInternally];
 _seeking=NO; _readyAfterSeek=NO; _firstFrameEmitted=NO; _displayReady=NO; _localOpening=_localParts.count&&[_localParts[_localPart][@"startSeconds"]doubleValue]>0;
   [self configureVideoAudioSession];
   // Keep AVPlayer on its zero-copy YUV10/HDR/Dolby Vision hardware path; attach an
   // AVPlayerItemVideoOutput lazily only when an explicit frame capture is requested.
   AVURLAsset *asset=[AVURLAsset URLAssetWithURL:url options:nil];[asset.resourceLoader setDelegate:PorticoServerTrust.resourceLoaderDelegate queue:PorticoServerTrust.resourceLoaderQueue];
   AVPlayerItem *item=[AVPlayerItem playerItemWithAsset:asset];PorticoConfigureItem(item);
   _handledAudioTrackRevision=0;
   _itemInstanceId=NSUUID.UUID.UUIDString;[item addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:NULL];[item addObserver:self forKeyPath:@"seekableTimeRanges" options:NSKeyValueObservingOptionNew context:NULL];_observing=YES;_observedItem=item;[_player replaceCurrentItemWithPlayerItem:item];

 if(_localParts.count&&_localParts[_localPart][@"endSeconds"])item.forwardPlaybackEndTime=CMTimeMakeWithSeconds([_localParts[_localPart][@"endSeconds"]doubleValue],60000);
 [_audioSelection apply:[self scopedAudio:_command[@"audio"] binding:_binding] item:item];
 [_localAudioSelection apply:nil item:item];
 NSDictionary *subtitles=[self scopedAudio:_command[@"subtitles"] binding:_binding];
 [_subtitleOverlay apply:subtitles source:_source];
 [_subtitleSelection apply:_subtitleOverlay.active?nil:subtitles item:item source:_source];
 BOOL pipHandoff=(_pipState==PorticoPiPStateStarting||_pipState==PorticoPiPStateActive);
 [_subtitleSelection setPictureInPictureActive:pipHandoff style:_subtitleStyle];
 [self updateSubtitleTimeObserver];
 [self tickPlainTextSubtitlesOnce];
}
- (void)setCommand:(NSDictionary *)command {
 BOOL sameBinding=[_command[@"binding"] isEqual:command[@"binding"]];
 BOOL verifying=[command[@"connectionState"] isEqual:@"verifying"];
 BOOL retrySource=[_command[@"connectionState"] isEqual:@"verifying"]&&_player.currentItem.status==AVPlayerItemStatusFailed;
 NSInteger nextId=[command[@"binding"][@"intentId"] integerValue];NSString *source=command[@"source"];
 if(!sameBinding){_routeResume=NO;_routeSeeking=NO;_routeSuspended=NO;_routeFailed=NO;_routeEpoch++;_firstFrameEmitted=NO;}
 BOOL changed=![_source isEqualToString:source];
 if(sameBinding&&!verifying&&(retrySource||changed)&&!_routeResume&&!_routeSuspended){double position=_routeFailed?_routePosition:[self sourcePosition];if(isfinite(position)&&(_timelineOriginMS||position>=0)){_routePosition=position;_routeResume=YES;_routeFailed=NO;_routeEpoch++;}}
 BOOL matchingWasWaiting=_displayWaiting;
 BOOL matchingWasOff=[_command[@"matchDynamicRange"] isEqual:@"off"];
 _command=[command copy];_paused=[command[@"paused"] boolValue];
#if TARGET_OS_TV
 if([command[@"matchDynamicRange"] isEqual:@"off"]){
  // Retire pending asset callbacks before withdrawing only our app-owned request.
  _displayWaiting=NO;_displayEpoch++;[self endDisplayObservation];[self clearOwnedDisplayCriteria];
 }else if(matchingWasOff){_displayMatchedItem=nil;}
#else
 (void)matchingWasOff;(void)matchingWasWaiting;
#endif
 if(verifying){
  if(sameBinding&&!changed&&(_player.currentItem||_audioRender.active)){
   if(_audioRender.active)[_audioRender applyCommand:command];
   else{[self applyPendingSeek];[self applyIntent];}
   return;
  }
  [_audioRender invalidate];
  if(!_routeSuspended){[_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[_player.currentItem cancelPendingSeeks];[_player pause];[_player replaceCurrentItemWithPlayerItem:nil];[self updateSubtitleTimeObserver];_routeSeeking=NO;_seeking=NO;}
  _routeSuspended=YES;return;
 }
 if([command[@"audioRender"]isKindOfClass:NSDictionary.class]){
#if TARGET_OS_TV
  [self clearOwnedDisplayCriteria];
#endif
  if(nextId!=_intentId||![_source isEqual:source])_itemInstanceId=NSUUID.UUID.UUIDString;
  [_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[_player.currentItem cancelPendingSeeks];[_player pause];[_player replaceCurrentItemWithPlayerItem:nil];[self updateSubtitleTimeObserver];
  _intentId=nextId;_source=[source copy];_seeking=NO;NSMutableDictionary *routed=[command mutableCopy];
  if(_routeResume){NSMutableDictionary *render=[command[@"audioRender"] mutableCopy];render[@"startSeconds"]=@(_routePosition);render[@"epoch"]=@([render[@"epoch"]longLongValue]+_routeEpoch);[render removeObjectForKey:@"prepared"];[render removeObjectForKey:@"committed"];routed[@"audioRender"]=render;}
  _routeSuspended=NO;_routeResume=NO;_routeSeeking=NO;[_audioRender applyCommand:routed];return;
 }
 [_audioRender invalidate];
 BOOL reload=retrySource||_routeSuspended||nextId!=_intentId||changed||!_player.currentItem;_routeSuspended=NO;
 if(reload){
  _hasPlayed=NO;_previousProgress=NAN;_decoderRetryCount=0;_firstFrameEmitted=NO;_displayReady=NO;
  _routeEpoch++;
  _displayWaiting=NO;_displayEpoch++;
#if TARGET_OS_TV
  [self endDisplayObservation];
#endif
  [_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[_player.currentItem cancelPendingSeeks];_seeking=NO;_routeSeeking=NO;[self pausePlayerInternally];[_player replaceCurrentItemWithPlayerItem:nil];_intentId=nextId;_source=[source copy];_seekRevision=-1;_seekAnswer=nil;_readyAfterSeek=NO;
  if(source.length){NSURL *url=[NSURL URLWithString:source];if(!url||!PorticoAllowedSource(url)){
#if TARGET_OS_TV
    [self clearOwnedDisplayCriteria];
#endif
    [self emit:@"error" error:@"playback_source_invalid"];return;}
   _localParts=[command[@"localParts"]isKindOfClass:NSArray.class]?command[@"localParts"]:nil; _localPart=0;
   double target=_routeResume?_routePosition:[command[@"pendingSeek"]isKindOfClass:NSDictionary.class]?[command[@"pendingSeek"][@"positionSeconds"]doubleValue]:0;
   if(_localParts.count){_localPart=[self localPartAt:target];url=[NSURL URLWithString:_localParts[_localPart][@"url"]];}
   [self openItem:url]; AVPlayerItem *item=_player.currentItem;
   if(_routeResume){NSInteger routeEpoch=_routeEpoch;__weak PorticoPlaybackController *weakSelf=self;dispatch_after(dispatch_time(DISPATCH_TIME_NOW,10*NSEC_PER_SEC),dispatch_get_main_queue(),^{PorticoPlaybackController *view=weakSelf;if(view&&!view->_invalidated&&view->_routeEpoch==routeEpoch&&view->_player.currentItem==item&&view->_routeResume){view->_routeResume=NO;view->_routeSeeking=NO;view->_routeFailed=YES;view->_routeEpoch++;[view->_player.currentItem cancelPendingSeeks];[view->_player pause];[view emit:@"error" error:@"playback_retained_position_unavailable"];}});}
  }
#if TARGET_OS_TV
  else [self clearOwnedDisplayCriteria];
#endif
 }
 NSDictionary *pending=[command[@"pendingSeek"] isKindOfClass:NSDictionary.class]?command[@"pendingSeek"]:nil;
 if(pending&&(_routeResume||_routeSeeking||_routeFailed)){_routeResume=NO;_routeSeeking=NO;_routeFailed=NO;_routeEpoch++;[_player.currentItem cancelPendingSeeks];}
 // Moving to where a downloaded part begins is the item opening, not a seek to be withdrawn.
 if(!pending&&_seeking&&!_localOpening){_seeking=NO;[_player.currentItem cancelPendingSeeks];}
 [_audioSelection apply:[self scopedAudio:command[@"audio"] binding:_binding] item:_player.currentItem];
 [_localAudioSelection apply:[command[@"localAudioTrack"]isKindOfClass:NSDictionary.class]?command[@"localAudioTrack"]:nil item:_player.currentItem];
 [self applyAudioTrack:command[@"audioTrack"] item:_player.currentItem];
 NSDictionary *subtitles=[self scopedAudio:command[@"subtitles"] binding:_binding];
 NSDictionary *style=[subtitles[@"style"] isKindOfClass:NSDictionary.class]?subtitles[@"style"]:nil;
 if(!(style==_subtitleStyle||[style isEqual:_subtitleStyle])){
  _subtitleStyle=[style copy];
  BOOL pipHandoff=(_pipState==PorticoPiPStateStarting||_pipState==PorticoPiPStateActive);
  if(pipHandoff)[_subtitleSelection setPictureInPictureActive:YES style:_subtitleStyle];
  [[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackSubtitleChanged" object:self];
 }
 BOOL wasOverlayActive=self.subtitleOverlayActive;
 [_subtitleOverlay apply:subtitles source:_source];
 if(_subtitleOverlay.active)[_subtitleSelection apply:nil item:_player.currentItem source:_source];
 else [_subtitleSelection apply:subtitles item:_player.currentItem source:_source];
 [self updateSubtitleTimeObserver];
 [self tickPlainTextSubtitlesOnce];
 // Keep AirPlay available even while a subtitle overlay is active; externalPlaybackActive
 // notifies JS so captions can be burned/adapted without blocking AirPlay route selection.
 _player.allowsExternalPlayback=YES;
 if(wasOverlayActive!=self.subtitleOverlayActive)[NSNotificationCenter.defaultCenter postNotificationName:@"PorticoPlaybackSubtitleChanged" object:self];
#if TARGET_OS_TV
 if(!reload && _player.currentItem.status==AVPlayerItemStatusReadyToPlay && !_routeResume && !_routeSuspended && !_routeFailed){
  if(matchingWasOff && ![command[@"matchDynamicRange"] isEqual:@"off"])[self matchDisplayForItem:_player.currentItem];
  else if(matchingWasWaiting && [command[@"matchDynamicRange"] isEqual:@"off"])[self itemReady];
 }
#endif
 [self applyRouteResume];[self applyPendingSeek];[self applyIntent];
 if(!sameBinding&&!reload&&_player.currentItem.status==AVPlayerItemStatusReadyToPlay)[self emitFirstFrameIfReady];
}
static NSString *PorticoNormalizedLanguageBase(NSString *tag) {
 if(![tag isKindOfClass:NSString.class]||!tag.length)return @"";
 NSString *canonical=[NSLocale canonicalLanguageIdentifierFromString:tag]?:tag;
 return [[canonical.lowercaseString componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"-_"]].firstObject?:@"" copy];
}
static NSString *PorticoAssetTrackTitle(AVAssetTrack *track) {
 for(AVMetadataItem *meta in track.commonMetadata){
  if([meta.commonKey isEqualToString:AVMetadataCommonKeyTitle]&&[meta.stringValue isKindOfClass:NSString.class]&&meta.stringValue.length)return meta.stringValue.lowercaseString;
 }
 return @"";
}
- (void)applyAudioTrack:(id)value item:(AVPlayerItem *)item {
 NSDictionary *track=[value isKindOfClass:NSDictionary.class]?value:nil;
 if(!track||!item||item.status!=AVPlayerItemStatusReadyToPlay)return;
 if(!PorticoPlaybackInteger(track[@"revision"],1)||!PorticoPlaybackInteger(track[@"streamIndex"],0))return;
 NSInteger revision=[track[@"revision"] integerValue];
 NSInteger streamIndex=[track[@"streamIndex"] integerValue];
 // MP4 tkhd track_ID is 1-based (`streamIndex + 1` unless explicit container track ID is supplied).
 // Never match `trackID == streamIndex` or index `group.options` by raw `streamIndex`.
 NSInteger expectedTrackID=streamIndex+1;
 if(PorticoPlaybackInteger(track[@"containerTrackId"],1))expectedTrackID=[track[@"containerTrackId"] integerValue];
 else if(PorticoPlaybackInteger(track[@"trackId"],1))expectedTrackID=[track[@"trackId"] integerValue];
 if(revision<=_handledAudioTrackRevision)return;
 _handledAudioTrackRevision=revision;
 NSDictionary *capturedBinding=[_binding copy];NSInteger intent=_intentId;
 __weak PorticoPlaybackController *weakSelf=self;
 [item.asset loadMediaSelectionGroupForMediaCharacteristic:AVMediaCharacteristicAudible completionHandler:^(AVMediaSelectionGroup *group,NSError *error){
  dispatch_async(dispatch_get_main_queue(),^{
   PorticoPlaybackController *view=weakSelf;
   if(!view||view->_invalidated||view->_player.currentItem!=item||![view->_binding isEqual:capturedBinding])return;
   AVMediaSelectionOption *chosen=nil;
   if(group.options.count>0){
    NSArray<AVAssetTrack *> *audioTracks=[item.asset tracksWithMediaType:AVMediaTypeAudio];
    AVAssetTrack *matchedTrack=nil;
    NSInteger matchedRawIndex=-1,matchedPlayableIndex=-1;
    NSMutableArray<AVAssetTrack *> *playableTracks=[NSMutableArray new];
    for(NSUInteger i=0;i<audioTracks.count;i++){
     AVAssetTrack *candidateTrack=audioTracks[i];
     if(candidateTrack.isPlayable)[playableTracks addObject:candidateTrack];
     if((NSInteger)candidateTrack.trackID==expectedTrackID){
      matchedTrack=candidateTrack;
      matchedRawIndex=(NSInteger)i;
      if(candidateTrack.isPlayable)matchedPlayableIndex=(NSInteger)(playableTracks.count-1);
     }
    }
    if(matchedTrack&&matchedTrack.isPlayable){
     AVMediaSelectionOption *candidate=nil;
     if(matchedPlayableIndex>=0&&group.options.count==playableTracks.count)candidate=group.options[(NSUInteger)matchedPlayableIndex];
     else if(matchedRawIndex>=0&&group.options.count==audioTracks.count)candidate=group.options[(NSUInteger)matchedRawIndex];
     // Use language only as a fallback when positional trackID->option counts disagree;
     // never veto a unique positional trackID match over tag formatting differences.
     if(!candidate){
      NSString *trackLang=PorticoNormalizedLanguageBase(matchedTrack.extendedLanguageTag?:matchedTrack.languageCode);
      NSString *trackTitle=PorticoAssetTrackTitle(matchedTrack);
      if(trackLang.length){
       NSMutableArray<AVMediaSelectionOption *> *langMatches=[NSMutableArray new];
       for(AVMediaSelectionOption *opt in group.options){
        NSString *optLang=PorticoNormalizedLanguageBase(opt.extendedLanguageTag?:opt.locale.languageCode);
        if([optLang isEqualToString:trackLang])[langMatches addObject:opt];
       }
       if(langMatches.count==1)candidate=langMatches.firstObject;
       else if(langMatches.count>1&&trackTitle.length){
        NSMutableArray<AVMediaSelectionOption *> *titleMatches=[NSMutableArray new];
        for(AVMediaSelectionOption *opt in langMatches){
         if([opt.displayName.lowercaseString isEqualToString:trackTitle])[titleMatches addObject:opt];
        }
        if(titleMatches.count==1)candidate=titleMatches.firstObject;
       }
      }
     }
     chosen=candidate;
    }
   }
   BOOL ok=NO;
   if(chosen){
    [item selectMediaOption:chosen inMediaSelectionGroup:group];
    AVMediaSelectionOption *selected=[item.currentMediaSelection selectedMediaOptionInMediaSelectionGroup:group];
    ok=(selected!=nil&&[selected isEqual:chosen]);
   }
   NSMutableDictionary *fact=[@{@"instanceId":view->_instanceId,@"type":ok?@"audioTrackApplied":@"audioTrackFailed",@"intentId":@(intent),@"audioTrackRevision":@(revision),@"streamIndex":@(streamIndex),@"position":@(isfinite([view sourcePosition])?[view sourcePosition]:0),@"paused":@((BOOL)(view->_player.timeControlStatus==AVPlayerTimeControlStatusPaused&&!view->_seeking&&!view->_routeResume)),@"error":ok?@"":@"audio_track_unavailable"} mutableCopy];
   [fact addEntriesFromDictionary:[view rateFacts]];
   [view publish:fact];
  });
 }];
}
// A transport rebind is not a new playback intent or a user seek. Restore the
// last observed position on this exact lease/session/presentation, then resume
// the existing desired pause/rate/track state. Channel positions remain dates.
- (double)seekLandingTolerance {
 BOOL hls=_timelineOriginMS!=nil||[[NSURL URLWithString:_source?:@""].pathExtension.lowercaseString isEqual:@"m3u8"];
 return hls?4.0:2.5;
}
- (void)applyRouteResume {
 if(!_routeResume||_routeSuspended||_routeSeeking||_routeFailed||_player.currentItem.status!=AVPlayerItemStatusReadyToPlay)return;
 if(_timelineOriginMS&&!_player.currentItem.currentDate)return;
 _routeSeeking=YES;[_player pause];AVPlayerItem *item=_player.currentItem;NSDictionary *binding=_binding;NSInteger routeEpoch=_routeEpoch;double target=_routePosition;__weak PorticoPlaybackController *weakSelf=self;
 double tolerance=_timelineOriginMS?5.0:3.0;
 void (^complete)(BOOL)=^(BOOL finished){dispatch_async(dispatch_get_main_queue(),^{PorticoPlaybackController *view=weakSelf;if(!view||view->_invalidated||view->_routeEpoch!=routeEpoch||view->_player.currentItem!=item||![view->_binding isEqual:binding]||!view->_routeResume)return;view->_routeSeeking=NO;double actual=[view sourcePosition];
  if(!finished||!isfinite(actual)||fabs(actual-target)>tolerance){view->_routeResume=NO;view->_routeFailed=YES;view->_routeEpoch++;[view->_player pause];[view emit:@"error" error:@"playback_retained_position_unavailable"];return;}
  view->_routeResume=NO;[view emit:@"ready" error:nil];[view applyIntent];
 });};
 if(_timelineOriginMS)[_player seekToDate:[NSDate dateWithTimeIntervalSince1970:[_timelineOriginMS doubleValue]/1000.0+target] completionHandler:complete];
 else [_player seekToTime:CMTimeMakeWithSeconds([self localFilePosition:target],600) toleranceBefore:CMTimeMakeWithSeconds(1.0,600) toleranceAfter:CMTimeMakeWithSeconds(1.0,600) completionHandler:complete];
}

/** Whether the seek issued for this revision is still the one the command in force asks for. */
- (BOOL)seekIsWanted:(NSInteger)revision binding:(NSDictionary *)binding intent:(NSInteger)intent {
 NSDictionary *pending=[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class]?_command[@"pendingSeek"]:nil;
 return pending&&[pending[@"revision"] integerValue]==revision&&_intentId==intent&&[_binding isEqual:binding];
}
/** JavaScript ignores every fact sent under a command older than its newest one while a seek is pending.
 * A command that crosses the answer on its way (subtitles or audio chosen while the title is still
 * starting) therefore loses `ready` and `seekApplied`, still names the seek, and would hold the player
 * paused for good, because this seek is never issued again. It is answered once more, under its own revision. */
- (void)repeatSeekAnswer:(NSInteger)revision {
 if(_seeking||!_seekAnswer||_commandRevision<=_seekAnsweredAt||[_seekAnswer[@"seekRevision"] integerValue]!=revision||[_seekAnswer[@"intentId"] integerValue]!=_intentId)return;
 _seekAnsweredAt=_commandRevision;
 [self emit:@"ready" error:nil];
 double observed=[self sourcePosition];NSMutableDictionary *fact=[_seekAnswer mutableCopy];if(isfinite(observed))fact[@"position"]=@(observed);
 [fact addEntriesFromDictionary:[self rateFacts]];[self publish:fact];
}
- (void)applyPendingSeek {
 if(_audioRender.active)return;
 NSDictionary *pending=[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class]?_command[@"pendingSeek"]:nil;
 if(!pending||_localOpening||_routeSuspended||_routeResume||_routeSeeking||_player.currentItem.status!=AVPlayerItemStatusReadyToPlay)return;
 NSInteger revision=[pending[@"revision"] integerValue];if(revision==_seekRevision)[self repeatSeekAnswer:revision];if(revision<=_seekRevision)return;
 double target=[pending[@"positionSeconds"] doubleValue];if(!isfinite(target)||(!_timelineOriginMS&&target<0))return;
 if(_timelineOriginMS&&!_player.currentItem.currentDate)return;
 if(_localParts.count){NSUInteger part=[self localPartAt:target];if(part!=_localPart){_localPart=part;[self openItem:[NSURL URLWithString:_localParts[part][@"url"]]];return;}}
 // One seek at a time. Cancelling the one in flight for every step of a scrub would leave the player
 // chasing targets and showing none; its completion goes straight to the newest target instead.
 if(_seeking)return;
 NSTimeInterval now=NSProcessInfo.processInfo.systemUptime;
 BOOL rapidScrub=now-_lastSeekIssuedAt<0.25;
 _lastSeekIssuedAt=now;
 _seekRevision=revision;_seeking=YES;[self clearCapturedVideoFrame];[_player.currentItem cancelPendingSeeks];[_player pause];
 NSDictionary *capturedBinding=_binding;NSInteger intent=_intentId;AVPlayerItem *item=_player.currentItem;__weak PorticoPlaybackController *weakSelf=self;
 double seekTarget=target;
 double landingTolerance=[self seekLandingTolerance];
#if DEBUG
 if(_testForceClamp||(!_testSeekInjected && [NSProcessInfo.processInfo.environment[@"PORTICO_TEST_SEEK_CLAMP"] isEqualToString:@"1"])){seekTarget=target+12;_testSeekInjected=YES;_testForceClamp=NO;}
#endif
 void (^completion)(BOOL)=^(BOOL finished){
  dispatch_async(dispatch_get_main_queue(), ^{
   PorticoPlaybackController *view=weakSelf;
   // Another item, or a later seek, has its own completion. An item about to be opened again keeps
   // its seek unsettled, so the new item is asked for it.
   if(!view||view->_player.currentItem!=item||view->_seekRevision!=revision||view->_decoderRetryItem==item)return;
   view->_seeking=NO;
   if(![view seekIsWanted:revision binding:capturedBinding intent:intent]){
    // Replaced while it was in flight: nobody waits for its result, only for the newest one.
    [view applyPendingSeek];
    if(!view->_seeking&&view->_player.currentItem==item){[view announceReadyAfterSeek];[view applyIntent];}
    return;
   }
   [view tickPlainTextSubtitlesOnce];
   if(view->_subtitleOverlay.active)[[NSNotificationCenter defaultCenter]postNotificationName:@"PorticoPlaybackSubtitleChanged" object:view];
   [view announceReadyAfterSeek];
   double observed=[view sourcePosition];
   BOOL applied=finished&&isfinite(observed)&&fabs(observed-target)<=landingTolerance;
   if(view.onFact){NSMutableDictionary *fact=[@{@"instanceId":view->_instanceId,@"type":applied?@"seekApplied":@"seekFailed",@"intentId":@(intent),@"seekRevision":@(revision),@"position":@(isfinite(observed)?observed:0),@"paused":@((BOOL)(view->_player.timeControlStatus==AVPlayerTimeControlStatusPaused&&!view->_seeking&&!view->_routeResume)),@"error":applied?@"":@"playback_seek_unavailable"} mutableCopy];
#if DEBUG
    fact[@"requestedTarget"]=@(target);fact[@"seekFinished"]=@(finished);NSMutableArray *ranges=[NSMutableArray new];for(NSValue *value in item.seekableTimeRanges){CMTimeRange range=value.CMTimeRangeValue;double start=CMTimeGetSeconds(range.start),end=CMTimeGetSeconds(range.start)+CMTimeGetSeconds(range.duration);if(isfinite(start)&&isfinite(end))[ranges addObject:@[@(start),@(end)]];}fact[@"seekableRanges"]=ranges;
#endif
    view->_seekAnswer=[fact copy];view->_seekAnsweredAt=view->_commandRevision;
    [fact addEntriesFromDictionary:[view rateFacts]];[view publish:fact];
   }
  });
 };
 if(_timelineOriginMS){
  NSDate *date=[NSDate dateWithTimeIntervalSince1970:[_timelineOriginMS doubleValue]/1000.0+seekTarget];
  [_player seekToDate:date completionHandler:^(BOOL finished){
   dispatch_async(dispatch_get_main_queue(), ^{
    PorticoPlaybackController *view=weakSelf;
    if(!view||view->_player.currentItem!=item||view->_seekRevision!=revision)return;
    if(![view seekIsWanted:revision binding:capturedBinding intent:intent]){completion(finished);return;}
    // Date seeking can land on a nearby keyframe. Refine once using the actual
    // post-seek date/time pair, never an assumed playlist start or duration.
    double observed=[view sourcePosition],mediaTime=CMTimeGetSeconds(item.currentTime),delta=target-observed;
    double refined=mediaTime+delta;BOOL retained=NO;
    if(finished&&seekTarget==target&&isfinite(observed)&&isfinite(mediaTime)&&fabs(delta)>landingTolerance&&fabs(delta)<=8&&isfinite(refined)){
     CMTime exact=CMTimeMakeWithSeconds(refined,60000);
     for(NSValue *value in item.seekableTimeRanges){if(CMTimeRangeContainsTime(value.CMTimeRangeValue,exact)){retained=YES;break;}}
     if(retained){[view->_player seekToTime:exact toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero completionHandler:completion];return;}
    }
    completion(finished);
   });
  }];
 }
 else {
  // Use tolerant keyframe seeks during rapid interactive scrubbing; reserve kCMTimeZero for final settle.
  CMTime tol=rapidScrub?CMTimeMakeWithSeconds(2.0,600):kCMTimeZero;
  [_player seekToTime:CMTimeMakeWithSeconds([self localFilePosition:seekTarget],600) toleranceBefore:tol toleranceAfter:tol completionHandler:completion];
 }
}
- (double)sourcePosition {
 if(_audioRender.active)return _audioRender.position;
 if(_timelineOriginMS){NSDate *date=_player.currentItem.currentDate;return date?date.timeIntervalSince1970-[_timelineOriginMS doubleValue]/1000.0:NAN;}
 double position=CMTimeGetSeconds(_player.currentTime);
 if(_localParts.count){NSDictionary *part=_localParts[_localPart];return [part[@"offsetSeconds"]doubleValue]+MAX(0,position-[part[@"startSeconds"]doubleValue]);}
 return position;
}
- (BOOL)isSupportedRate:(double)rate {
 if(_player.currentItem.status!=AVPlayerItemStatusReadyToPlay)return NO;
 if(_timelineOriginMS)return fabs(rate-1.0)<0.0001;
 if(!isfinite(rate))return NO;
 double minRate=_player.currentItem.canPlaySlowForward?0.5:1.0;
 double maxRate=_player.currentItem.canPlayFastForward?3.0:2.0;
 if(rate<minRate-0.0001||rate>maxRate+0.0001)return NO;
 // Support standard 0.25x presets and 0.1x audiobook speed steps.
 return fabs(rate*20.0-round(rate*20.0))<0.001;
}
- (NSArray<NSNumber *> *)supportedRates {
 if(_player.currentItem.status!=AVPlayerItemStatusReadyToPlay)return @[];
 if(_timelineOriginMS)return @[@1];
 NSArray *rates=_player.currentItem.canPlaySlowForward?@[@0.5,@0.75,@1,@1.25,@1.5,@1.75,@2]:@[@1,@1.25,@1.5,@1.75,@2];
 // Audiobooks go to 3x, as on web; the menu offers 2.5x and 3x only for them.
 return _player.currentItem.canPlayFastForward?[rates arrayByAddingObjectsFromArray:@[@2.5,@3]]:rates;
}
- (double)desiredRate {return [_command[@"rate"] isKindOfClass:NSNumber.class]?[_command[@"rate"] doubleValue]:1;}
- (NSDictionary *)rateFacts {
 BOOL ready=_player.currentItem.status==AVPlayerItemStatusReadyToPlay;double desired=[self desiredRate];
 BOOL valid=[self isSupportedRate:desired];
 return @{@"effectiveRate":@(_player.rate),@"supportedRates":[self supportedRates],@"rateReady":@(ready),@"rateWaiting":@((BOOL)(_player.timeControlStatus==AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate)),@"rateError":ready&&!valid?@"playback_rate_unavailable":@"",@"monotonicSeconds":@(NSProcessInfo.processInfo.systemUptime)};
}
- (void)applyIntent {
 if(_audioRender.active)return;
 BOOL pending=[_command[@"pendingSeek"] isKindOfClass:NSDictionary.class];
 if(_paused||_localOpening||_seeking||pending||_displayWaiting||_routeSuspended||_routeResume||_routeSeeking||_routeFailed||(_listeningOwner&&!_listeningAllowed))[self pausePlayerInternally];
 else if(_player.currentItem.status==AVPlayerItemStatusReadyToPlay){
  double rate=[self desiredRate];
  if([self isSupportedRate:rate]){if(fabs(_player.rate-rate)>0.0001)[self setPlayerRateInternally:(float)rate];}
  else [self pausePlayerInternally];
 }
 [self emit:@"rateStatus" error:nil];
}
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
 if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self observeValueForKeyPath:keyPath ofObject:object change:change context:context];});return;}
 // AirPlay video started or ended: JavaScript burns in the captions this app draws while it lasts.
 if(context==PorticoExternalPlaybackContext){if(object==_player)[self emit:@"externalPlayback" error:nil];return;}
 // Single authority for external system pause/resume (PiP controls, Control Center, backgrounding).
 if(context==PorticoTimeControlStatusContext){
  if(object!=_player||_invalidated||_listeningOwner||_audioRender.active||!_lease.length||!_source.length||_seeking||_localOpening||_routeSuspended||_routeResume||_routeSeeking||_routeFailed||_displayWaiting||_suppressTimeControlKVO)return;
  if([_command[@"pendingSeek"] isKindOfClass:NSDictionary.class])return;
  AVPlayerItem *item=_player.currentItem;
  if(!item||item.status!=AVPlayerItemStatusReadyToPlay)return;
  double duration=CMTimeGetSeconds(item.duration),position=CMTimeGetSeconds(_player.currentTime);
  if(isfinite(duration)&&duration>0&&isfinite(position)&&position>=duration-1)return;
  AVPlayerTimeControlStatus oldStatus=(AVPlayerTimeControlStatus)[change[NSKeyValueChangeOldKey] integerValue];
  AVPlayerTimeControlStatus newStatus=(AVPlayerTimeControlStatus)[change[NSKeyValueChangeNewKey] integerValue];
  if(oldStatus!=AVPlayerTimeControlStatusPaused&&newStatus==AVPlayerTimeControlStatusPaused&&!_paused&&_pipState!=PorticoPiPStateStarting&&_pipState!=PorticoPiPStateStopping){
   [self emit:@"systemPaused" error:nil];
  }else if(oldStatus==AVPlayerTimeControlStatusPaused&&(newStatus==AVPlayerTimeControlStatusPlaying||newStatus==AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate)&&_paused){
   [self emit:@"systemResumed" error:nil];
   [[NSNotificationCenter defaultCenter] postNotificationName:@"PorticoPlaybackExternalResume" object:self];
  }
  return;
 }
 if(object!=_player.currentItem)return;
 // The seekable-range observation exists for the live window only. It used to fall through to
 // the status handling, so every window update announced "ready" again and re-applied intent.
 if(![keyPath isEqual:@"status"])return;
 if(_player.currentItem.status==AVPlayerItemStatusReadyToPlay){
#if TARGET_OS_TV
  // The display is matched to the title first; `itemReady` runs when the switch has ended.
  if([self matchDisplayForItem:_player.currentItem])return;
#endif
  [self itemReady];
 }
 else if(_player.currentItem.status==AVPlayerItemStatusFailed)[self publishFailure:_player.currentItem.error];
}
/** Verify that enabled video/audio tracks are actually playable and decodable once ReadyToPlay,
 * catching silent/black direct-play failures before clearing startup fallback. */
- (void)verifyTracksForItem:(AVPlayerItem *)item {
 if(!item||_listeningOwner||_audioRender.active||_timelineOriginMS)return;
 BOOL hls=[[NSURL URLWithString:_source?:@""].pathExtension.lowercaseString isEqual:@"m3u8"];
 if(hls)return;
 NSArray<AVPlayerItemTrack *> *itemTracks=item.tracks;
 if(!itemTracks.count)return;
 NSDictionary *capturedBinding=[_binding copy];NSInteger intent=_intentId;
 dispatch_group_t group=dispatch_group_create();
 NSMutableArray<AVPlayerItemTrack *> *videoTracks=[NSMutableArray new];
 NSMutableArray<AVPlayerItemTrack *> *audioTracks=[NSMutableArray new];
 for(AVPlayerItemTrack *itemTrack in itemTracks){
  AVAssetTrack *assetTrack=itemTrack.assetTrack;
  if(!assetTrack||!itemTrack.isEnabled)continue;
  if([assetTrack.mediaType isEqualToString:AVMediaTypeVideo])[videoTracks addObject:itemTrack];
  else if([assetTrack.mediaType isEqualToString:AVMediaTypeAudio])[audioTracks addObject:itemTrack];
  else continue;
  dispatch_group_enter(group);
  [assetTrack loadValuesAsynchronouslyForKeys:@[@"playable",@"decodable"] completionHandler:^{dispatch_group_leave(group);}];
 }
 if(!videoTracks.count&&!audioTracks.count)return;
 __weak PorticoPlaybackController *weakSelf=self;
 dispatch_group_notify(group,dispatch_get_main_queue(),^{
  PorticoPlaybackController *view=weakSelf;
  if(!view||view->_invalidated||view->_player.currentItem!=item||![view->_binding isEqual:capturedBinding]||view->_hasPlayed)return;
  BOOL videoUndecodable=NO;
  for(AVPlayerItemTrack *t in videoTracks){
   AVAssetTrack *a=t.assetTrack;
   BOOL playableLoaded=[a statusOfValueForKey:@"playable" error:nil]==AVKeyValueStatusLoaded;
   BOOL decodableLoaded=[a statusOfValueForKey:@"decodable" error:nil]==AVKeyValueStatusLoaded;
   if((playableLoaded&&!a.isPlayable)||(decodableLoaded&&!a.isDecodable)){videoUndecodable=YES;break;}
  }
  BOOL audioUndecodable=NO;
  if(audioTracks.count>0){
   BOOL anyAudioLoaded=NO,anyAudioPlayable=NO;
   for(AVPlayerItemTrack *t in audioTracks){
    AVAssetTrack *a=t.assetTrack;
    BOOL playableLoaded=[a statusOfValueForKey:@"playable" error:nil]==AVKeyValueStatusLoaded;
    BOOL decodableLoaded=[a statusOfValueForKey:@"decodable" error:nil]==AVKeyValueStatusLoaded;
    if(playableLoaded||decodableLoaded)anyAudioLoaded=YES;
    BOOL ok=(!playableLoaded||a.isPlayable)&&(!decodableLoaded||a.isDecodable);
    if(ok){anyAudioPlayable=YES;break;}
   }
   if(anyAudioLoaded&&!anyAudioPlayable)audioUndecodable=YES;
  }
  if(!videoUndecodable&&!audioUndecodable)return;
  [view pausePlayerInternally];
  double position=(view->_routeResume||view->_routeFailed)?view->_routePosition:[view sourcePosition];
  NSMutableDictionary *fact=[@{@"instanceId":view->_instanceId,@"type":@"error",@"intentId":@(intent),@"position":@(isfinite(position)?position:0),@"paused":@YES,@"hasPlayed":@NO,@"networkError":@NO,@"deliveryError":@NO,@"httpStatus":@0,@"uncertain":@NO,@"engineCode":@"source_not_supported",@"errorDetail":videoUndecodable?@"video_track_not_decodable":@"audio_track_not_decodable",@"error":@"playback_failed"} mutableCopy];
  [fact addEntriesFromDictionary:[view rateFacts]];
  [view publish:fact];
 });
}
// ENGINE-CONTRACT: "A seek present in the command that opens the media is where the media opens."
// An item can't take a seek with a completion before it is ready to play, so the opening seek is
// issued first and `ready` follows it, from its completion, just before seekApplied/seekFailed.
- (void)itemReady {
 if(_localOpening){
  if(_seeking)return;
  AVPlayerItem *item=_player.currentItem;_seeking=YES;__weak PorticoPlaybackController *weakSelf=self;
  [_player seekToTime:CMTimeMakeWithSeconds([_localParts[_localPart][@"startSeconds"]doubleValue],60000) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero completionHandler:^(BOOL finished){dispatch_async(dispatch_get_main_queue(),^{
   PorticoPlaybackController *view=weakSelf;if(!view||view->_player.currentItem!=item||view->_decoderRetryItem==item)return;view->_localOpening=NO;view->_seeking=NO;
   if(!finished){[view emit:@"error" error:@"playback_seek_unavailable"];return;}[view itemReady];
  });}];return;
 }
 [self verifyTracksForItem:_player.currentItem];
 [self applyAudioTrack:_command[@"audioTrack"] item:_player.currentItem];
 [self applyRouteResume];
 [self applyPendingSeek];
 // A seek in flight now (issued here, or by the progress observer while the display was still
 // being matched) is where this item opens: `ready` waits for it.
 if(!_routeResume&&!_routeFailed){if(_seeking)_readyAfterSeek=YES;else [self emit:@"ready" error:nil];}
 [self applyIntent];
 [self emitFirstFrameIfReady];
}
- (void)announceReadyAfterSeek {if(_readyAfterSeek){_readyAfterSeek=NO;if(!_routeResume&&!_routeFailed){[self emit:@"ready" error:nil];[self emitFirstFrameIfReady];}}}
#if TARGET_OS_TV
- (AVDisplayManager *)displayManager {
 UIWindow *window=self.displayWindow;
 if(!window){for(UIScene *scene in UIApplication.sharedApplication.connectedScenes){if(![scene isKindOfClass:UIWindowScene.class])continue;for(UIWindow *candidate in ((UIWindowScene *)scene).windows){if(candidate.isKeyWindow){window=candidate;break;}}if(window)break;}}
 return window.avDisplayManager;
}
- (void)endDisplayObservation {
 if(_displayStartObserver)[[NSNotificationCenter defaultCenter]removeObserver:_displayStartObserver];
 if(_displayEndObserver)[[NSNotificationCenter defaultCenter]removeObserver:_displayEndObserver];
 _displayStartObserver=nil;_displayEndObserver=nil;
}
/**
 * Asks the television to match the title's frame rate and dynamic range before the title is
 * announced ready, and holds playback until the mode switch has ended. With the system's
 * "Match Content" settings off there is nothing to wait for. A television renegotiates HDMI for
 * one to several seconds; the wait is bounded (10 s), and a title that needs no switch is held
 * for less than half a second. Music does not ask. Once per item. Returns NO when nothing is
 * waited for.
 */
// Withdraw our matching request, never another controller's criteria or OS policy.
- (void)clearOwnedDisplayCriteria {
 AVDisplayManager *manager=_ownedDisplayManager;AVDisplayCriteria *criteria=_ownedDisplayCriteria;
 _ownedDisplayManager=nil;_ownedDisplayCriteria=nil;
 if(criteria && manager.preferredDisplayCriteria==criteria)manager.preferredDisplayCriteria=nil;
}
- (BOOL)matchDisplayForItem:(AVPlayerItem *)item {
 if([_command[@"matchDynamicRange"] isEqual:@"off"])return NO;
 if(_displayWaiting&&_displayMatchedItem==item)return YES;
 if(!item||_displayMatchedItem==item||_listeningOwner||_audioRender.active)return NO;
 AVDisplayManager *manager=[self displayManager];
 if(!manager||!manager.isDisplayCriteriaMatchingEnabled){[self clearOwnedDisplayCriteria];_displayMatchedItem=item;return NO;}
 _displayMatchedItem=item;_displayWaiting=YES;NSInteger epoch=++_displayEpoch;[_player pause];
 __weak PorticoPlaybackController *weakSelf=self;
 void (^finish)(void)=^{
  PorticoPlaybackController *view=weakSelf;if(!view||view->_displayEpoch!=epoch||!view->_displayWaiting)return;
  view->_displayWaiting=NO;view->_displayEpoch++;[view endDisplayObservation];
  if(view->_invalidated||view->_player.currentItem!=item||item.status!=AVPlayerItemStatusReadyToPlay)return;
  [view itemReady];
 };
 // The longest the title is held, whatever the television does.
 dispatch_after(dispatch_time(DISPATCH_TIME_NOW,10*NSEC_PER_SEC),dispatch_get_main_queue(),finish);
 [item.asset loadValuesAsynchronouslyForKeys:@[@"preferredDisplayCriteria"] completionHandler:^{dispatch_async(dispatch_get_main_queue(),^{
  PorticoPlaybackController *view=weakSelf;if(!view||view->_displayEpoch!=epoch||!view->_displayWaiting)return;
  if(view->_player.currentItem!=item){finish();return;}
  AVDisplayManager *display=[view displayManager];
  if(!display || !display.isDisplayCriteriaMatchingEnabled || [view->_command[@"matchDynamicRange"] isEqual:@"off"]){finish();return;}
  __block BOOL started=display.isDisplayModeSwitchInProgress;
  view->_displayStartObserver=[[NSNotificationCenter defaultCenter]addObserverForName:AVDisplayManagerModeSwitchStartNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note){started=YES;}];
  // The picture is steady a moment after the switch is reported over.
  view->_displayEndObserver=[[NSNotificationCenter defaultCenter]addObserverForName:AVDisplayManagerModeSwitchEndNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note){dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(0.3*NSEC_PER_SEC)),dispatch_get_main_queue(),finish);}];
  // Straight from the last title's request to this one's. Withdrawing it in between would send the
  // television back to its default mode and out again, two switches where most titles need none.
  AVDisplayCriteria *criteria=item.asset.preferredDisplayCriteria;
  if(!criteria||view->_ownedDisplayManager!=display)[view clearOwnedDisplayCriteria];
  if(criteria){display.preferredDisplayCriteria=criteria;view->_ownedDisplayManager=display;view->_ownedDisplayCriteria=display.preferredDisplayCriteria;}
  // A switch, when one is needed, begins at once. None begun shortly after asking: none is coming.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(0.4*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
   PorticoPlaybackController *owner=weakSelf;if(!owner||owner->_displayEpoch!=epoch)return;
   AVDisplayManager *now=[owner displayManager];
   if(!started&&!now.isDisplayModeSwitchInProgress)finish();
  });
 });}];
 return YES;
}
#endif
/** One failure, classified. A network failure is weather and is retried on the same route. An
 * engine failure (the decoder or the parser refusing what it was given) carries its class and the
 * underlying code, so the app can tell the server which route failed and ask for the next one
 * instead of showing the viewer an error. */
- (void)publishFailure:(NSError *)top {
 AVPlayerItem *failed=_player.currentItem;
 if(failed&&_decoderRetryItem==failed)return;
 // Transient decoder lifecycle faults (-11839, -12903 kVTInvalidSessionErr, -12911)
 // retry once in place after 500 ms (and never classify as a 7-day decode_error if exhausted).
 if(PorticoErrorIsTransientDecoder(top)&&_decoderRetryCount<1&&_lease.length&&_source.length&&!_routeSuspended&&!_invalidated){
  NSURL *url=[self activeURL];
  if(failed&&url&&PorticoAllowedSource(url)){
   _decoderRetryCount++;_decoderRetryItem=failed;
   double position=(_routeResume||_routeFailed)?_routePosition:[self sourcePosition];
   _routeEpoch++;
   NSString *expectedSource=[_source copy];
   __weak PorticoPlaybackController *weakSelf=self;
   dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(0.5*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
    PorticoPlaybackController *view=weakSelf;
    if(!view||view->_decoderRetryItem!=failed)return;
    view->_decoderRetryItem=nil;
    if(view->_invalidated||view->_routeSuspended||view->_player.currentItem!=failed||![view->_source isEqualToString:expectedSource])return;
    [view reopenAt:position];
   });
   return;
  }
 }
 // The item's error log gathers every transport event of its life, most of them survived. Only a
 // recent entry can be about this failure (PorticoPlaybackFailureFacts).
 AVPlayerItemErrorLogEvent *log=_player.currentItem.errorLog.events.lastObject;
 BOOL recent=log!=nil&&log.date!=nil&&fabs(log.date.timeIntervalSinceNow)<=15;
 double position=(_routeResume||_routeFailed)?_routePosition:[self sourcePosition];
 NSMutableDictionary *fact=[@{@"instanceId":_instanceId,@"type":@"error",@"intentId":@(_intentId),@"position":@(isfinite(position)?position:0),@"paused":@YES,@"hasPlayed":@(_hasPlayed)} mutableCopy];
 [fact addEntriesFromDictionary:PorticoPlaybackFailureFacts(top,recent,log.errorDomain,log.errorStatusCode,log.errorComment)];
 [fact addEntriesFromDictionary:[self rateFacts]];[self publish:fact];
}
- (void)stalled:(NSNotification *)note{if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self stalled:note];});return;}if(note.object==_player.currentItem)[self emit:@"stalled" error:nil];}
- (void)failedToEnd:(NSNotification *)note{if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self failedToEnd:note];});return;}if(note.object!=_player.currentItem)return;NSError *error=note.userInfo[AVPlayerItemFailedToPlayToEndTimeErrorKey];[self publishFailure:error?:_player.currentItem.error];}
/** Video never configured the audio session, so on iOS the default category applied: the silent
 * switch muted a film, and nothing told the system this is long-form, multichannel content. */
- (void)configureVideoAudioSession {
 // Music can play through this player too. Its owner has already asked for long-form audio.
 if(_listeningOwner)return;
 NSError *activeError=nil;
 if(![PorticoAudioSurfaceCoordinator.shared activateVideoForOwner:self error:&activeError]&&activeError)NSLog(@"[PorticoPlaybackController] audio session activation failed: %@",activeError);
}
- (void)ended:(NSNotification *)note{if(!NSThread.isMainThread){dispatch_async(dispatch_get_main_queue(),^{[self ended:note];});return;}if(note.object==_player.currentItem){
 if(_localParts.count&&_localPart+1<_localParts.count){_localPart++;[self openItem:[NSURL URLWithString:_localParts[_localPart][@"url"]]];return;}
 [self emit:@"ended" error:nil];}}
- (NSDictionary *)observedPlayback {
 NSDictionary *binding=self.externalPresentationBinding;
 AVPlayerItem *item=_observedItem;
 if(!binding||!item||item!=_player.currentItem)return @{};
 // Read dimensions from AVPlayerItem.presentationSize (falling back to the video track's
 // transformed naturalSize) so iOS/tvOS stay on the zero-copy YUV10/HDR/Dolby Vision path.
 CGSize size=item.presentationSize;
 if(!(isfinite(size.width)&&isfinite(size.height)&&size.width>0&&size.height>0)){
  for(AVPlayerItemTrack *track in item.tracks){
   AVAssetTrack *assetTrack=track.assetTrack;
   if(assetTrack&&[assetTrack.mediaType isEqual:AVMediaTypeVideo]){
    CGSize transformed=CGSizeApplyAffineTransform(assetTrack.naturalSize,assetTrack.preferredTransform);
    transformed=CGSizeMake(fabs(transformed.width),fabs(transformed.height));
    if(isfinite(transformed.width)&&isfinite(transformed.height)&&transformed.width>0&&transformed.height>0){size=transformed;break;}
   }
  }
 }
 NSDictionary *observation=PorticoObservedVideoSize(size);
 return [binding isEqual:self.externalPresentationBinding]?observation:@{};
}
- (void)emit:(NSString *)type error:(NSString *)error{if(_audioRender.active)return;if(!self.onFact||!_source.length)return;double position=(_routeResume||_routeFailed)?_routePosition:[self sourcePosition];BOOL advancedProgress=NO;if([type isEqual:@"progress"]){if(_player.rate>0&&!_seeking&&!_routeResume&&isfinite(position)&&isfinite(_previousProgress)&&position>_previousProgress+0.05){_hasPlayed=YES;_decoderRetryCount=0;advancedProgress=YES;}_previousProgress=position;}if(_timelineOriginMS&&!isfinite(position)&&([type isEqual:@"progress"]||[type isEqual:@"ended"]))return;double reported=isfinite(position)&&position>=0?position:0;NSMutableDictionary *fact=[@{@"instanceId":_instanceId,@"type":type,@"intentId":@(_intentId),@"position":@(reported),@"paused":@((BOOL)(_player.timeControlStatus==AVPlayerTimeControlStatusPaused&&!_seeking&&!_routeResume)),@"error":error?:@""} mutableCopy];if([type isEqual:@"progress"]){[self addConnectionFacts:fact position:reported];fact[@"observedPlayback"]=[self observedPlayback];}if([type isEqual:@"externalPlayback"])fact[@"active"]=@(_player.externalPlaybackActive);[fact addEntriesFromDictionary:[self rateFacts]];[self publish:fact];if(advancedProgress&&!_firstFrameEmitted)[self emitFirstFrameIfReady];}
/** What the player measured of the connection and how much it holds ahead of the picture, for
 * Automatic quality: the transfer rate of the stream's own downloads (a stream only; a file read
 * in place reports none), and the buffered media after the position. */
- (void)addConnectionFacts:(NSMutableDictionary *)fact position:(double)position {
 AVPlayerItem *item=_player.currentItem;if(!item||_timelineOriginMS)return;
 AVPlayerItemAccessLogEvent *event=item.accessLog.events.lastObject;
 double observed=event?event.observedBitrate:0;
 if(isfinite(observed)&&observed>0)fact[@"throughputKbps"]=@(round(observed/1000.0));
 double now=CMTimeGetSeconds(item.currentTime);
 if(isfinite(now)){for(NSValue *value in item.loadedTimeRanges){CMTimeRange range=value.CMTimeRangeValue;double start=CMTimeGetSeconds(range.start),end=CMTimeGetSeconds(CMTimeRangeGetEnd(range));if(isfinite(start)&&isfinite(end)&&start<=now+0.5&&end>now){fact[@"bufferedSeconds"]=@(end-now);break;}}}
}
- (void)removeObservation{
 [_localAudioSelection invalidate];_decoderRetryItem=nil;
#if TARGET_OS_TV
 // Every retired item also retires its pending match callback. What the display was asked for stays:
 // the next title replaces it, and whatever ends the video for good withdraws it.
 _displayWaiting=NO;_displayMatchedItem=nil;_displayEpoch++;
 [self endDisplayObservation];
#endif
 [self clearCapturedVideoFrame];if(_videoOutput&&[_observedItem.outputs containsObject:_videoOutput])[_observedItem removeOutput:_videoOutput];_videoOutput=nil;if(_observing){[_observedItem removeObserver:self forKeyPath:@"status"];[_observedItem removeObserver:self forKeyPath:@"seekableTimeRanges"];_observing=NO;_observedItem=nil;}}
- (void)dealloc{
#if TARGET_OS_TV
 [self clearOwnedDisplayCriteria];
#endif
 [self detachPlayerObservers];[_audioRender invalidate];[_subtitleSelection invalidate];[_subtitleOverlay invalidate];[_audioSelection invalidate];[self removeObservation];[[NSNotificationCenter defaultCenter] removeObserver:self];[_player pause];}
@end
