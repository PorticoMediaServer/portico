#import <AVFoundation/AVFoundation.h>
#import <MediaPlayer/MediaPlayer.h>

/** The two things in the app that can be heard: a video, or music and audiobooks. */
typedef NS_ENUM(NSInteger, PorticoAudioSurface) {
 PorticoAudioSurfaceNone = 0,
 PorticoAudioSurfaceVideo,
 PorticoAudioSurfaceMusic
};

/** The address of a picture the server stores, `/v1/images/{hash}`: 16 to 64 lower-case hex digits, so
 * it can name nothing else on the server and cannot lead the viewer's bearer to another origin. */
static inline BOOL PorticoStoredPicture(id value) {
 return [value isKindOfClass:NSString.class]&&[value rangeOfString:@"\\A/v1/images/[a-f0-9]{16,64}\\z" options:NSRegularExpressionSearch].location!=NSNotFound;
}

/** Posted on the main queue when music or an audiobook takes, or gives up, the system's surfaces. */
FOUNDATION_EXPORT NSNotificationName const PorticoAudioSurfaceChanged;

/**
 * Everything the process has only one of: the audio session, the remote command centre and Now
 * Playing. The video and listening engines overlap for a moment at every hand-over, so neither may
 * change these on its own: a late clean-up from one would silence, or erase the controls of, the
 * other. Main queue only. Implemented in PorticoAudioProcessing.m.
 */
@interface PorticoAudioSurfaceCoordinator : NSObject
@property(class,nonatomic,readonly) PorticoAudioSurfaceCoordinator *shared;
/** A listening owner exists, whether or not it is playing. */
@property(nonatomic,readonly) BOOL musicActive;
/** Rises whenever the session was handed to another surface or given back, so a renderer knows that
 * the rate and channels it asked for no longer stand. */
@property(nonatomic,readonly) NSUInteger sessionEpoch;

/** iOS suspended the app and says so later. Nothing interrupted the sound, and nothing will resume it. */
+ (BOOL)interruptionWasSuspended:(NSNotification *)note;

#pragma mark Audio session
/** Another video is about to open: the session the last one is about to give back is kept. */
- (void)videoWillStart;
/** Movie playback, long-form video where the platform has it, and an active session. */
- (BOOL)activateVideoForOwner:(id)owner error:(NSError **)error;
/** Ignored while a different owner has the video session: a player being torn down never ends a newer one's. */
- (void)videoEndedForOwner:(id)owner;
/** Music takes the surfaces and asks for the long-form audio policy. */
- (BOOL)beginMusic:(NSError **)error;
/** The category alone, for a rate change that has just deactivated the session. */
- (BOOL)applyMusicCategory:(NSError **)error;
- (BOOL)activateMusic:(NSError **)error;
- (void)musicEnded;
/** Marks the start of a deliberate session change, whose own route notifications are not news. */
- (void)willChangeSession;
- (BOOL)routeChangeIsOwn:(NSNotification *)note;

#pragma mark Remote commands
- (void)addCommand:(MPRemoteCommand *)command surface:(PorticoAudioSurface)surface handler:(MPRemoteCommandHandlerStatus (^)(MPRemoteCommandEvent *event))handler NS_SWIFT_NAME(addCommand(_:surface:handler:));
/** This surface does not offer the command. It stays enabled while another surface does. */
- (void)omitCommand:(MPRemoteCommand *)command;
- (BOOL)hasCommandsForSurface:(PorticoAudioSurface)surface;
- (void)removeCommandsForSurface:(PorticoAudioSurface)surface NS_SWIFT_NAME(removeCommands(for:));

#pragma mark Now Playing
- (void)publishNowPlaying:(NSDictionary<NSString *, id> *)info surface:(PorticoAudioSurface)surface NS_SWIFT_NAME(publishNowPlaying(_:surface:));
/** Clears only what this surface published last. */
- (void)clearNowPlayingForSurface:(PorticoAudioSurface)surface NS_SWIFT_NAME(clearNowPlaying(for:));
@end
