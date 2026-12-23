import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import Hls, {type ErrorData} from 'hls.js';

(globalThis as {self?: unknown}).self ??= globalThis;
const {HlsJsSource, httpCodeOf, isAudioFailure, sourceErrorOf} = await import('../../src/media/hls-js-source.ts');
const {AudioRenditionUnavailable, SourceError} = await import('../../../vega/src/bridge/hls.ts');

const REPLACED = '{"error": {"code": "stream_replaced", "message": "A newer stream replaced this one."}}';
const textRequest = (body: string) => ({responseType: '', responseText: body, response: body});
const binaryRequest = (body: string) => ({responseType: 'arraybuffer', response: new TextEncoder().encode(body).buffer,
  get responseText(): string { throw new Error('InvalidStateError'); }});
const failure = (fields: Partial<ErrorData>): ErrorData => ({type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.FRAG_LOAD_ERROR, fatal: true, ...fields} as ErrorData);

test('the server\'s error code is read from a failed playlist or segment body', () => {
  assert.equal(httpCodeOf({networkDetails: textRequest(REPLACED)} as never), 'stream_replaced');
  assert.equal(httpCodeOf({networkDetails: binaryRequest(REPLACED)} as never), 'stream_replaced');
  assert.equal(httpCodeOf({response: {url: '', data: REPLACED}} as never), 'stream_replaced');
  assert.equal(httpCodeOf({networkDetails: textRequest('<html>Gone</html>')} as never), '');
  assert.equal(httpCodeOf({} as never), '');
});

test('a fatal failure carries its status and server code, as the Fire TV reader reports them', () => {
  const replaced = sourceErrorOf(failure({response: {url: '', code: 410}, networkDetails: textRequest(REPLACED)} as never));
  assert.ok(replaced instanceof SourceError);
  assert.equal(replaced.httpCode, 'stream_replaced');
  assert.equal(replaced.status, 410);
  assert.equal(replaced.network, false);
  assert.match(replaced.message, /stream_replaced/);

  for (const [code, retried] of [[0, true], [408, true], [429, true], [503, true], [404, false]] as const) {
    assert.equal(sourceErrorOf(failure({response: {url: '', code}} as never)).network, retried, `status ${code}`);
  }
  const codec = sourceErrorOf(failure({type: Hls.ErrorTypes.MEDIA_ERROR, details: Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR}));
  assert.equal(codec.refused, 'unsupported');
});

test('audio failures are the audio playlist or an audio segment, never a picture segment', () => {
  assert.equal(isAudioFailure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR}), true);
  assert.equal(isAudioFailure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT}), true);
  assert.equal(isAudioFailure({details: Hls.ErrorDetails.FRAG_LOAD_ERROR, frag: {type: 'audio'} as never}), true);
  assert.equal(isAudioFailure({details: Hls.ErrorDetails.FRAG_LOAD_TIMEOUT, frag: {type: 'audio'} as never}), true);
  assert.equal(isAudioFailure({details: Hls.ErrorDetails.FRAG_LOAD_ERROR, frag: {type: 'main'} as never}), false);
});

/**
 * hls.js as far as the source uses it, with two audio renditions, the first playing. Events raised
 * here reach only the source: hls.js's own controllers act on real loads, not on these.
 */
class EngineStandIn {
  readonly audioTracks = [{id: 0, name: 'English', lang: 'en'}, {id: 1, name: 'Français', lang: 'fr'}];
  audioTrack = 0;
  readonly loads: number[] = [];
  readonly levels = [];
  readonly currentLevel = -1;
  private readonly listeners = new Map<string, Set<(event: string, data: unknown) => void>>();
  on(event: string, listener: (event: string, data: unknown) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  off(event: string, listener: (event: string, data: unknown) => void): void { this.listeners.get(event)?.delete(listener); }
  once(event: string, listener: (event: string, data: unknown) => void): void {
    const once = (name: string, data: unknown) => { this.off(event, once); listener(name, data); };
    this.on(event, once);
  }
  trigger(event: string, data: unknown): void { for (const listener of [...this.listeners.get(event) ?? []]) listener(event, data); }
  startLoad(position = -1): void { this.loads.push(position); }
  destroy(): void { this.listeners.clear(); }
}

type Probe = {source: InstanceType<typeof HlsJsSource>; hls: EngineStandIn; failures: InstanceType<typeof SourceError>[]; loads: number[]; track: () => number};

function open(): Probe {
  const failures: InstanceType<typeof SourceError>[] = [];
  const engine = new EngineStandIn();
  const make = HlsJsSource.createEngine;
  HlsJsSource.createEngine = () => engine as unknown as Hls;
  try {
    const source = new HlsJsSource({element: {currentTime: 42}} as never, 'http://127.0.0.1:9/v1/streams/s/master.m3u8', error => failures.push(error as never));
    return {source, hls: engine, failures, loads: engine.loads, track: () => engine.audioTrack};
  } finally {
    HlsJsSource.createEngine = make;
  }
}
const owner = {current: () => true, sourceCurrent: () => true, willMutate: () => {}};
const opened: Probe[] = [];
after(() => { for (const probe of opened) probe.source.close(); });
const probe = () => { const made = open(); opened.push(made); return made; };

test('an audio rendition that fails to load refuses the switch and the rendition before it plays on', async () => {
  const {source, hls, failures, loads, track} = probe();
  const selection = source.selectAudio(1, owner);
  assert.equal(track(), 1);
  hls.trigger(Hls.Events.ERROR, failure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR, response: {url: '', code: 404}} as never));

  await assert.rejects(selection.done, SourceError);
  assert.equal(track(), 0, 'the rendition that was playing comes back');
  assert.deepEqual(loads, [42], 'hls.js stopped on the fatal error and loads again from where playback is');
  assert.deepEqual(failures, [], 'playback is not ended');
});

test('a rendition the server cannot make is reported as unavailable', async () => {
  const {source, hls} = probe();
  const selection = source.selectAudio(1, owner);
  hls.trigger(Hls.Events.ERROR, failure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR, response: {url: '', code: 422}} as never));
  await assert.rejects(selection.done, AudioRenditionUnavailable);
});

test('a failure after the switch was cancelled still falls back instead of ending playback', async () => {
  const {source, hls, failures, track} = probe();
  const selection = source.selectAudio(1, owner);
  selection.cancel();
  await assert.rejects(selection.done, SourceError);
  hls.trigger(Hls.Events.ERROR, failure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR, response: {url: '', code: 404}} as never));

  assert.equal(track(), 0);
  assert.deepEqual(failures, []);
});

test('an audio segment failing on its own settles the switch without stopping hls.js', async () => {
  const {source, hls, failures, loads, track} = probe();
  const selection = source.selectAudio(1, owner);
  hls.trigger(Hls.Events.ERROR, failure({fatal: false, details: Hls.ErrorDetails.FRAG_LOAD_TIMEOUT, frag: {type: 'audio'}} as never));

  await assert.rejects(selection.done, SourceError);
  assert.equal(track(), 0);
  assert.deepEqual(loads, [], 'a non-fatal error leaves hls.js loading');
  assert.deepEqual(failures, []);
});

test('once the new rendition plays, its own failure ends playback for the engine to recover', async () => {
  const {source, hls, failures, track} = probe();
  const selection = source.selectAudio(1, owner);
  hls.trigger(Hls.Events.AUDIO_TRACK_SWITCHED, {id: 1} as never);
  hls.trigger(Hls.Events.FRAG_BUFFERED, {frag: {type: 'audio'}, part: null, stats: {}, id: 'audio'} as never);
  await selection.done;

  hls.trigger(Hls.Events.ERROR, failure({details: Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR, response: {url: '', code: 404}} as never));
  assert.equal(track(), 1);
  assert.equal(failures.length, 1);
});

test('a stream the server replaced fails with its code, so the engine reopens it', () => {
  const {hls, failures} = probe();
  hls.trigger(Hls.Events.ERROR, failure({frag: {type: 'main'}, response: {url: '', code: 410}, networkDetails: textRequest(REPLACED)} as never));
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.httpCode, 'stream_replaced');
  assert.equal(failures[0]!.status, 410);
});
