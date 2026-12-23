import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {NativeExternalPresentation} from '../src-next/platform/playback/runtime-external.ts';
import {deviceCapabilityDocument} from '../src-next/platform/playback/capability-document.ios.ts';
import {capabilityDocumentProblem} from '../../../packages/client-core/src/client-profile.ts';

const read = (rel: string) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

test('terminal PiP stopped clears active auto-PiP and explicit PiP even when externalPresentationBinding is temporarily null', () => {
  const lease = 'lease-1';
  const binding = {lease, intentId: 1, sessionId: 'sess-1', generation: 2, itemId: 'item-1'};
  let externalBinding: typeof binding | null = binding;
  let published = 0;
  const host: any = {
    pictureInPictureControls: true,
    autoPictureInPicture: () => true,
    isRetired: () => false,
    active: () => true,
    matches: () => true,
    startEpoch: () => 1,
    lease: () => lease,
    currentSession: () => undefined,
    subtitles: () => undefined,
    snapshot: () => ({externalPresentationBinding: externalBinding}),
    subscribe: () => () => {},
    publish: () => {published++;},
  };
  const ext = new NativeExternalPresentation(host);
  ext.acceptFact({externalPresentationBinding: binding}, binding);
  // 1. Auto-PiP starts (requestId: 0)
  assert.equal(ext.admitPictureInPicture({lease, requestId: 0, binding, state: 'started'}), true);
  assert.equal(ext.snapshotFields({intentId: 1, itemId: 'item-1', phase: 'ready'} as any, {sessionId: 'sess-1', generation: 2} as any, binding).pictureInPicture?.active, true);
  // 2. While seeking/replanning/restoring, externalPresentationBinding transiently drops to null
  externalBinding = null;
  assert.equal(ext.admitPictureInPicture({lease, requestId: 0, binding, state: 'stopped'}), true, 'terminal stopped must still clear active auto-PiP');
  const after = ext.snapshotFields({intentId: 1, itemId: 'item-1', phase: 'ready'} as any, {sessionId: 'sess-1', generation: 2} as any, binding);
  assert.equal(after.pictureInPicture?.active, false);
  assert.equal(after.pictureInPicture?.state, 'stopped');
  assert.ok(published >= 2);
});

test('Apple capability document honors spatial channel headroom, H.264 levels, pre-A11 limits, and probed HLS fMP4 MP3', () => {
  const spatialPhone = deviceCapabilityDocument({
    appVersion: '0.1.0',
    device: {television: false, pad: false, osVersion: '18.4'},
    native: {
      model: 'iPhone17,2',
      osVersion: '18.4',
      hardwareDecode: {hevc: true, av1: true, dolbyVision: true},
      hdrModes: {hdr10: true, hlg: true, dolbyVision: true},
      eligibleForHDRPlayback: true,
      screen: {width: 2868, height: 1320, maxFrameRate: 120},
      audio: {maxOutputChannels: 2, maximumOutputNumberOfChannels: 2, route: 'bluetooth', spatial: true, eac3JocEligible: true, hlsFmp4Mp3: false} as any,
    } as any,
  });
  assert.equal(capabilityDocumentProblem(spatialPhone), null);
  assert.equal(spatialPhone.audioOutput?.maxChannels, 6, 'spatial audio route avoids stereo conversion clamp');
  const h264 = spatialPhone.engines.native.video!.find(v => v.codec === 'h264')!;
  assert.equal(h264.maxLevel, 51, 'modern Apple device declares H.264 level 5.1');
  const fmp4 = spatialPhone.engines.native.transports!.find(t => t.transport === 'hls_fmp4')!;
  assert.equal(fmp4.audio!.includes('mp3'), false, 'unverified MP3 excluded from hls_fmp4');

  // forceStereo override still keeps 2 channels.
  const forcedStereo = deviceCapabilityDocument({
    appVersion: '0.1.0',
    overrides: {forceStereo: true},
    device: {television: false, pad: false, osVersion: '18.4'},
    native: {
      model: 'iPhone17,2',
      audio: {maxOutputChannels: 2, maximumOutputNumberOfChannels: 2, route: 'bluetooth', spatial: true, eac3JocEligible: true},
    } as any,
  });
  assert.equal(forcedStereo.audioOutput?.maxChannels, 2);

  // Apple TV HD (AppleTV5,3) gets level 42; pre-A11 iPhone gets 4K30 operating-point limits.
  const atvHd = deviceCapabilityDocument({
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '18.0'},
    native: {model: 'AppleTV5,3', hardwareDecode: {hevc: false, av1: false, dolbyVision: false}} as any,
  });
  assert.equal(atvHd.engines.native.video!.find(v => v.codec === 'h264')!.maxLevel, 42);

  const preA11 = deviceCapabilityDocument({
    appVersion: '0.1.0',
    device: {television: false, pad: false, osVersion: '16.7'},
    native: {model: 'iPhone9,3', hardwareDecode: {hevc: true, av1: false, dolbyVision: false}} as any,
  });
  assert.equal(capabilityDocumentProblem(preA11), null);
  assert.deepEqual(preA11.engines.native.video!.find(v => v.codec === 'hevc')!.limits, [
    {maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60},
    {maxWidth: 3840, maxHeight: 2160, maxFrameRate: 30},
  ]);
});

test('native Obj-C playback invariants', () => {
  const controllerH = read('Native/PorticoPlaybackController.h');
  const controllerM = read('Native/PorticoPlaybackController.m');
  const viewM = read('Native/PorticoPlayerView.m');
  const subM = read('Native/PorticoSubtitleSelection.m');
  const overlayM = read('Native/PorticoSubtitleOverlay.m');
  const audioM = read('Native/PorticoAudioProcessing.m');
  const capsM = read('Native/PorticoCapabilities.m');
  const moduleM = read('Native/PorticoPlaybackModule.m');
  const optionsTs = read('src-next/platform/playback/runtime-options.ts');

  // No forced stopPictureInPicture in applicationDidBecomeActive, no direct [player play] in view.
  assert.doesNotMatch(viewM, /applicationDidBecomeActive/);
  assert.doesNotMatch(viewM, /\[_controller\.player play\]/);
  assert.match(controllerH, /typedef NS_ENUM\(NSInteger, PorticoPiPState\)/);
  assert.match(viewM, /pictureInPictureControllerWillStopPictureInPicture:/);
  assert.match(viewM, /_pendingPiPRestoreCompletion/);
  assert.match(viewM, /_controller\.pipState==PorticoPiPStateIdle/);

  // Interruptions, media-service resets, display criteria and the audio session.
  assert.match(controllerM, /PorticoTimeControlStatusContext/);
  assert.match(controllerM, /AVAudioSessionInterruptionTypeEnded/);
  assert.match(controllerM, /AVAudioSessionInterruptionOptionShouldResume/);
  assert.match(controllerM, /AVAudioSessionMediaServicesWereResetNotification/);
  assert.doesNotMatch(viewM, /avDisplayManager\.preferredDisplayCriteria=nil/);
  assert.match(viewM, /\[_controller clearOwnedDisplayCriteria\]/);
  // One coordinator owns the audio session, so music and video never end each other's.
  assert.match(controllerM, /activateVideoForOwner:self error:&activeError/);
  assert.match(audioM, /setActive:YES error:error\]/);

  // Strict trackID == streamIndex + 1 with read-back verification, no raw fallback.
  assert.doesNotMatch(controllerM, /trackID==streamIndex\)/);
  assert.match(controllerM, /NSInteger expectedTrackID=streamIndex\+1;/);
  assert.match(controllerM, /selectedMediaOptionInMediaSelectionGroup:group/);
  assert.match(moduleM, /@"audioTrackSwitching":@YES/);
  assert.match(moduleM, /@"pictureInPicture":@\(\(BOOL\)!TARGET_OS_TV\)/);

  // Inline text always via Portico overlay with height-based sizing; PiP uses AVTextStyleRule; auto-selection disabled.
  assert.match(controllerM, /_player\.appliesMediaSelectionCriteriaAutomatically=NO;/);
  assert.match(subM, /kCMTextMarkupAttribute_BaseFontSizePercentageRelativeToVideoHeight/);
  assert.match(subM, /if\(self->_pipActive&&/);
  assert.match(viewM, /video\.size\.height\*0\.05/);
  assert.match(overlayM, /baseSize:18/);
  assert.match(optionsTs, /origin: resource\?\.origin \?\? 'sidecar'/);
  assert.match(optionsTs, /origin: offered\?\.source === 'embedded' \? 'embedded' : 'sidecar'/);

  // Multichannel setup on iOS+tvOS and off-main-thread probe queue.
  assert.match(capsM, /PorticoCapabilitiesProbeQueue/);
  assert.match(capsM, /if \(@available\(iOS 15\.0, tvOS 15\.0, \*\)\) \[audio setSupportsMultichannelContent:YES error:nil\];/);

  // Canonical language normalization, transient decoder guard, PiP Idle reconciliation, setForeground deferral.
  const failuresH = read('Native/PorticoPlaybackFailures.h');
  const systemMediaM = read('Native/PorticoSystemMedia.m');
  const connectionsTs = read('src-next/platform/server-connections.ts');
  assert.match(controllerM, /canonicalLanguageIdentifierFromString:/);
  assert.match(controllerM, /PorticoErrorIsTransientDecoder\(top\)/);
  assert.match(controllerM, /else if\(state==PorticoPiPStateIdle\)/);
  assert.match(failuresH, /if\(!interrupted&&!transientDecoder\)/);
  assert.match(failuresH, /error\.code==-11850\)delivery=YES;/);
  assert.match(connectionsTs, /if \(previous !== 'active' && playbackForegroundGuard\?\.\(\)\)/);

  // tvOS SDK availability: AVAudioSessionInterruptionReasonKey is unavailable on tvOS.
  // The one place that reads it guards it, and every interruption handler asks that place.
  assert.match(audioM, /#if !TARGET_OS_TV[\s\S]*?AVAudioSessionInterruptionReasonKey[\s\S]*?#endif/);
  for (const src of [controllerM, systemMediaM, read('Native/PorticoListeningOwner.m')]) {
    assert.match(src, /interruptionWasSuspended:/);
    assert.doesNotMatch(src, /AVAudioSessionInterruptionReasonKey/);
    assert.doesNotMatch(src, /@available\(iOS 14\.5,\s*tvOS 14\.5/);
  }

  // CoreMedia media-file response timeout codes (-12889, -12888)
  // classify as transient network weather rather than 7-day source_not_supported.
  assert.match(failuresH, /PorticoCoreMediaErrorIsNetworkTimeout\(NSInteger code\)/);
  assert.match(failuresH, /code==-12889/);
  assert.match(failuresH, /code==-12888/);
  assert.match(failuresH, /PorticoCoreMediaErrorIsNetworkTimeout\(error\.code\)\)network=YES;/);
  assert.match(failuresH, /PorticoCoreMediaErrorIsNetworkTimeout\(logStatusCode\)\)/);

  // FirstFrame emission covers already-ready AVPlayerLayer (attachLayer / recoverPresentation /
  // didMoveToWindow), binding updates, itemReady, and advancing video playback progress.
  assert.match(controllerH, /displayNotReadyForLease:\(NSString \*\)lease;/);
  assert.match(controllerM, /BOOL _firstFrameEmitted;BOOL _displayReady;/);
  assert.match(controllerM, /- \(void\)emitFirstFrameIfReady/);
  assert.match(controllerM, /if\(advancedProgress&&!_firstFrameEmitted\)\[self emitFirstFrameIfReady\];/);
  assert.match(viewM, /if\(valid&&_layer\.readyForDisplay\)\[_controller displayReadyForLease:_lease\];/);
  assert.match(viewM, /if\(next\.readyForDisplay\)\[_controller displayReadyForLease:_lease\];/);
  assert.match(viewM, /displayNotReadyForLease:_lease/);
});

test('in-watch episode switch transitions in-place without unmounting Watch and preserves show title seed', async () => {
  const {startItemPlayback} = await import('../src-next/platform/playback/runtime-start.ts');
  const titleViewSrc = read('src-next/kit/player/TitleScreenView.tsx');
  const titleCtrlSrc = read('src-next/screens/watch/title-controller.ts');
  const runtimeSrc = read('src-next/platform/playback/runtime.ts');

  // Heading uses show.name before workspace loads, preventing episode-title flash.
  assert.match(titleViewSrc, /snapshot\.entry\.kind === 'episode' \? snapshot\.entry\.show\?\.name/);
  assert.match(titleCtrlSrc, /const seededEntry = showSeed \? \{\.\.\.entry, show: showSeed\} : entry;/);
  // Replacing a live session defers clobbering entry/options until adoption so fence() stays live.
  assert.match(runtimeSrc, /private pendingOfferedStart\?:/);
  assert.match(runtimeSrc, /if \(replacingLive\)/);

  // In-queue episode switch inside expanded Watch calls playEntry directly without queue.cancel().
  let cancelCalls = 0;
  let playEntryArgs: unknown[] | undefined;
  let seededEntry: unknown;
  const activeFence = {
    kind: 'queue' as const,
    playback: {scope: {serverId: 's1', viewerId: 'p1', controllerId: 'v1', controllerEpoch: 'v1', commandLaneId: 'v1'}, run: 1},
    sessionId: 'sess-e2',
    itemId: 'ep-2',
    sourceId: 'ver-2',
    entryId: 'qe-2',
    generation: 1,
  };
  const host: any = {
    api: {getRouteSnapshot: () => null, getRouteConnection: () => null, getCertificateSessionEpoch: () => 0, subscribeRoute: () => () => {}},
    bound: {serverId: 's1', accountId: 'a1', profileId: 'p1', epoch: 1},
    playback: {getSnapshot: () => ({phase: 'ready', itemId: 'ep-2'}), pause: () => {}},
    queue: {
      cancel: async () => {cancelCalls++;},
      getSnapshot: () => ({
        view: {
          queue: {id: 'q-1', revision: 'rev-1'},
          items: [
            {entryId: 'qe-1', itemId: 'ep-1', kind: 'episode', title: 'Pilot'},
            {entryId: 'qe-2', itemId: 'ep-2', kind: 'episode', title: 'Episode 2'},
          ],
        },
      }),
      playEntry: async (...args: unknown[]) => {playEntryArgs = args;},
    },
    dock: {getSnapshot: () => ({local: {expanded: true, kind: 'video', fence: activeFence}})},
    optionsClient: {options: async () => {throw new Error('should not refetch options for in-queue jump');}},
    session: () => undefined,
    capabilitiesReady: async () => {},
    subscribe: () => () => {},
    subscribeAuthority: () => () => {},
    connect: () => {},
    active: () => true,
    currentAuthority: () => true,
    isRetired: () => false,
    hasSnapshot: () => true,
    startEpoch: () => 1,
    startContext: () => undefined,
    startOperationCurrent: () => true,
    beginOperation: () => 1,
    nextVersionMenuEpoch: () => 1,
    versionMenuEpoch: () => 1,
    setStartController: () => {},
    selectionScope: (signal: AbortSignal) => ({signal, close: () => {}}),
    request: async () => ({}),
    beginStarting: () => ({stopWith: () => {}, accepted: () => {}, end: () => {}}),
    retryStart: async () => {},
    setInitialPresentation: () => {},
    getInitialPresentation: () => undefined,
    setServerCapabilities: () => {},
    remember: () => {},
    seedEntry: (entry: unknown) => {seededEntry = entry;},
    prepareOfferedStart: () => {},
    finishOfferedStart: () => {},
    snapshotFence: () => activeFence,
    fence: () => activeFence,
    currentSession: () => undefined,
    stop: async () => {},
    publish: () => {},
  };

  const ep1: any = {
    id: 'ep-1',
    libraryId: 'lib-tv',
    kind: 'episode',
    title: 'I Accidentally Vaporize My Pre-Algebra Teacher',
    show: {id: 'show-percy', name: 'Percy Jackson and the Olympians'},
    playback: {itemId: 'ep-1'},
  };
  await startItemPlayback(host, {entry: ep1, target: {itemId: 'ep-1'}});
  assert.equal(cancelCalls, 0, 'in-queue episode switch must NOT cancel the active queue');
  assert.deepEqual(playEntryArgs, ['q-1', 'qe-1', 'rev-1', undefined]);
  assert.equal((seededEntry as any)?.show?.name, 'Percy Jackson and the Olympians');
});
