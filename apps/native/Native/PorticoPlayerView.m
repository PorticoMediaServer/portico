#import <React/RCTViewManager.h>
#import <React/RCTBridge.h>
#import <React/UIView+React.h>
#import <MediaAccessibility/MediaAccessibility.h>
#import <QuartzCore/QuartzCore.h>
#import "PorticoPlayerView.h"
#import "PorticoPlaybackController.h"
#import "PorticoSubtitleSelection.h"
#import "PorticoSubtitleOverlay.h"
#import "PorticoVideoSnapshot.h"
static NSMapTable<NSNumber *,UIView *> *PorticoSnapshotViews;
static void *PorticoPlayerRateContext=&PorticoPlayerRateContext;
@implementation PorticoPlayerView { AVPlayerLayer *_layer; AVPlayer *_observedPlayer; UILabel *_subtitle; UIImageView *_richSubtitle; CADisplayLink *_subtitleClock; BOOL _presentationMissing; NSString *_lastSubtitleText; BOOL _lastSubtitleItalic; BOOL _lastSubtitleTop; NSDictionary *_lastSubtitleStyle; NSDictionary *_activePictureBinding; NSInteger _submittedPictureRequest; NSInteger _pictureAnnouncementEpoch; void (^_pendingPiPRestoreCompletion)(BOOL); NSString *_pendingPiPRestoreLease; NSInteger _pendingPiPRestoreEpoch; }
- (void)setReactTag:(NSNumber *)tag {
 if(self.reactTag&&[PorticoSnapshotViews objectForKey:self.reactTag]==self)[PorticoSnapshotViews removeObjectForKey:self.reactTag];
 [super setReactTag:tag];
 if(!PorticoSnapshotViews)PorticoSnapshotViews=[NSMapTable strongToWeakObjectsMapTable];
 if(tag)[PorticoSnapshotViews setObject:self forKey:tag];
 [NSNotificationCenter.defaultCenter postNotificationName:@"PorticoVideoSnapshotSourceChanged" object:self];
}
- (PorticoPlaybackController *)snapshotControllerForLease:(NSString *)lease {
 return self.window&&[lease isEqual:_lease]&&[lease isEqual:_controller.lease]&&_layer.player==_controller.player?_controller:nil;
}
- (instancetype)initWithFrame:(CGRect)frame {if((self=[super initWithFrame:frame])){_autoPictureInPicture=YES;self.backgroundColor=UIColor.blackColor;_layer=[AVPlayerLayer playerLayerWithPlayer:nil];_layer.videoGravity=AVLayerVideoGravityResizeAspect;[self.layer addSublayer:_layer];self.clipsToBounds=YES;
 _richSubtitle=[UIImageView new];_richSubtitle.userInteractionEnabled=NO;_richSubtitle.layer.contentsFormat=kCAContentsFormatRGBA8Uint;
 if(@available(iOS 17.0,tvOS 17.0,*))_richSubtitle.preferredImageDynamicRange=UIImageDynamicRangeStandard;
 [self addSubview:_richSubtitle];_subtitle=[UILabel new];_subtitle.textColor=UIColor.whiteColor;_subtitle.backgroundColor=[UIColor colorWithWhite:0 alpha:0.7];_subtitle.textAlignment=NSTextAlignmentCenter;_subtitle.numberOfLines=0;_subtitle.userInteractionEnabled=NO;_subtitle.hidden=YES;_subtitle.isAccessibilityElement=YES;[self addSubview:_subtitle];[[NSNotificationCenter defaultCenter]addObserver:self selector:@selector(updateSubtitle) name:@"PorticoPlaybackSubtitleChanged" object:nil];[_layer addObserver:self forKeyPath:@"readyForDisplay" options:NSKeyValueObservingOptionNew context:NULL];[[NSNotificationCenter defaultCenter]addObserver:self selector:@selector(attachLayer) name:@"PorticoPlaybackAttachmentChanged" object:nil];
 // The viewer's caption style in the device's Accessibility settings is followed as it changes.
 [[NSNotificationCenter defaultCenter]addObserver:self selector:@selector(captionAppearanceChanged) name:(__bridge NSString *)kMACaptionAppearanceSettingsChangedNotification object:nil];
}return self;}
- (void)setLease:(NSString *)lease {
 if(_lease==lease||[_lease isEqualToString:lease])return;
 _lease=[lease copy];[self discardRichSubtitle];[self claimPresentation];[self attachLayer];[NSNotificationCenter.defaultCenter postNotificationName:@"PorticoVideoSnapshotSourceChanged" object:self];
}
- (void)setController:(PorticoPlaybackController *)controller {
 if(_controller==controller)return;
 [self yieldPresentation];_controller=controller;[self discardRichSubtitle];
 [self claimPresentation];[self attachLayer];[NSNotificationCenter.defaultCenter postNotificationName:@"PorticoVideoSnapshotSourceChanged" object:self];
}
- (BOOL)holdsCurrentLease {return _lease.length&&[_lease isEqual:_controller.lease];}
/** The view the picture is in, or no view is: this one may then clean up after the playback. During
 * dealloc the controller's weak reference to this view already reads nil. */
- (BOOL)maySettlePresentation {UIView *owner=_controller.presentingView;return owner==nil||owner==self;}
/** Two player views exist while one screen replaces another. The one that last entered a window with
 * the lease in force gets the subtitle images. */
- (void)claimPresentation {
 PorticoPlaybackController *controller=_controller;
 if(!controller||!self.window||![self holdsCurrentLease]||controller.presentingView==self)return;
 controller.presentingView=self;
 __weak PorticoPlayerView *weakSelf=self;
 controller.subtitleOverlay.onImage=^(UIImage *image){
  PorticoPlayerView *view=weakSelf;if(!view)return;
  // A render begun before the view was hidden, or handed to Picture in Picture, ends after it.
  if(image&&![view subtitleOverlayDisplayActive]){[view discardRichSubtitle];return;}
  view->_richSubtitle.image=image;
 };
 [controller.subtitleOverlay imageDiscarded];
}
- (void)yieldPresentation {
 if(!_controller||_controller.presentingView!=self)return;
 _controller.presentingView=nil;_controller.subtitleOverlay.onImage=nil;
}
/** The overlay only sends what has changed, so it is told that this view no longer has the last image. */
- (void)discardRichSubtitle {
 _richSubtitle.image=nil;
 if([self maySettlePresentation])[_controller.subtitleOverlay imageDiscarded];
}
- (void)completePendingPiPRestore:(BOOL)restored {
 void (^completion)(BOOL)=_pendingPiPRestoreCompletion;
 _pendingPiPRestoreCompletion=nil;_pendingPiPRestoreLease=nil;_pendingPiPRestoreEpoch++;
 if(completion)completion(restored);
}
/** `rate` starts and stops the subtitle clock; a surface left blank during AirPlay is replaced when
 * `externalPlaybackActive` says the picture has come back. */
- (void)observePlayerRate:(AVPlayer *)player {
 AVPlayer *previous=_observedPlayer;
 if(previous==player)return;
 if(previous){[previous removeObserver:self forKeyPath:@"rate" context:PorticoPlayerRateContext];[previous removeObserver:self forKeyPath:@"externalPlaybackActive" context:PorticoPlayerRateContext];}
 _observedPlayer=player;
 if(player){[player addObserver:self forKeyPath:@"rate" options:0 context:PorticoPlayerRateContext];[player addObserver:self forKeyPath:@"externalPlaybackActive" options:0 context:PorticoPlayerRateContext];}
}
- (BOOL)subtitleOverlayDisplayActive {
 return _lease.length&&[_lease isEqual:_controller.lease]&&self.window!=nil&&!self.hidden&&_controller.subtitleOverlay.active&&_controller.pipState==PorticoPiPStateIdle&&!self.pictureInPicture.isPictureInPictureActive;
}
/** Whether this view is where the picture belongs. The clock that asks for a recovery and the recovery
 * itself share it: a condition only one of them knew would leave the clock running for nothing. */
- (BOOL)canShowPicture {
 return !self.hidden&&!CGRectIsEmpty(self.bounds)&&self.window!=nil&&[self holdsCurrentLease]&&_layer.player!=nil&&_layer.player==_controller.player&&!_layer.player.externalPlaybackActive&&_controller.pipState==PorticoPiPStateIdle&&!self.pictureInPicture.isPictureInPictureActive;
}
- (BOOL)needsPresentationRecovery {return _presentationMissing&&[self canShowPicture];}
- (void)syncSubtitleClock {
 if(!_subtitleClock)return;
 BOOL overlayActive=[self subtitleOverlayDisplayActive];
 BOOL playing=_controller.player.rate>0;
 _subtitleClock.paused=!((overlayActive&&playing)||[self needsPresentationRecovery]);
 if(!overlayActive)[self discardRichSubtitle];
}
- (void)subtitleFrame {
 if(_presentationMissing&&[self recoverPresentation]){_presentationMissing=NO;[self syncSubtitleClock];}
 if(![self subtitleOverlayDisplayActive]){[self discardRichSubtitle];if(![self needsPresentationRecovery])_subtitleClock.paused=YES;return;}
 CGRect video=_layer.videoRect;if(CGRectIsEmpty(video))return;CGFloat scale=self.window.screen.scale;
 if(!CGRectEqualToRect(_richSubtitle.frame,video))_richSubtitle.frame=video;
 [_controller.subtitleOverlay renderAtSourceTime:_controller.currentSubtitlePosition size:CGSizeMake(video.size.width*scale,video.size.height*scale)];
}
- (void)attachLayer {
 BOOL valid=[self holdsCurrentLease];
 if(!valid){
  // A view whose lease has ended, or that has not been given one yet, must not undo what the view
  // that is showing the current playback has set up.
  BOOL settle=[self maySettlePresentation];
  [self completePendingPiPRestore:NO];
  if(settle||self.pictureInPicture.isPictureInPictureActive)[_controller transitionPiPState:PorticoPiPStateIdle];
  [self.pictureInPicture stopPictureInPicture];self.pictureInPicture=nil;[self discardRichSubtitle];
#if TARGET_OS_TV
  if(settle)[_controller clearOwnedDisplayCriteria];
#endif
  [self yieldPresentation];
 }else{
  PorticoPlayerView *owner=(PorticoPlayerView *)_controller.presentingView;
  if(!owner||![owner.lease isEqual:_lease])[self claimPresentation];
#if TARGET_OS_TV
  if(self.window)_controller.displayWindow=self.window;
#endif
 }
 AVPlayer *player=valid?_controller.player:nil;
 [self observePlayerRate:player];
 if(_layer.player!=player){[self discardRichSubtitle];_layer.player=player;}
 [self updateSubtitle];[self preparePictureInPicture];
 if(valid&&_layer.readyForDisplay)[_controller displayReadyForLease:_lease];
}
/** The controller exists as soon as a video is attached, so leaving the app (Home swipe)
 * can continue the film in Picture in Picture, as the system's own players do. The system's
 * "Start PiP Automatically" setting still decides, and so does the app's own (Settings › Device, the
 * `autoPictureInPicture` prop): off, only the player's button starts it. This view stays the controller's only owner. */
- (void)preparePictureInPicture {
 if(![AVPictureInPictureController isPictureInPictureSupported]||!_lease.length||![_lease isEqual:_controller.lease]||!_layer.player)return;
 if(!self.pictureInPicture){self.pictureInPicture=[[AVPictureInPictureController alloc]initWithPlayerLayer:_layer];self.pictureInPicture.delegate=self;}
#if !TARGET_OS_TV
 if(@available(iOS 14.2, *))self.pictureInPicture.canStartPictureInPictureAutomaticallyFromInline=_autoPictureInPicture;
#endif
}
// Reported through the playback module's event channel, not a view event prop: old-style view
// events reach JavaScript through RCTEventEmitter, which a New Architecture production bundle
// never registers, so the first one (PiP "unavailable" on the simulator) crashed the app.
- (void)pictureInPictureChanged:(NSDictionary *)change {NSMutableDictionary *body=[change mutableCopy];body[@"lease"]=_lease?:@"";body[@"binding"]=_activePictureBinding?:_pictureInPictureBinding?:NSNull.null;body[@"requestId"]=@(_submittedPictureRequest);if(_controller.onPictureInPicture)_controller.onPictureInPicture(body);}
/** A change applies to the video playing now: the controller is re-told at once. */
- (void)setAutoPictureInPicture:(BOOL)value {if(value==_autoPictureInPicture)return;_autoPictureInPicture=value;[self preparePictureInPicture];}
- (void)setSubtitleBottomInset:(CGFloat)value {CGFloat next=(isfinite(value)&&value>0)?value:0;if(next==_subtitleBottomInset)return;_subtitleBottomInset=next;[self setNeedsLayout];}
- (void)setSubtitleTopInset:(CGFloat)value {CGFloat next=(isfinite(value)&&value>0)?value:0;if(next==_subtitleTopInset)return;_subtitleTopInset=next;[self setNeedsLayout];}
- (void)setPictureInPictureRequest:(NSInteger)value {if(value==_pictureInPictureRequest)return;_pictureInPictureRequest=value;
 // React may assign the request counter before its companion binding prop. Settle both
 // on the same main loop, then check the actual source-ready native binding again.
 __weak PorticoPlayerView *weakSelf=self;
 dispatch_async(dispatch_get_main_queue(),^{PorticoPlayerView *view=weakSelf;if(!view||view->_pictureInPictureRequest!=value)return;[view requestPictureInPicture:value];});
}
- (void)requestPictureInPicture:(NSInteger)value {
 _submittedPictureRequest=value;
 NSDictionary *current=_controller.externalPresentationBinding;
 if(![_pictureInPictureBinding isKindOfClass:NSDictionary.class]||!current||![_pictureInPictureBinding isEqual:current]){_activePictureBinding=nil;[self pictureInPictureChanged:@{@"state":@"unavailable"}];return;}
 _activePictureBinding=[current copy];
 // tvOS 14+ supports Picture in Picture from an AVPlayerLayer too; the TV player decides
 // whether to offer it. Unsupported hardware answers "unavailable" rather than doing nothing.
 if(![AVPictureInPictureController isPictureInPictureSupported]||!_lease.length||![_lease isEqual:_controller.lease]){[self pictureInPictureChanged:@{@"state":@"unavailable"}];return;}
 if(self.pictureInPicture.isPictureInPictureActive){[self.pictureInPicture stopPictureInPicture];return;}
 // Allow Picture in Picture even while an app-drawn subtitle overlay is active; report
 // `subtitlesCarried` honestly when PiP starts instead of blocking PiP altogether.
 [self preparePictureInPicture];
 if(self.pictureInPicture.isPictureInPicturePossible)[self.pictureInPicture startPictureInPicture];else [self pictureInPictureChanged:@{@"state":@"unavailable"}];
}
/** Picture in Picture was asked for this playback and the lease still plays it. A seek or a new plan
 * while the window opens does not change that, though nothing is ready to present for a moment. */
- (BOOL)activePictureMatchesPlayback {
 NSDictionary *now=_controller.playbackBinding;
 return now&&[_activePictureBinding[@"lease"] isEqual:now[@"lease"]]&&[_activePictureBinding[@"sessionId"] isEqual:now[@"sessionId"]];
}
// `subtitlesCarried` is NO when the chosen subtitles are drawn by the app, which PiP can't
// show; the player can say so instead of blocking PiP or letting them vanish silently.
- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)controller {
 if(![self activePictureMatchesPlayback]){[_controller transitionPiPState:PorticoPiPStateStopping];[controller stopPictureInPicture];[self pictureInPictureChanged:@{@"state":@"unavailable",@"subtitlesCarried":@NO}];return;}
 [_controller transitionPiPState:PorticoPiPStateActive];
 [self updateSubtitle];[self discardRichSubtitle];
 [self announcePictureInPictureStarted:40];
}
/** Says that Picture in Picture is active, and says it again while playback is between two presentations.
 * A window can open during a seek or a new plan (leaving the app does this), when JavaScript has no
 * presentation to match the report with and drops it. AVKit reports a start once, so JavaScript would
 * go on showing its small player, with no picture in it, for as long as the window is open. The
 * presentation reaches JavaScript with the next fact, so the report goes on for a second after it settles. */
- (void)announcePictureInPictureStarted:(NSInteger)remaining {
 [self pictureInPictureChanged:@{@"state":@"started",@"subtitlesCarried":@(!_controller.subtitleOverlayActive)}];
 BOOL settled=_controller.externalPresentationBinding!=nil;
 if(remaining==40&&settled)return;
 NSInteger next=settled?MIN(remaining,5)-1:remaining-1;if(next<=0)return;
 NSInteger epoch=++_pictureAnnouncementEpoch;__weak PorticoPlayerView *weakSelf=self;
 dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(0.25*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
  PorticoPlayerView *view=weakSelf;
  if(!view||view->_pictureAnnouncementEpoch!=epoch||!view.pictureInPicture.isPictureInPictureActive||view->_controller.pipState!=PorticoPiPStateActive||![view activePictureMatchesPlayback])return;
  [view announcePictureInPictureStarted:next];
 });
}
- (void)pictureInPictureControllerWillStartPictureInPicture:(AVPictureInPictureController *)controller {
 [_controller transitionPiPState:PorticoPiPStateStarting];
 [self updateSubtitle];[self discardRichSubtitle];
 if(!_activePictureBinding){_activePictureBinding=[_controller.playbackBinding copy];_submittedPictureRequest=0;}
}
- (void)pictureInPictureControllerWillStopPictureInPicture:(AVPictureInPictureController *)controller {
 [_controller transitionPiPState:PorticoPiPStateStopping];
 [self updateSubtitle];
}
- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)controller {
 [_controller transitionPiPState:PorticoPiPStateIdle];
 if(_pendingPiPRestoreCompletion){BOOL matches=_pendingPiPRestoreLease.length&&[_pendingPiPRestoreLease isEqual:_lease]&&[_lease isEqual:_controller.lease];[self completePendingPiPRestore:matches];}
 [self updateSubtitle];
 [self pictureInPictureChanged:@{@"state":@"stopped"}];_activePictureBinding=nil;
}
- (void)pictureInPictureController:(AVPictureInPictureController *)controller failedToStartPictureInPictureWithError:(NSError *)error {[_controller transitionPiPState:PorticoPiPStateIdle];[self completePendingPiPRestore:NO];[self updateSubtitle];[self pictureInPictureChanged:@{@"state":@"unavailable"}];_activePictureBinding=nil;}
- (void)pictureInPictureController:(AVPictureInPictureController *)controller restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL restored))completionHandler {
 [self completePendingPiPRestore:NO];
 _pendingPiPRestoreCompletion=[completionHandler copy];
 _pendingPiPRestoreLease=[_lease copy];
 NSInteger epoch=++_pendingPiPRestoreEpoch;
 [self pictureInPictureChanged:@{@"state":@"restore"}];
 [self setNeedsLayout];
 __weak PorticoPlayerView *weakSelf=self;
 // Hold completion briefly until the expanded player frame commits (400 ms max timeout).
 dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(0.4*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
  PorticoPlayerView *view=weakSelf;if(!view||view->_pendingPiPRestoreEpoch!=epoch)return;
  BOOL matches=view->_pendingPiPRestoreLease.length&&[view->_pendingPiPRestoreLease isEqual:view->_lease]&&[view->_lease isEqual:view->_controller.lease]&&view.window!=nil;
  [view completePendingPiPRestore:matches];
 });
}
- (void)captionAppearanceChanged {
 _lastSubtitleStyle=nil;
 [self updateSubtitle];
}
- (void)updateSubtitle {
 BOOL active=_lease.length&&[_lease isEqual:_controller.lease]&&_controller.pipState==PorticoPiPStateIdle&&!self.pictureInPicture.isPictureInPictureActive;
 NSString *nextText=active?(_controller.subtitleText?:@""):@"";
 BOOL nextItalic=active&&[_controller.subtitleCue[@"italic"] boolValue];
 BOOL nextTop=active&&[_controller.subtitleCue[@"top"] boolValue];
 NSDictionary *nextStyle=active?_controller.subtitleStyle:nil;
 BOOL textChanged=![nextText isEqualToString:_lastSubtitleText?:@""];
 BOOL styleChanged=(nextItalic!=_lastSubtitleItalic)||(nextTop!=_lastSubtitleTop)||!(nextStyle==_lastSubtitleStyle||[nextStyle isEqual:_lastSubtitleStyle]);
 if(!active)[self discardRichSubtitle];
 [self syncSubtitleClock];
 if([self subtitleOverlayDisplayActive]&&_controller.player.rate<=0)[self subtitleFrame];
 if(!textChanged&&!styleChanged)return;
 _lastSubtitleText=[nextText copy];
 _lastSubtitleItalic=nextItalic;
 _lastSubtitleTop=nextTop;
 _lastSubtitleStyle=[nextStyle copy];
 _subtitle.text=nextText;
 _subtitle.hidden=!active||!nextText.length;
 if(!_subtitle.hidden)[self layoutSubtitleLabel];
}
/**
 * The look of the line the app draws: Portico's caption style (the profile's size and background,
 * sent with the subtitle command) on top of the system's. The size the viewer set for captions in
 * Accessibility always multiplies. A colour, background or typeface is taken from the system only
 * where the viewer's style there says it overrides what a video provides; otherwise Portico's.
 */
- (void)styleSubtitle:(CGFloat)base {
 [PorticoSubtitleSelection applyCaptionAppearanceToLabel:_subtitle baseSize:base style:_controller.subtitleStyle italic:[_controller.subtitleCue[@"italic"]boolValue]];
}
// A zero-size/hidden presentation can remain stuck on its first frame even
// while the live item clock advances. Replace only that presentation surface;
// keep the exact view, controller, player, item, lease and video output intact.
- (BOOL)recoverPresentation {
 if(![self canShowPicture]||!_controller.externalPresentationBinding)return NO;
 AVPlayerLayer *previous=_layer;
 AVPlayerLayer *next=[AVPlayerLayer playerLayerWithPlayer:previous.player];next.videoGravity=previous.videoGravity;next.frame=self.bounds;
 [CATransaction begin];[CATransaction setDisableActions:YES];
 [previous removeObserver:self forKeyPath:@"readyForDisplay"];
 _layer=next;[self.layer insertSublayer:next atIndex:0];[previous removeFromSuperlayer];
 self.pictureInPicture=nil;
 [next addObserver:self forKeyPath:@"readyForDisplay" options:NSKeyValueObservingOptionNew context:NULL];
 [CATransaction commit];[self preparePictureInPicture];
 if(next.readyForDisplay)[_controller displayReadyForLease:_lease];
 return YES;
}
- (void)setHidden:(BOOL)hidden {
 BOOL restoring=self.hidden&&!hidden;[super setHidden:hidden];
 if(hidden)_presentationMissing=YES;
 if(restoring&&[self recoverPresentation])_presentationMissing=NO;
 [self syncSubtitleClock];
}
- (void)layoutSubtitleLabel {
 CGRect video=_layer.videoRect;if(CGRectIsEmpty(video))video=self.bounds;
 if(CGRectIsEmpty(video))return;
 CGFloat width=video.size.width*0.9;
 // Height-based text scaling (~5% of picture height at medium) keeps captions proportional across aspect ratios.
 [self styleSubtitle:MAX(12,MIN(44,video.size.height*0.05))];
 CGSize size=[_subtitle sizeThatFits:CGSizeMake(width,video.size.height*0.6)];CGFloat height=MIN(size.height+8,video.size.height*0.6);
 CGFloat baseInset=MAX(8,video.size.height*([_controller.subtitleStyle[@"position"] isEqual:@"raised"]?.20:.08));
 CGFloat letterboxTop=MAX(0,CGRectGetMinY(video)-CGRectGetMinY(self.bounds));
 CGFloat topHudInset=(_subtitleTopInset>0&&isfinite(_subtitleTopInset))?MAX(0,_subtitleTopInset-letterboxTop):0;
 CGFloat topY=MAX(MAX(CGRectGetMinY(video)+8,self.safeAreaInsets.top),CGRectGetMinY(video)+topHudInset);
 topY=MIN(topY,MAX(CGRectGetMinY(video)+8,CGRectGetMaxY(video)-height-8));
 CGFloat letterboxBottom=MAX(0,CGRectGetMaxY(self.bounds)-CGRectGetMaxY(video));
 CGFloat hudInset=(_subtitleBottomInset>0&&isfinite(_subtitleBottomInset))?MAX(0,_subtitleBottomInset-letterboxBottom):0;
 CGFloat maxBottomInset=MAX(baseInset,video.size.height-height-MAX(8,topHudInset));
 CGFloat bottomInset=MIN(MAX(baseInset,hudInset),maxBottomInset);
 // The label's background is the caption box, so the label is only as wide as its longest line.
 CGFloat box=MIN(width,ceil(size.width)+MAX(8,_subtitle.font.pointSize*.5));
 _subtitle.frame=CGRectMake(CGRectGetMidX(video)-box/2,(([_controller.subtitleCue[@"top"]boolValue]||[_controller.subtitleStyle[@"position"] isEqual:@"top"])?topY:CGRectGetMaxY(video)-bottomInset-height),box,height);
}
- (void)layoutSubviews {
 [super layoutSubviews];
 if(CGRectIsEmpty(self.bounds))_presentationMissing=YES;
 else if(_presentationMissing&&[self recoverPresentation])_presentationMissing=NO;
 if(!CGRectEqualToRect(_layer.frame,self.bounds)){
  // The persistent shell owns the single presentation cross-fade. Resize the same
  // aspect-fit layer immediately, without a second implicit Core Animation transition.
  [CATransaction begin];[CATransaction setDisableActions:YES];_layer.frame=self.bounds;[CATransaction commit];
 }
 if(_pendingPiPRestoreCompletion&&!CGRectIsEmpty(self.bounds)&&self.window){
  BOOL matches=_pendingPiPRestoreLease.length&&[_pendingPiPRestoreLease isEqual:_lease]&&[_lease isEqual:_controller.lease];
  [self completePendingPiPRestore:matches];
 }
 CGRect video=_layer.videoRect;if(CGRectIsEmpty(video))video=self.bounds;
 _richSubtitle.frame=video;
 if(!_subtitle.hidden)[self layoutSubtitleLabel];
 [self syncSubtitleClock];
}
// The display is matched to the title by the controller before the title is announced ready
// (it used to be asked for here, at the first frame, when the title was already playing).
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
 if(context==PorticoPlayerRateContext){
  void (^sync)(void)=^{[self syncSubtitleClock];if([self subtitleOverlayDisplayActive]&&_controller.player.rate<=0)[self subtitleFrame];};
  if(NSThread.isMainThread)sync();else dispatch_async(dispatch_get_main_queue(),sync);
  return;
 }
 if(object!=_layer)return;
 void (^deliver)(void)=^{if(_layer.readyForDisplay){[self setNeedsLayout];[_controller displayReadyForLease:_lease];}else if([self maySettlePresentation]){[_controller displayNotReadyForLease:_lease];}};
 if(NSThread.isMainThread)deliver();else dispatch_async(dispatch_get_main_queue(),deliver);
}
- (void)didMoveToWindow {[super didMoveToWindow];
 [NSNotificationCenter.defaultCenter postNotificationName:@"PorticoVideoSnapshotSourceChanged" object:self];
 [_subtitleClock invalidate];_subtitleClock=nil;
 if(self.window){
  _subtitleClock=[CADisplayLink displayLinkWithTarget:self selector:@selector(subtitleFrame)];
  _subtitleClock.paused=YES;
  // Subtitles and films are drawn at 24 to 60 frames a second; a 120 Hz display must not be driven at
  // its full rate for them.
  if(@available(iOS 15.0,tvOS 15.0,*))_subtitleClock.preferredFrameRateRange=CAFrameRateRangeMake(24,60,60);
  else _subtitleClock.preferredFramesPerSecond=60;
  [_subtitleClock addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
  [self claimPresentation];
  [self updateSubtitle];
  if([self holdsCurrentLease]&&_layer.readyForDisplay)[_controller displayReadyForLease:_lease];
 }else if(_controller.presentingView==self){
  // Another view may have been waiting in a window with the same lease.
  [self yieldPresentation];[NSNotificationCenter.defaultCenter postNotificationName:@"PorticoPlaybackAttachmentChanged" object:_controller];
 }
#if TARGET_OS_TV
 if(self.window&&[self holdsCurrentLease])_controller.displayWindow=self.window;
#endif
}
- (void)willMoveToWindow:(UIWindow *)newWindow {
 if(!newWindow)_subtitleClock.paused=YES;
#if TARGET_OS_TV
 if(self.window&&self.window!=newWindow&&[self maySettlePresentation])[_controller clearOwnedDisplayCriteria];
#endif
 [super willMoveToWindow:newWindow];
}
- (void)dealloc{
 [self completePendingPiPRestore:NO];
 [self observePlayerRate:nil];
 if(self.reactTag&&[PorticoSnapshotViews objectForKey:self.reactTag]==self)[PorticoSnapshotViews removeObjectForKey:self.reactTag];
 [NSNotificationCenter.defaultCenter postNotificationName:@"PorticoVideoSnapshotSourceChanged" object:self];
 BOOL settle=[self maySettlePresentation];
#if TARGET_OS_TV
 if(settle)[_controller clearOwnedDisplayCriteria];
#endif
 // This view is the app's strong owner of the PiP controller and its delegate is
 // weak, so teardown ends PiP here rather than leaving a controller running
 // against a layer whose player is about to go away. Exactly once: the property
 // is cleared immediately after.
 if(_pictureInPicture){if(settle||_pictureInPicture.isPictureInPictureActive)[_controller transitionPiPState:PorticoPiPStateIdle];[_pictureInPicture stopPictureInPicture];_pictureInPicture.delegate=nil;_pictureInPicture=nil;}
 [_subtitleClock invalidate];if(settle)_controller.subtitleOverlay.onImage=nil;[_layer removeObserver:self forKeyPath:@"readyForDisplay"];[[NSNotificationCenter defaultCenter]removeObserver:self];_layer.player=nil;}
@end
PorticoPlaybackController *PorticoSnapshotController(NSNumber *reactTag,NSString *lease) {
 if(!NSThread.isMainThread)return nil;
 PorticoPlayerView *view=(PorticoPlayerView *)[PorticoSnapshotViews objectForKey:reactTag];
 return [view snapshotControllerForLease:lease];
}
@interface PorticoPlayerManager : RCTViewManager @end
@implementation PorticoPlayerManager
RCT_EXPORT_MODULE(PorticoPlayer)
// After a JavaScript reload the new playback module registers itself as the shared controller;
// looking it up through the bridge could hand a new player view the previous, invalidated one.
- (UIView *)view {PorticoPlayerView *view=[PorticoPlayerView new];PorticoPlaybackController *controller=PorticoPlaybackController.shared;if(!controller){id module=[self.bridge moduleForClass:NSClassFromString(@"PorticoPlaybackModule")];controller=[module valueForKey:@"controller"];}view.controller=controller;return view;}
RCT_EXPORT_VIEW_PROPERTY(lease,NSString)
RCT_EXPORT_VIEW_PROPERTY(pictureInPictureRequest,NSInteger)
RCT_EXPORT_VIEW_PROPERTY(pictureInPictureBinding,NSDictionary)
RCT_EXPORT_VIEW_PROPERTY(autoPictureInPicture,BOOL)
RCT_EXPORT_VIEW_PROPERTY(subtitleBottomInset,CGFloat)
RCT_EXPORT_VIEW_PROPERTY(subtitleTopInset,CGFloat)
@end
