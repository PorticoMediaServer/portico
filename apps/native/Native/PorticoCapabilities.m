#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <AVFoundation/AVFoundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <AudioToolbox/AudioToolbox.h>
#import <UIKit/UIKit.h>
#import <sys/utsname.h>

/** Answers what only the system knows about this device right now: which HDR formats the panel
 * (or the television behind an Apple TV) accepts, which codecs the chip decodes in hardware, and
 * what the current audio output carries. The app turns the answers into the capability profile
 * its server plans delivery against. Everything here is a read: the audio session is never
 * activated, so asking cannot interrupt anyone's audio. */
@interface PorticoCapabilities : RCTEventEmitter <RCTBridgeModule> @end
@implementation PorticoCapabilities { BOOL _listening; }
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }
- (NSArray<NSString *> *)supportedEvents { return @[@"portico.capabilities"]; }

- (void)startObserving {
 _listening = YES;
 NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
 [center addObserver:self selector:@selector(changed) name:AVAudioSessionRouteChangeNotification object:nil];
 [center addObserver:self selector:@selector(changed) name:AVPlayerEligibleForHDRPlaybackDidChangeNotification object:nil];
 if (@available(iOS 15.0, tvOS 15.0, *)) {
  [center addObserver:self selector:@selector(changed) name:AVAudioSessionSpatialPlaybackCapabilitiesChangedNotification object:nil];
 }
}
- (void)stopObserving { _listening = NO; [NSNotificationCenter.defaultCenter removeObserver:self]; }
- (void)invalidate { [self stopObserving]; [super invalidate]; }
- (void)changed { if (_listening) [self sendEventWithName:@"portico.capabilities" body:@{}]; }

static dispatch_queue_t PorticoCapabilitiesProbeQueue(void) {
 static dispatch_queue_t queue;
 static dispatch_once_t once;
 dispatch_once(&once, ^{
  dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0);
  queue = dispatch_queue_create("tv.getportico.capabilities.probe", attr);
 });
 return queue;
}

/* Converter creation checks the decoder at each named rate. Runs exclusively on
 * PorticoCapabilitiesProbeQueue (off the main thread, C-7) and caches per channel count.
 * This is not a USB DAC rate ceiling: iOS exposes the current accepted output rate, not the
 * hardware's full rate list. */
- (NSArray *)audioDecoders:(NSInteger)outputChannels {
 NSInteger channels=MAX(1,MIN(8,outputChannels>0?outputChannels:2));
 static NSMutableDictionary *cache;static dispatch_once_t once;dispatch_once(&once,^{cache=[NSMutableDictionary new];});
 if(cache[@(channels)])return cache[@(channels)];
 NSArray *specs=@[@{@"codec":@"flac",@"containers":@[@"flac"],@"id":@(kAudioFormatFLAC)},@{@"codec":@"alac",@"containers":@[@"mp4"],@"id":@(kAudioFormatAppleLossless)},@{@"codec":@"aac",@"containers":@[@"mp4",@"adts"],@"id":@(kAudioFormatMPEG4AAC)},@{@"codec":@"mp3",@"containers":@[@"mp3"],@"id":@(kAudioFormatMPEGLayer3)},@{@"codec":@"pcm",@"containers":@[@"wav",@"aiff"],@"id":@(kAudioFormatLinearPCM)}];
 NSMutableArray *result=[NSMutableArray new];NSArray *candidates=@[@8000,@11025,@12000,@16000,@22050,@24000,@32000,@44100,@48000,@64000,@88200,@96000,@128000,@176400,@192000,@256000,@352800,@384000,@705600,@768000];
 for(NSDictionary *spec in specs){
  NSMutableArray *rates=[NSMutableArray new];NSInteger maxChannels=0;
  for(NSNumber *rate in candidates){
   AudioStreamBasicDescription input={0};input.mFormatID=[spec[@"id"] unsignedIntValue];input.mSampleRate=rate.doubleValue;input.mChannelsPerFrame=(UInt32)channels;
   if(input.mFormatID==kAudioFormatLinearPCM){input.mFormatFlags=kAudioFormatFlagIsSignedInteger|kAudioFormatFlagIsPacked;input.mBitsPerChannel=24;input.mBytesPerFrame=(UInt32)channels*3;input.mFramesPerPacket=1;input.mBytesPerPacket=input.mBytesPerFrame;}
   else {UInt32 size=sizeof(input);if(AudioFormatGetProperty(kAudioFormatProperty_FormatInfo,0,NULL,&size,&input)!=noErr)continue;}
   AudioStreamBasicDescription output={0};output.mFormatID=kAudioFormatLinearPCM;output.mSampleRate=rate.doubleValue;output.mChannelsPerFrame=(UInt32)channels;output.mFormatFlags=kAudioFormatFlagsNativeFloatPacked|kAudioFormatFlagIsNonInterleaved;output.mBitsPerChannel=32;output.mBytesPerFrame=4;output.mFramesPerPacket=1;output.mBytesPerPacket=4;
   AudioConverterRef converter=NULL;if(AudioConverterNew(&input,&output,&converter)==noErr&&converter){[rates addObject:rate];maxChannels=channels;AudioConverterDispose(converter);}
  }
  if(rates.count)[result addObject:@{@"codec":spec[@"codec"],@"containers":spec[@"containers"],@"sampleRates":rates,@"maxSampleRate":rates.lastObject,@"maxChannels":@(maxChannels),@"maxBitDepth":@24,@"via":@"AudioConverter+ExtAudioFile"}];
 }
 [result addObject:@{@"codec":@"opus",@"containers":@[@"ogg"],@"sampleRates":@[@48000],@"maxSampleRate":@48000,@"maxChannels":@(channels),@"maxBitDepth":@24,@"via":@"FFmpeg Opus raw-trim"}];
 cache[@(channels)]=[result copy];return result;
}

RCT_REMAP_METHOD(facts, factsWithResolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
 dispatch_async(dispatch_get_main_queue(), ^{
  struct utsname system; uname(&system);
  NSString *model = [NSString stringWithCString:system.machine encoding:NSUTF8StringEncoding] ?: @"";
#if TARGET_OS_SIMULATOR
  model = NSProcessInfo.processInfo.environment[@"SIMULATOR_MODEL_IDENTIFIER"] ?: model;
#endif
  NSString *osVersion = UIDevice.currentDevice.systemVersion ?: @"";
  NSString *deviceName = UIDevice.currentDevice.name ?: @"";
  NSString *appVersion = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"";
  // On Apple TV these follow the HDMI sink and the viewer's video settings.
  BOOL eligibleForHDR = AVPlayer.eligibleForHDRPlayback;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  AVPlayerHDRMode modes = AVPlayer.availableHDRModes;
#pragma clang diagnostic pop
#if TARGET_OS_TV
  // On Apple TV with Match Dynamic Range enabled and SDR menus, eligibleForHDRPlayback can be NO
  // until a mode switch; trust availableHDRModes for the attached HDMI sink.
  BOOL hdr10 = (modes & AVPlayerHDRModeHDR10) != 0;
  BOOL hlg = (modes & AVPlayerHDRModeHLG) != 0;
  BOOL dvDisplay = (modes & AVPlayerHDRModeDolbyVision) != 0;
#else
  BOOL hdr10 = eligibleForHDR && ((modes & AVPlayerHDRModeHDR10) != 0);
  BOOL hlg = eligibleForHDR && ((modes & AVPlayerHDRModeHLG) != 0);
  BOOL dvDisplay = eligibleForHDR && ((modes & AVPlayerHDRModeDolbyVision) != 0);
#endif
  UIScreen *screen = UIScreen.mainScreen;
  CGSize pixels = screen.nativeBounds.size;
  NSInteger maxFrameRate = screen.maximumFramesPerSecond;
  AVAudioSession *audio = AVAudioSession.sharedInstance;
  // C-1: configure Playback/MoviePlayback + multichannel support (without activating) before
  // reading currentRoute, isSpatialAudioEnabled, and channel counts on both iOS and tvOS.
  if (![audio.category isEqualToString:AVAudioSessionCategoryPlayback]) {
   NSError *categoryError = nil;
#if TARGET_OS_TV
   [audio setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback options:0 error:&categoryError];
#else
   if (@available(iOS 13.0, *)) [audio setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback routeSharingPolicy:AVAudioSessionRouteSharingPolicyLongFormVideo options:0 error:&categoryError];
   if (categoryError) { categoryError = nil; [audio setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback options:0 error:&categoryError]; }
#endif
  }
  if (@available(iOS 15.0, tvOS 15.0, *)) [audio setSupportsMultichannelContent:YES error:nil];
  AVAudioSessionPortDescription *port = audio.currentRoute.outputs.firstObject;
  BOOL spatial = NO;
  if (@available(iOS 15.0, tvOS 15.0, *)) spatial = port.isSpatialAudioEnabled;
  NSInteger maximumOutputChannels = audio.maximumOutputNumberOfChannels;
  NSInteger outputChannels = audio.outputNumberOfChannels;
  NSInteger maxOutputChannels = MAX(maximumOutputChannels, (NSInteger)port.channels.count);
  double currentOutputSampleRate = audio.sampleRate;
  NSString *route = [self route:port.portType];
  NSString *routeUID = port.UID ?: @"";

  // C-7: offload AudioConverterNew and VideoToolbox/MIME probes to the utility serial queue.
  dispatch_async(PorticoCapabilitiesProbeQueue(), ^{
   BOOL av1 = NO;
   if (@available(iOS 17.0, tvOS 17.0, *)) av1 = VTIsHardwareDecodeSupported(kCMVideoCodecType_AV1);
   BOOL hevc = VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC);
   BOOL dv = VTIsHardwareDecodeSupported(kCMVideoCodecType_DolbyVisionHEVC);
   BOOL p5 = dv && [AVURLAsset isPlayableExtendedMIMEType:@"video/mp4; codecs=\"dvh1.05.06\""];
   BOOL p8 = dv && [AVURLAsset isPlayableExtendedMIMEType:@"video/mp4; codecs=\"dvh1.08.06\""];
   BOOL eac3Playable = [AVURLAsset isPlayableExtendedMIMEType:@"audio/mp4; codecs=\"ec-3\""];
   BOOL joc = spatial && eac3Playable;
   BOOL hlsFmp4Mp3 = [AVURLAsset isPlayableExtendedMIMEType:@"audio/mp4; codecs=\"mp4a.6b\""];
   NSArray *decoders = [self audioDecoders:maximumOutputChannels];
   resolve(@{
    @"model": model,
    @"osVersion": osVersion,
    // APL-AUTH-06: the name the owner gave this device ("Living Room") for sign-in approvals, and
    // the app's own version. On iOS 16+ the system may answer a generic name; the app falls back.
    @"deviceName": deviceName,
    @"appVersion": appVersion,
    @"hardwareDecode": @{@"hevc": @(hevc), @"av1": @(av1), @"dolbyVision": @(dv)},
    @"hdrModes": @{@"hdr10": @(hdr10), @"hlg": @(hlg), @"dolbyVision": @(dvDisplay)},
    @"videoEligibility": @{@"dolbyVision5": @(p5), @"dolbyVision81": @(p8 && hdr10), @"dolbyVision84": @(p8 && hlg)},
    @"audioDecode": decoders,
    @"subtitleRendering": @[@"text", @"ass", @"pgs", @"vobsub", @"dvb"],
    @"eligibleForHDRPlayback": @(eligibleForHDR),
    @"screen": @{@"width": @(MAX(pixels.width, pixels.height)), @"height": @(MIN(pixels.width, pixels.height)), @"maxFrameRate": @(maxFrameRate)},
    @"audio": @{@"maxOutputChannels": @(maxOutputChannels), @"route": route, @"spatial": @(spatial), @"spatialAudioAvailable": @(spatial), @"currentOutputSampleRate": @(currentOutputSampleRate), @"outputNumberOfChannels": @(outputChannels), @"maximumOutputNumberOfChannels": @(maximumOutputChannels), @"routeUID": routeUID, @"eac3JocEligible": @(joc), @"hlsFmp4Mp3": @(hlsFmp4Mp3)},
   });
  });
 });
}

/** The port type as one of the words the profile uses. */
- (NSString *)route:(AVAudioSessionPort)port {
 if (!port) return @"";
 if ([port isEqualToString:AVAudioSessionPortHDMI]) return @"hdmi";
 if ([port isEqualToString:AVAudioSessionPortAirPlay]) return @"airplay";
 if ([port isEqualToString:AVAudioSessionPortBluetoothA2DP] || [port isEqualToString:AVAudioSessionPortBluetoothLE] || [port isEqualToString:AVAudioSessionPortBluetoothHFP]) return @"bluetooth";
 if ([port isEqualToString:AVAudioSessionPortHeadphones]) return @"headphones";
 if ([port isEqualToString:AVAudioSessionPortUSBAudio]) return @"usb";
 if ([port isEqualToString:AVAudioSessionPortBuiltInSpeaker] || [port isEqualToString:AVAudioSessionPortBuiltInReceiver]) return @"speaker";
 return @"other";
}
@end
