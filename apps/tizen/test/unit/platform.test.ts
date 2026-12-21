import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {adapterProblem} from '../../../tv-web/src/platform/adapter.ts';
import {remoteKeyOf} from '../../../tv-web/src/input/keymap.ts';
import {STOP_TYPING_EVENT} from '../../../tv-web/src/input/keyboard.ts';
import {tvWebCapabilityDocument} from '../../../tv-web/src/media/capability.ts';
import {capabilityDocumentProblem} from '../../../../packages/client-core/src/client-profile.ts';
import {enUS} from '../../../../packages/i18n/src/catalog/en-US.ts';
import tizen, {exitTizenApp, subscribeVisibility} from '../../src/platform.ts';
import debugBuild, {debugPlayer} from '../../debug/src/platform.ts';
import {IME_CANCEL, IME_DONE, installPlatformKeys, REGISTERED_KEYS, registerRemoteKeys, TIZEN_KEY_CODES} from '../../src/keys.ts';
import {readDeviceInfo, tizenCapabilityProfile, tizenVersion} from '../../src/device.ts';
import {activeAvPlayPlayer, AvPlayPlayer} from '../../src/avplay.ts';
import type {TvInputDevice} from '../../src/tizen-api.ts';
import {FakeAvPlay, settle} from './fake-avplay.ts';

const SAMSUNG_UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36';
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, PropertyDescriptor | undefined>();
/** Puts `value` on the global object for one test (Node's own `navigator` included). */
function stub(name: string, value: unknown): void {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, {value, configurable: true, writable: true, enumerable: true});
}

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete host[name];
  }
  saved.clear();
  activeAvPlayPlayer()?.close();
});

test('the Samsung adapter is one the core accepts, named for Samsung', () => {
  assert.equal(adapterProblem(tizen), undefined);
  assert.equal(tizen.platformId, 'tizen');
  assert.equal(tizen.deviceKindName, 'Samsung TV');
  assert.equal(tizen.deviceNoun, 'device.noun.samsungTV');
  assert.equal(enUS[tizen.deviceNoun], 'Samsung TV', 'the noun is in the catalogue');
  assert.ok(Object.isFrozen(tizen));
  assert.deepEqual(tizen.playback, {streamReader: 'hls.js', liveStreamReader: 'portico'});
});

test('the remote\'s keys: Samsung\'s Back and media codes, the arrows and OK', () => {
  const key = (keyCode: number) => remoteKeyOf(tizen.keymap, {keyCode});
  assert.equal(key(TIZEN_KEY_CODES.Back), 'back');
  assert.equal(key(10009), 'back');
  assert.deepEqual([10252, 415, 19, 413, 417, 412, 10233, 10232].map(key), ['playPause', 'play', 'pause', 'stop', 'fastForward', 'rewind', 'next', 'previous']);
  assert.deepEqual([403, 404, 405, 406].map(key), ['red', 'green', 'yellow', 'blue']);
  assert.deepEqual([427, 428, 457, 10135].map(key), ['channelUp', 'channelDown', 'info', 'options']);
  assert.deepEqual([37, 38, 39, 40, 13].map(key), ['left', 'up', 'right', 'down', 'select']);
  assert.equal(key(TIZEN_KEY_CODES.Exit), undefined, 'Exit is the set\'s, never the Back ladder\'s');
  for (const name of REGISTERED_KEYS) assert.ok(key(TIZEN_KEY_CODES[name]), `${name} (${TIZEN_KEY_CODES[name]}) reaches the remote`);
});

function keyDevice(options: {supported?: string[]; batch?: 'ok' | 'throws' | 'refuses' | 'missing'; refuse?: string[]} = {}) {
  const asked: string[][] = [], single: string[] = [];
  const device: TvInputDevice = {
    getSupportedKeys: () => (options.supported ?? Object.keys(TIZEN_KEY_CODES)).map(name => ({name, code: TIZEN_KEY_CODES[name as keyof typeof TIZEN_KEY_CODES] ?? 0})),
    registerKey: name => {
      if (options.refuse?.includes(name)) throw new Error('NotSupportedError');
      single.push(name);
    },
    ...(options.batch === 'missing' ? {} : {
      registerKeyBatch: (names, ok, failed) => {
        if (options.batch === 'throws') throw new Error('TypeMismatchError');
        asked.push([...names]);
        if (options.batch === 'refuses') failed?.(new Error('UnknownError'));
        else ok?.();
      },
    }),
  };
  return {device, asked, single};
}

test('every key the app uses is registered in one batch, never Exit, and only keys the set has', () => {
  const all = keyDevice();
  assert.deepEqual(registerRemoteKeys(all.device), [...REGISTERED_KEYS]);
  assert.deepEqual(all.asked, [[...REGISTERED_KEYS]]);
  assert.ok(!all.asked[0]!.includes('Exit') && !all.asked[0]!.includes('Back'));

  const fewer = keyDevice({supported: ['MediaPlayPause', 'ColorF0Red', 'Exit']});
  assert.deepEqual(registerRemoteKeys(fewer.device), ['MediaPlayPause', 'ColorF0Red']);
  assert.deepEqual(fewer.asked, [['MediaPlayPause', 'ColorF0Red']]);
});

test('a refused batch is retried key by key, and a key the set refuses is left to it', () => {
  for (const batch of ['throws', 'refuses', 'missing'] as const) {
    const device = keyDevice({batch, refuse: ['Tools']});
    registerRemoteKeys(device.device);
    assert.deepEqual(device.single, REGISTERED_KEYS.filter(name => name !== 'Tools'), batch);
  }
  const silent = keyDevice();
  silent.device.getSupportedKeys = () => { throw new Error('SecurityError'); };
  assert.deepEqual(registerRemoteKeys(silent.device), [...REGISTERED_KEYS], 'when the set cannot say, every key is asked for');
  assert.deepEqual(registerRemoteKeys(undefined), []);
});

test('start registers the keys with the set and never fails without it', () => {
  const device = keyDevice();
  stub('tizen', {tvinputdevice: device.device});
  stub('window', new EventTarget());
  stub('location', {search: ''});
  tizen.start?.();
  assert.deepEqual(device.asked, [[...REGISTERED_KEYS]]);
  stub('tizen', undefined);
  assert.doesNotThrow(() => tizen.start?.());
});

test('the release adapter exposes nothing for debugging, whatever the address says', () => {
  stub('tizen', {tvinputdevice: keyDevice().device});
  stub('window', new EventTarget());
  stub('location', {search: '?debugplayer'});
  stub('porticoPlayer', undefined);
  tizen.start?.();
  assert.equal(host.porticoPlayer, undefined);
});

test('the debugging build is the release adapter plus the player hook', () => {
  assert.equal(adapterProblem(debugBuild), undefined);
  assert.equal(debugBuild.platformId, 'tizen');
  assert.equal(debugBuild.keymap, tizen.keymap);
  assert.equal(debugBuild.exitApp, tizen.exitApp);
  const device = keyDevice();
  stub('tizen', {tvinputdevice: device.device});
  stub('window', new EventTarget());
  stub('porticoPlayer', undefined);
  debugBuild.start?.();
  assert.equal(host.porticoPlayer, debugPlayer);
  assert.deepEqual(Object.keys(debugPlayer).sort(), ['active', 'create', 'device', 'subtitles']);
  assert.deepEqual(device.asked, [[...REGISTERED_KEYS]], 'the release start still runs');
});

test('Exit closes the app; the keyboard\'s Done and Cancel end typing and are let through', () => {
  let listener: ((event: unknown) => void) | undefined;
  const target = {
    addEventListener: (_type: string, run: (event: unknown) => void, capture?: boolean) => { assert.equal(capture, true); listener = run; },
    removeEventListener: () => { listener = undefined; },
  };
  let exits = 0;
  const stop = installPlatformKeys(target as never, () => { exits++; });
  const press = (keyCode: number, eventTarget: unknown = null) => {
    let prevented = false;
    listener!({keyCode, target: eventTarget, preventDefault: () => { prevented = true; }});
    return prevented;
  };
  assert.equal(press(TIZEN_KEY_CODES.Exit), true);
  assert.equal(exits, 1);

  class Field extends EventTarget {}
  stub('HTMLInputElement', Field);
  const field = new Field();
  let stopped = 0;
  field.addEventListener(STOP_TYPING_EVENT, () => { stopped++; });
  assert.equal(press(IME_DONE, field), false, 'Samsung asks that the keyboard\'s keys are not cancelled');
  assert.equal(press(IME_CANCEL, field), false);
  assert.equal(stopped, 2);
  press(IME_DONE, null);
  press(10009, field);
  assert.equal(stopped, 2, 'only the keyboard\'s keys, and only on a field');
  stop();
  assert.equal(listener, undefined);
});

test('exitApp lets the decoder go and closes the app through Tizen', async () => {
  const fake = new FakeAvPlay();
  const player = new AvPlayPlayer(fake, {viewport: () => ({width: 1920, height: 1080})});
  await player.open('http://192.168.1.20:32400/v1/streams/a/master.m3u8');
  let exited = 0;
  stub('tizen', {application: {getCurrentApplication: () => ({exit: () => { exited++; }})}});
  tizen.exitApp();
  assert.equal(exited, 1);
  assert.equal(fake.state, 'NONE');
  assert.equal(player.state(), 'closed');
});

test('outside a set, or when Tizen refuses, exitApp raises the core\'s exit request instead', () => {
  const page = new EventTarget();
  let requests = 0;
  page.addEventListener('portico-tv-exit', () => { requests++; });
  stub('window', page);
  stub('document', {documentElement: {dataset: {} as Record<string, string>}});
  stub('tizen', {application: {getCurrentApplication: () => ({exit: () => { throw new Error('SecurityError'); }})}});
  exitTizenApp();
  stub('tizen', undefined);
  exitTizenApp();
  assert.equal(requests, 2);
  assert.equal((host.document as {documentElement: {dataset: Record<string, string>}}).documentElement.dataset.tvExitRequests, '2');
});

test('hidden and shown: AVPlay is suspended first and restored first, then the core is told', async () => {
  const page = Object.assign(new EventTarget(), {visibilityState: 'visible' as DocumentVisibilityState});
  const fake = new FakeAvPlay();
  const player = new AvPlayPlayer(fake, {viewport: () => ({width: 1920, height: 1080})});
  await player.open('http://192.168.1.20:32400/v1/streams/a/master.m3u8');
  player.play();
  await settle();
  fake.advance(5_000);
  const seen: string[] = [];
  const stop = subscribeVisibility(state => seen.push(`${state}:${player.state()}`), page as never);

  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(seen, ['background:suspended']);
  assert.ok(fake.suspended);
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.deepEqual(seen, ['background:suspended', 'active:suspended']);
  assert.equal(player.state(), 'playing');
  assert.equal(fake.state, 'PLAYING');
  assert.equal(fake.restored?.resumeTime, 5_000);

  stop();
  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(seen.length, 2);
});

test('lifecycle without a player still reports background and foreground', () => {
  const page = Object.assign(new EventTarget(), {visibilityState: 'hidden' as DocumentVisibilityState});
  const seen: string[] = [];
  subscribeVisibility(state => seen.push(state), page as never);
  page.dispatchEvent(new Event('visibilitychange'));
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(seen, ['background', 'active']);
});

const product = (answers: Record<string, unknown>) => Object.fromEntries(Object.entries(answers).map(([name, value]) => [name, () => {
  if (value instanceof Error) throw value;
  return value;
}]));

test('the set\'s facts: model, Tizen version, panel, HDR, memory and engine', () => {
  const info = readDeviceInfo({
    tizen: {systeminfo: {getCapability: key => (key === 'http://tizen.org/feature/platform.version' ? '6.5.0' : undefined), getTotalMemory: () => 2_576_980_378}},
    webapis: {productinfo: product({getRealModel: 'QN65Q80BAFXZA', getModel: 'Q80B', isUdPanelSupported: true, is8KPanelSupported: false}), avinfo: product({isHdrTvSupport: true})},
    userAgent: SAMSUNG_UA,
  });
  assert.deepEqual(info, {
    model: 'QN65Q80BAFXZA', osVersion: '6.5', chromium: 85,
    display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: true, dolbyVision: false}},
    memoryBytes: 2_576_980_378,
  });
});

test('missing or refusing platform calls are no answer, and the rest still stands', () => {
  const failing = new Error('NotSupportedError');
  const info = readDeviceInfo({
    tizen: {systeminfo: {getCapability: () => { throw failing; }, getTotalMemory: () => { throw failing; }}},
    webapis: {productinfo: product({getRealModel: failing, getModel: 'UE43AU7100', isUdPanelSupported: false}), avinfo: product({isHdrTvSupport: failing})},
    userAgent: SAMSUNG_UA,
  });
  assert.deepEqual(info, {model: 'UE43AU7100', osVersion: '6.5', chromium: 85, display: {width: 1920, height: 1080}});
  assert.deepEqual(readDeviceInfo({webapis: {productinfo: product({is8KPanelSupported: true, isUdPanelSupported: false}), avinfo: product({isHdrTvSupport: false})}}).display,
    {width: 7680, height: 4320, hdr: {hdr10: false, hlg: false, dolbyVision: false}});
  assert.deepEqual(readDeviceInfo({userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0.0.0 Safari/537.36', screen: {width: 1920, height: 1080}}),
    {chromium: 120, display: {width: 1920, height: 1080}}, 'desktop Chromium: what the page knows');
  assert.equal(tizenVersion('9.0.0'), '9.0');
  assert.equal(tizenVersion(undefined, SAMSUNG_UA), '6.5');
  assert.equal(tizenVersion(42, ''), undefined);
});

test('the declared document is Samsung\'s AVPlay table, held to the panel and its HDR', () => {
  const uhdHdr = tizenCapabilityProfile({model: 'QN65Q80BAFXZA', osVersion: '6.5', chromium: 85, display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: true, dolbyVision: false}}});
  assert.equal(capabilityDocumentProblem(uhdHdr), null);
  assert.deepEqual(uhdHdr.client, {family: 'tizen', form: 'tv', platform: 'tizen', os: 'tizen', osVersion: '6.5', model: 'QN65Q80BAFXZA', app: 'portico-tizen', platformVersion: '85'});
  assert.equal(uhdHdr.engines.native.name, 'avplay');
  const hevc = uhdHdr.engines.native.video?.find(codec => codec.codec === 'hevc');
  assert.equal(hevc?.maxWidth, 3840);
  assert.deepEqual(hevc?.dynamicRanges, ['sdr', 'hdr10', 'hdr10plus', 'hlg']);
  assert.deepEqual(uhdHdr.engines.native.video?.find(codec => codec.codec === 'h264')?.dynamicRanges, ['sdr'], '8-bit H.264 stays SDR');
  assert.deepEqual(uhdHdr.engines.native.video?.find(codec => codec.codec === 'vp9')?.dynamicRanges, ['sdr', 'hdr10', 'hlg'], 'VP9 carries no HDR10+ metadata');
  assert.deepEqual(uhdHdr.display, {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'hdr10plus', 'hlg']});
  assert.ok(uhdHdr.engines.native.audioPassthrough?.some(format => format.codec === 'eac3'));

  const fullHd = tizenCapabilityProfile({display: {width: 1920, height: 1080, hdr: {hdr10: false, hlg: false, dolbyVision: false}}});
  assert.equal(capabilityDocumentProblem(fullHd), null);
  for (const codec of fullHd.engines.native.video ?? []) {
    assert.ok((codec.maxWidth ?? 0) <= 1920 && (codec.maxHeight ?? 0) <= 1080, `${codec.codec} is held to the panel`);
    assert.deepEqual(codec.dynamicRanges ?? ['sdr'], ['sdr']);
  }
  assert.deepEqual(fullHd.display?.dynamicRanges, ['sdr']);
  assert.equal(capabilityDocumentProblem(tizenCapabilityProfile({})), null, 'a set that says nothing still has a valid document');
});

test('the core builds a document the server accepts from this adapter', async () => {
  stub('navigator', {userAgent: SAMSUNG_UA});
  stub('webapis', {productinfo: product({getRealModel: 'QN55LS03BAFXZA', isUdPanelSupported: true}), avinfo: product({isHdrTvSupport: true})});
  stub('tizen', {systeminfo: {getCapability: () => '6.5.0'}});
  const info = await tizen.getDeviceInfo();
  const document = tvWebCapabilityDocument({declared: tizen.capabilityProfile(info), info, probed: null, transmuxesTs: false, engine: {name: 'hls.js'}});
  assert.equal(capabilityDocumentProblem(document), null);
  assert.equal(document.client.family, 'tizen');
  assert.equal(document.client.model, 'QN55LS03BAFXZA');
  assert.deepEqual(document.display, {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'hlg']});
});
