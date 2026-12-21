/**
 * A Samsung set's platform objects in desktop Chromium: `tizen` (the runtime's own, present before
 * any script runs) and `webapis` (Samsung's product API, which a set gives the page through
 * `$WEBAPIS/webapis/webapis.js`; the tests answer that script). Every call is recorded on
 * `window.__tizenSet.calls` as `[name, ...arguments]`.
 *
 * With `avplay`, `webapis.avplay` is a small AVPlay: Samsung's states and callbacks, answering
 * prepare and seek a moment later and reporting the time while playing. It draws nothing.
 */
import type {BrowserContext, Page} from '@playwright/test';

export type SetOptions = Readonly<{avplay?: boolean}>;
export type Call = [string, ...unknown[]];

/** The set's answers: a 2022 65" 4K HDR model on Tizen 6.5. */
export const SET = Object.freeze({model: 'QN65Q80BAFXZA', modelCode: '22_PONTUSM_QTV', platformVersion: '6.5.0', memory: 2_576_980_378});

type Log = {calls: Call[]};

/** Runs in the page before any of its scripts: the runtime's `tizen`. */
function installTizen(set: typeof SET): void {
  const log: Log = {calls: []};
  (window as unknown as {__tizenSet: Log}).__tizenSet = log;
  const record = (name: string, ...args: unknown[]) => { log.calls.push([name, ...args]); };
  const keys = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'MediaTrackNext', 'MediaTrackPrevious',
    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown', 'Info', 'Tools', 'Exit', 'Caption', '0', '1'];
  (window as unknown as {tizen: unknown}).tizen = {
    tvinputdevice: {
      getSupportedKeys: () => keys.map(name => ({name, code: 0})),
      registerKey: (name: string) => record('registerKey', name),
      registerKeyBatch: (names: string[], ok?: () => void) => { record('registerKeyBatch', [...names]); setTimeout(() => ok?.(), 0); },
    },
    application: {getCurrentApplication: () => ({exit: () => record('exit'), hide: () => record('hide')})},
    systeminfo: {
      getCapability: (key: string) => { record('getCapability', key); return key === 'http://tizen.org/feature/platform.version' ? set.platformVersion : undefined; },
      getTotalMemory: () => set.memory,
    },
  };
}

/** The body of `$WEBAPIS/webapis/webapis.js`: Samsung's product API, and AVPlay when asked. */
function webapisScript(set: typeof SET, withAvplay: boolean): void {
  const log = (window as unknown as {__tizenSet: Log}).__tizenSet;
  const record = (name: string, ...args: unknown[]) => { log.calls.push([name, ...args]); };
  const api: Record<string, unknown> = {
    productinfo: {
      getRealModel: () => set.model,
      getModel: () => 'Q80B',
      getModelCode: () => set.modelCode,
      getFirmware: () => 'T-PTMDEUC-1400.0',
      isUdPanelSupported: () => true,
      is8KPanelSupported: () => false,
    },
    avinfo: {isHdrTvSupport: () => true},
  };
  if (withAvplay) {
    type Listener = Record<string, ((...args: unknown[]) => void) | undefined>;
    let state = 'NONE', position = 0, listener: Listener = {}, ticking: number | undefined, suspended: {state: string; position: number} | undefined;
    const duration = 60_000;
    const fail = (name: string, error: string) => { record(`${name}:refused`, error); const thrown = new Error(error); thrown.name = error; throw thrown; };
    const allow = (name: string, states: string[]) => { if (!states.includes(state)) fail(name, 'InvalidStateError'); };
    const tick = (on: boolean) => {
      if (ticking !== undefined) { clearInterval(ticking); ticking = undefined; }
      if (on) ticking = window.setInterval(() => { position = Math.min(duration, position + 250); listener.oncurrentplaytime?.(position); }, 250);
    };
    api.avplay = {
      open(url: string) { record('open', url); allow('open', ['NONE', 'IDLE']); state = 'IDLE'; position = 0; },
      close() { record('close'); tick(false); state = 'NONE'; listener = {}; },
      setListener(value: Listener) { record('setListener', state); listener = value; },
      setDisplayMethod(method: string) { record('setDisplayMethod', method); },
      setDisplayRect(...rect: number[]) { record('setDisplayRect', ...rect); allow('setDisplayRect', ['IDLE', 'READY', 'PLAYING', 'PAUSED']); },
      setStreamingProperty(name: string, value: string) { record('setStreamingProperty', name, value); },
      prepareAsync(ok?: () => void) { record('prepareAsync'); allow('prepareAsync', ['IDLE', 'READY']); setTimeout(() => { state = 'READY'; ok?.(); }, 20); },
      play() { record('play'); allow('play', ['READY', 'PLAYING', 'PAUSED']); state = 'PLAYING'; tick(true); },
      pause() { record('pause'); allow('pause', ['PLAYING', 'PAUSED']); state = 'PAUSED'; tick(false); },
      stop() { record('stop'); tick(false); if (state !== 'NONE') state = 'IDLE'; },
      seekTo(ms: number, ok?: () => void) { record('seekTo', ms); allow('seekTo', ['IDLE', 'READY', 'PLAYING', 'PAUSED']); setTimeout(() => { position = ms; ok?.(); }, 20); },
      setSpeed(speed: number) { record('setSpeed', speed); allow('setSpeed', ['READY', 'PLAYING', 'PAUSED']); },
      getState: () => state,
      getCurrentTime: () => position,
      getDuration: () => (state === 'NONE' || state === 'IDLE' ? 0 : duration),
      getTotalTrackInfo: () => [
        {index: 0, type: 'VIDEO', extra_info: '{"fourCC":"H264","Width":"1280","Height":"720"}'},
        {index: 1, type: 'AUDIO', extra_info: '{"language":"eng","channels":"2","fourCC":"AAC"}'},
        {index: 2, type: 'AUDIO', extra_info: '{"language":"fra","channels":"6","fourCC":"AC3"}'},
        {index: 3, type: 'TEXT', extra_info: '{"track_lang":"eng","fourCC":"SRT"}'},
      ],
      getCurrentStreamInfo: () => [{index: 1, type: 'AUDIO', extra_info: '{}'}],
      setSelectTrack(type: string, index: number) { record('setSelectTrack', type, index); allow('setSelectTrack', ['PLAYING', 'PAUSED']); },
      setSilentSubtitle(silent: boolean) { record('setSilentSubtitle', silent); },
      suspend() { record('suspend'); allow('suspend', ['READY', 'PLAYING', 'PAUSED']); suspended = {state, position}; tick(false); },
      restore(url: string, resume: number, prepare: boolean) {
        record('restore', url, resume, prepare);
        if (!suspended) fail('restore', 'InvalidStateError');
        state = suspended!.state; position = resume || suspended!.position; suspended = undefined;
        tick(state === 'PLAYING');
      },
      /** For the tests: a subtitle line, as the set reports one. */
      testSubtitle(text: string, ms: number) { listener.onsubtitlechange?.(String(ms), text, '0', []); },
    };
  }
  (window as unknown as {webapis: unknown}).webapis = api;
}

/** Gives every page of `context` a Samsung set's platform objects. */
export async function installTizenSet(context: BrowserContext, options: SetOptions = {}): Promise<void> {
  await context.addInitScript(installTizen, SET);
  const body = `(${webapisScript.toString()})(${JSON.stringify(SET)}, ${options.avplay === true});`;
  await context.route(url => url.pathname.endsWith('/webapis/webapis.js'), route => route.fulfill({status: 200, contentType: 'text/javascript', body}));
}

/** What the page asked of the set so far. */
export function setCalls(page: Page): Promise<Call[]> {
  return page.evaluate(() => (window as unknown as {__tizenSet: Log}).__tizenSet.calls.map(call => [...call]) as Call[]);
}

/** Hides or shows the app, as the set does when another app comes in front or the viewer returns. */
export function setVisible(page: Page, visible: boolean): Promise<void> {
  return page.evaluate(shown => {
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => (shown ? 'visible' : 'hidden')});
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => !shown});
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
}
