import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '@i18n';
import {queueScope, playbackFence, sameFence, type QueuePlaybackFence} from '../../packages/player-core/src/index.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {all, createRenderer, tree} from './helpers/interaction-harness.mjs';

const css = {default: new Proxy({}, {get: (_target, key) => String(key)})};
const scope = queueScope({serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'});
const fence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 'session', itemId: 'movie', sourceId: 'source', entryId: 'entry', generation: 1});

function finishedSnapshot(): any {
  return {
    authority: {...scope, epoch: 1, viewerFence: 'vf'}, sequence: 1, disposed: false, fence, nativeVideoSurfaceActive: false,
    playback: {playbackRun: 1, intentId: 'i1', phase: 'ended', intent: 'paused'},
    dock: {local: {kind: 'video', fence, expanded: true}},
    presentations: [], queueView: {next: {available: false}}, session: undefined, options: undefined, offers: undefined,
    presentation: {
      fence, subject: {kind: 'video', item: {id: 'movie', kind: 'movie', title: 'Timecode AV1 1080p'}},
      kind: 'video', durationSeconds: 600, positionSeconds: 600, playing: false, expanded: true, finished: true,
      controls: ['replay'], volume: 1, muted: false, rate: 1, policy: null,
    },
  };
}

test('WatchScreen end card uses Portico standard ambient backdrop base layer and layers media artwork + veil only when available', async () => {
  const oldWindow = globalThis.window;
  const h = createRenderer();
  globalThis.window = {
    innerWidth: 1440, innerHeight: 810,
    addEventListener() {}, removeEventListener() {},
  } as unknown as Window & typeof globalThis;
  try {
    const watchMod = await componentModule(new URL('../src/screens/watch/WatchScreen.tsx', import.meta.url), {
      react: h.react, '@i18n': {defaultI18n},
      '../../../../packages/player-core/src/index.ts': {sameFence},
      '../../kit/Icon': {Icon: 'Icon'}, '../../kit/artwork': {Artwork: 'Artwork'}, '../../kit/controls': {Button: 'Button'},
      '../../kit/frames': {PlayerChromeFrame: 'PlayerChromeFrame'}, '../../kit/player': {PlayerControl: 'PlayerControl', PlayerPill: 'PlayerPill', PlayerTitle: 'PlayerTitle', PlayerVolume: 'PlayerVolume'},
      '../../kit/overlays': {Menu: 'Menu', PanelPresence: 'PanelPresence', useLeavingPresence: (v: unknown) => ({shown: v, leaving: false})},
      '../../kit/states': {KeyboardShortcuts: 'KeyboardShortcuts'}, '../../kit/media': {LossNotice: 'LossNotice', SeekLine: 'SeekLine'},
      './ChaptersDrawer': {WatchChaptersDrawer: 'WatchChaptersDrawer'},
      './model': await import('../src/screens/watch/model.ts'),
      './screen-state': await import('../src/screens/watch/screen-state.ts'),
      './video-controls-focus': await import('../src/screens/watch/video-controls-focus.ts'),
      '../../kit/overlays/shared': {useReducedMotion: () => false}, './watch.module.css': css,
      '../../kit/states/PlaybackWaiting': {PlaybackWaiting: 'PlaybackWaiting', playbackWaiting: () => ({})},
      '../../shell/playback-model': {fenceKey: () => 'k'},
      '../../kit/states/PlaybackFailure': {PlaybackFailure: 'PlaybackFailure'},
      './ScrubPreview': {ScrubPreview: 'ScrubPreview'}, './preview': {watchPreviewFrame: () => null},
      '../../kit/theme': {useCoarsePointer: () => false}, './picture': {WatchPictureInput: class { cancel() {} }},
      './queue-neighbours': {watchQueueNeighbours: () => ({})}, './dock-panel-opening': {WatchDockPanelOpening: class {}},
      '../../kit/player/EndCard': {PlayerEndCard: 'PlayerEndCard'}, '../../kit/player/PlayerLive': {PlayerLive: 'PlayerLive'},
      '../../kit/player/LivePage': {LivePage: 'LivePage'}, './prompt-focus': {WatchPromptFocus: {Provider: 'Provider'}},
      './buffered-ranges': {bufferedSegments: () => []},
    });
    const snap = finishedSnapshot();
    const binding: any = {
      runtime: {getSnapshot: () => snap, bufferedRanges: () => [], speedChoices: () => [1], canStepFrame: () => false},
      artwork: {foreground: () => undefined}, environment: defaultI18n, skips: {back: 10, forward: 30},
      reportError(e: unknown) { throw e; },
    };

    // 1. No media backdrop -> portico-cover base layer renders, no endAmbient or endVeil.
    const noArtSurfaces: any = {
      available: [], render: () => null,
      end: {title: 'Timecode AV1 1080p', related: [], back() {}, openRelated() {}},
    };
    const withoutArt = tree(h.render(() => watchMod.WatchScreen({binding, snapshot: snap, expanded: true, onCollapse() {}, surfaceSlotRef: {current: null}, surfaces: noArtSurfaces})));
    assert.ok(withoutArt.some((n: any) => typeof n.props?.className === 'string' && n.props.className.includes('portico-cover') && n.props.className.includes('endCover')), 'renders standard ambient portico-cover base layer');
    assert.equal(withoutArt.some((n: any) => n.props?.className === 'endAmbient'), false, 'omits endAmbient when item has no backdrop');
    assert.equal(withoutArt.some((n: any) => n.props?.className === 'endVeil'), false, 'omits dark endVeil when item has no backdrop');

    // 2. With media backdrop -> portico-cover base layer + endAmbient (shimmer=false) + endVeil; falls back cleanly on image error.
    const backdrop = {key: 'bd-1', scheduler: {}, retain: () => () => {}};
    const withArtSurfaces: any = {
      available: [], render: () => null,
      end: {title: 'Arrival', backdrop, related: [], back() {}, openRelated() {}},
    };
    const withArt = tree(h.render(() => watchMod.WatchScreen({binding, snapshot: snap, expanded: true, onCollapse() {}, surfaceSlotRef: {current: null}, surfaces: withArtSurfaces})));
    assert.ok(withArt.some((n: any) => typeof n.props?.className === 'string' && n.props.className.includes('portico-cover') && n.props.className.includes('endCover')));
    assert.ok(withArt.some((n: any) => n.props?.className === 'endAmbient'), 'layers endAmbient when media artwork exists');
    assert.ok(withArt.some((n: any) => n.props?.className === 'endVeil'), 'layers endVeil for readability over media artwork');
    const artwork = all(withArt, 'Artwork')[0]!;
    assert.equal(artwork.props.source, backdrop);
    assert.equal(artwork.props.shimmer, false);
    artwork.props.onError();
    const afterError = tree(h.render(() => watchMod.WatchScreen({binding, snapshot: snap, expanded: true, onCollapse() {}, surfaceSlotRef: {current: null}, surfaces: withArtSurfaces})));
    assert.equal(afterError.some((n: any) => n.props?.className === 'endAmbient'), false, 'removes endAmbient after load error');
    assert.equal(afterError.some((n: any) => n.props?.className === 'endVeil'), false, 'removes endVeil after load error so ambient base layer shows');
    h.dispose();
  } finally {
    globalThis.window = oldWindow;
  }
});
