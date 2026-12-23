import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '@i18n';
import {queueScope, playbackFence, sameFence, type QueuePlaybackFence} from '../../packages/player-core/src/index.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {all, createRenderer, one, tree} from './helpers/interaction-harness.mjs';

const css = {default: new Proxy({}, {get: (_target, key) => String(key)})};
const scope = queueScope({serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'});
const fence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 'session', itemId: 'movie', sourceId: 'source', entryId: 'entry', generation: 1});

function snapshot(playback: Record<string, unknown>, finished = false): any {
  return {
    authority: {...scope, epoch: 1, viewerFence: 'vf'}, sequence: 1, disposed: false, fence, nativeVideoSurfaceActive: false,
    playback: {playbackRun: 1, intentId: 'i1', phase: 'playing', intent: 'playing', ...playback},
    dock: {local: {kind: 'video', fence, expanded: true}},
    presentations: [], queueView: {next: {available: finished}}, session: undefined, options: undefined, offers: undefined,
    presentation: {
      fence, subject: {kind: 'video', item: {id: 'movie', kind: 'movie', title: 'A film'}},
      kind: 'video', durationSeconds: 600, positionSeconds: finished ? 600 : 10, playing: !finished, expanded: true, finished,
      controls: ['replay'], volume: 1, muted: false, rate: 1, policy: null,
    },
  };
}

type Key = {key: string; defaultPrevented: boolean; preventDefault(): void; target: unknown};
/** Renders the real WatchScreen with inert parts, and gives the test its window key presses. */
async function screen(width: number, height: number, surfaces: any) {
  const keys = new Set<(event: Key) => void>(), collapsed = {count: 0}, commands: any[] = [], oldWindow = globalThis.window;
  globalThis.window = {
    innerWidth: width, innerHeight: height,
    addEventListener(name: string, run: (event: Key) => void) { if (name === 'keydown') keys.add(run); },
    removeEventListener(_name: string, run: (event: Key) => void) { keys.delete(run); },
    setTimeout: () => 0, clearTimeout() {},
  } as unknown as Window & typeof globalThis;
  const h = createRenderer();
  const module = await componentModule(new URL('../src/screens/watch/WatchScreen.tsx', import.meta.url), {
    react: h.react, '@i18n': {defaultI18n},
    '../../../../packages/player-core/src/index.ts': {sameFence},
    '../../kit/Icon': {Icon: 'Icon'}, '../../kit/artwork': {Artwork: 'Artwork'}, '../../kit/controls': {Button: 'Button'},
    '../../kit/frames': {PlayerChromeFrame: 'PlayerChromeFrame'}, '../../kit/player': {PlayerControl: 'PlayerControl', PlayerPill: 'PlayerPill', PlayerTitle: 'PlayerTitle', PlayerVolume: 'PlayerVolume'},
    '../../kit/overlays': {Menu: 'Menu', PanelPresence: 'PanelPresence', useLeavingPresence: (shown: unknown) => ({shown, leaving: false})},
    '../../kit/states': {KeyboardShortcuts: 'KeyboardShortcuts'}, '../../kit/media': {LossNotice: 'LossNotice', SeekLine: 'SeekLine'},
    './ChaptersDrawer': {WatchChaptersDrawer: 'WatchChaptersDrawer'},
    './model': await import('../src/screens/watch/model.ts'),
    './screen-state': await import('../src/screens/watch/screen-state.ts'),
    './video-controls-focus': {requestVideoControlsFocus() {}, revealVideoControlsOnTab: () => false, watchShortcutTarget: () => false},
    '../../kit/overlays/shared': {useReducedMotion: () => false}, './watch.module.css': css,
    '../../kit/states/PlaybackWaiting': {PlaybackWaiting: 'PlaybackWaiting', playbackWaiting: () => ({})},
    '../../shell/playback-model': {fenceKey: () => 'one-playback'},
    '../../kit/states/PlaybackFailure': {PlaybackFailure: 'PlaybackFailure'},
    './ScrubPreview': {ScrubPreview: 'ScrubPreview'}, './preview': {watchPreviewFrame: () => null},
    '../../kit/theme': {useCoarsePointer: () => false}, './picture': {WatchPictureInput: class { cancel() {} }},
    './queue-neighbours': {watchQueueNeighbours: () => ({})}, './dock-panel-opening': {WatchDockPanelOpening: class {}},
    '../../kit/player/EndCard': {PlayerEndCard: 'PlayerEndCard'}, '../../kit/player/PlayerLive': {PlayerLive: 'PlayerLive'},
    '../../kit/player/LivePage': {LivePage: 'LivePage'}, './prompt-focus': {WatchPromptFocus: {Provider: 'Provider'}},
    './buffered-ranges': {bufferedSegments: () => []},
  });
  let current: any;
  const binding: any = {
    runtime: {getSnapshot: () => current, bufferedRanges: () => [], speedChoices: () => [1], canStepFrame: () => false, canRetryFailure: () => true,
      onAction: async (command: unknown) => { commands.push(command); }},
    artwork: {foreground: () => undefined}, environment: defaultI18n, skips: {back: 10, forward: 30},
    reportError(error: unknown) { throw error; },
  };
  const surfaceSlotRef = {current: null}, onCollapse = () => { collapsed.count++; };
  return {
    collapsed, commands,
    render(next: any) { current = next; return tree(h.render(() => module.WatchScreen({binding, snapshot: next, expanded: true, onCollapse, surfaceSlotRef, surfaces}))); },
    press(key: string) {
      const event: Key = {key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, target: null};
      for (const run of [...keys]) run(event);
      return event;
    },
    close() { h.dispose(); globalThis.window = oldWindow; },
  };
}
const failed = {phase: 'error', error: {code: 'media_error', message: ''}};

test('the failure panel and the waiting mark never share a key, so an old error leaves when its video recovers', async () => {
  const view = await screen(1440, 810, {available: [], render: () => null});
  try {
    const broken = view.render(snapshot(failed));
    const failure = one(broken, 'PlaybackFailure'), waiting = one(broken, 'PlaybackWaiting');
    assert.ok(failure.props.key && waiting.props.key);
    assert.notEqual(failure.props.key, waiting.props.key, 'siblings with one key are duplicated or left behind by React');
    assert.equal(all(view.render(snapshot({})), 'PlaybackFailure').length, 0);
  } finally { view.close(); }
});

test('a playback another tab took offers Resume; any other failure keeps its own action', async () => {
  const view = await screen(1440, 810, {available: [], render: () => null});
  try {
    assert.equal(one(view.render(snapshot({...failed, ended: {reason: 'replaced'}})), 'PlaybackFailure').props.retryLabel, defaultI18n.t('next.dock.resume'));
    assert.equal(one(view.render(snapshot(failed)), 'PlaybackFailure').props.retryLabel, undefined);
  } finally { view.close(); }
});

test('Close on a failed playback ends it at every size, so a phone, which has no other way out, is never held', async () => {
  for (const [width, height] of [[390, 844], [844, 390], [1440, 810]] as const) for (const ended of [undefined, {reason: 'replaced'}, {reason: 'terminated'}]) {
    const view = await screen(width, height, {available: [], render: () => null});
    try {
      one(view.render(snapshot({...failed, ended})), 'PlaybackFailure').props.onClose();
      await Promise.resolve();
      assert.deepEqual(view.commands.map(command => [command.kind, command.fence]), [['stop', fence]]);
    } finally { view.close(); }
  }
});

test('Escape closes the Subtitles & audio panel first, and the player only on the next press', async () => {
  const view = await screen(1440, 810, {available: ['subtitles-audio'], render: ({panel}: {panel: string}) => ({type: 'OpenPanel', props: {panel}})});
  try {
    const playing = snapshot({}), chrome = one(view.render(playing), 'PlayerChromeFrame');
    const open = tree(chrome.props.trailing).find((node: any) => node.type === 'PlayerControl' && node.props.label === defaultI18n.t('next.dock.subtitlesAudio')) as any;
    open.props.onPress(null);
    assert.equal(all(view.render(playing), 'OpenPanel').length, 1);
    assert.equal(view.press('Escape').defaultPrevented, true);
    assert.equal(all(view.render(playing), 'OpenPanel').length, 0);
    assert.equal(view.collapsed.count, 0, 'the video keeps playing full size');
    view.press('Escape');
    assert.equal(view.collapsed.count, 1);
  } finally { view.close(); }
});

test('an upright phone gives the finished screen to the end card, with the next episode, Replay and Close', async () => {
  const upNext = {title: 'The next episode', play() {}};
  const view = await screen(390, 844, {available: [], render: () => null, end: {title: 'This episode', related: [], upNext, back() {}, openRelated() {}}});
  try {
    const playing = view.render(snapshot({}));
    assert.equal(playing.find((node: any) => node.props?.['data-watch-screen'] !== undefined)!.props['data-finished'], undefined);
    const ended = view.render(snapshot({phase: 'ended', intent: 'paused'}, true));
    assert.equal(ended.find((node: any) => node.props?.['data-watch-screen'] !== undefined)!.props['data-finished'], true);
    const card = one(ended, 'PlayerChromeFrame').props.card;
    assert.equal(card.props.card.upNext, upNext);
    assert.equal(card.props.layout, 'phone');
    assert.equal(typeof card.props.onClose, 'function');
    assert.equal(card.props.canReplay, true);
  } finally { view.close(); }
});
