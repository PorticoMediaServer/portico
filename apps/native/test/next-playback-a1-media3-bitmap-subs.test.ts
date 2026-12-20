import test from 'node:test';
import assert from 'node:assert/strict';
import {NativePlaybackCoordinator} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import {chooseEngine} from '../src-next/platform/playback/engine-choice.ts';
import {engineSubtitleRender} from '../src-next/platform/playback/engine-media.ts';
import {deviceCapabilityDocument} from '../src-next/platform/playback/capability-document.ts';

const flush = () => new Promise<void>(resolve => queueMicrotask(() => queueMicrotask(resolve)));

test('L4-17: NativePlaybackCoordinator bumps routeRevision and fences stale facts on ready->ready origin promotion', async () => {
  let origin = 'https://relay.portico.test';
  const commands: Record<string, unknown>[] = [];
  const accepted: unknown[] = [];
  let factListener: ((fact: any) => void) | undefined;
  let stateListener: (() => void) | undefined;

  const snapshot = {
    intentId: 7,
    phase: 'ready',
    intent: 'playing',
    duration: 3600,
    positionSeconds: 120,
    session: {id: 'sess-1', generation: 1, mode: 'direct', streamUrl: '/v1/media/g1/movie.mkv'},
    itemId: 'item-1',
  };

  const service: any = {
    getSnapshot: () => snapshot,
    subscribe: (fn: () => void) => { stateListener = fn; return () => {}; },
    engineLost: () => {},
    fail: () => { throw new Error('must not fail'); },
  };
  const transport: any = {
    acquire: async () => ({lease: 'lease-1', instanceId: 'inst-1'}),
    command: async (cmd: Record<string, unknown>) => { commands.push(cmd); return true; },
    release: async () => true,
    subscribe: (fn: (fact: any) => void) => { factListener = fn; return () => {}; },
  };

  const coordinator = new NativePlaybackCoordinator(
    service,
    transport,
    () => 'owner-1',
    s => `${origin}${s.session!.streamUrl}`,
    fact => accepted.push(fact),
  );

  // Initial ready route on relay origin
  coordinator.setConnection(true, origin);
  coordinator.start();
  await flush();
  await flush();

  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.routeRevision, 0);
  assert.equal(commands[0]!.source, 'https://relay.portico.test/v1/media/g1/movie.mkv');

  // Repeating the same origin while ready is a no-op
  coordinator.setConnection(true, origin);
  await flush();
  assert.equal(commands.length, 1);

  // Relay -> LAN origin promotion without ever leaving phase: 'ready'
  origin = 'http://192.168.1.50:8096';
  coordinator.setConnection(true, origin);

  // A queued fact from the superseded relay commandRevision must be fenced immediately
  factListener?.({
    instanceId: 'inst-1',
    binding: commands[0]!.binding,
    factSequence: 1,
    lastCommandRevision: commands[0]!.commandRevision,
    type: 'progress',
    position: 121,
  });
  assert.equal(accepted.length, 0, 'fact from superseded origin must be fenced before next command');

  await flush();
  assert.equal(commands.length, 2, 'origin promotion dispatches updated command');
  assert.equal(commands[1]!.routeRevision, 1, 'routeRevision must bump on origin promotion');
  assert.equal(commands[1]!.connectionState, 'ready');
  assert.equal(commands[1]!.source, 'http://192.168.1.50:8096/v1/media/g1/movie.mkv');

  // Facts stamped with the new commandRevision are accepted cleanly
  factListener?.({
    instanceId: 'inst-1',
    binding: commands[1]!.binding,
    factSequence: 2,
    lastCommandRevision: commands[1]!.commandRevision,
    type: 'progress',
    position: 122,
  });
  assert.equal(accepted.length, 1);
  void stateListener;
  coordinator.stop();
});

test('runtime forwards sanitized fact.errorDetail into playback.engineFailed instead of dropping it', () => {
  const calls: Array<{intentId: number; code: string; detail: string; message: string}> = [];
  const fakeRuntime = Object.create(NativePlaybackRuntime.prototype);
  fakeRuntime.o = {api: {getRouteConnection: () => undefined, getRouteSnapshot: () => ({phase: 'ready'})}};
  fakeRuntime.playback = {
    getSnapshot: () => ({
      intentId: 42,
      playbackRun: 1,
      phase: 'ready',
      intent: 'playing',
      positionSeconds: 15,
      duration: 600,
      recovering: false,
      session: {id: 's1', generation: 1, mode: 'direct'},
    }),
    engineFailed: (intentId: number, code: string, detail: string, message: string) => {
      calls.push({intentId, code, detail, message});
    },
    fail: () => { throw new Error('expected engineFailed'); },
    recovering: () => {},
  };
  fakeRuntime.coordinator = {getBinding: () => undefined, getEngine: () => 'native', getInstanceId: () => 'i1'};
  fakeRuntime.path = {engineFact: () => {}};
  fakeRuntime.recovery = {clear: () => {}};
  fakeRuntime.audioTrackSelection = {accept: () => false};
  fakeRuntime.publish = () => {};

  fakeRuntime.applyFact({
    type: 'error',
    engineCode: 'decode_error',
    errorDetail: 'media3 4003 ERROR_CODE_DECODING_FAILED / MediaCodecRenderer$DecoderException\n\ttrace',
    position: 15,
    paused: true,
    networkError: false,
    deliveryError: false,
    hasPlayed: false,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.intentId, 42);
  assert.equal(calls[0]!.code, 'decode_error');
  assert.equal(calls[0]!.detail, 'media3 4003 ERROR_CODE_DECODING_FAILED / MediaCodecRenderer$DecoderException  trace');

  // Missing errorDetail falls back to ''
  fakeRuntime.applyFact({
    type: 'error',
    engineCode: 'source_not_supported',
    position: 15,
    paused: true,
    networkError: false,
    deliveryError: false,
    hasPlayed: false,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.detail, '');
});

test('Media3 bitmap subtitle capability stays honest at text until server container gating lands, while render metadata carries ordinal/kindOrdinal', () => {
  const androidDoc = deviceCapabilityDocument({setting: 'automatic', native: null, mpv: null, mpvAvailable: true, appVersion: '0.1.0', device: {television: true, pad: false, family: 'androidtv'}});
  const advertised = androidDoc.engines.native.subtitleRendering ?? [];
  assert.deepEqual([...advertised], ['text']);
  for (const kind of ['pgs', 'vobsub', 'dvb'] as const) {
    assert.equal(
      chooseEngine({
        setting: 'automatic',
        mpvAvailable: true,
        planEngine: 'native',
        requiredSubtitleRendering: kind,
        nativeSubtitleRendering: ['text', 'pgs', 'vobsub', 'dvb'],
      }),
      'native',
      `${kind} stays on Media3 when bitmap rendering is advertised`,
    );
  }
  assert.equal(
    chooseEngine({
      setting: 'automatic',
      mpvAvailable: true,
      planEngine: 'native',
      requiredSubtitleRendering: 'ass',
      nativeSubtitleRendering: advertised,
    }),
    'mpv',
    'ASS still routes to mpv when available',
  );

  const session: any = {id: 's1', generation: 1, streamUrl: '/v1/media/g1/movie.mkv', mode: 'direct', duration: 120, resumeSeconds: 0};
  const v1: any = {
    id: 's1', itemId: 'item-1', versionId: 'ver-1', kind: 'vod', role: 'local', state: 'playing',
    presentation: {generation: 1, mode: 'direct', url: '/v1/media/g1/movie.mkv', engine: 'native', subtitle: {trackId: 'sub-pgs-2', kind: 'pgs', delivery: 'device'}, subtitles: [], decision: {}, quality: {mode: 'original'}},
  };
  const options: any = {
    itemId: 'item-1',
    versions: [{
      id: 'ver-1',
      subtitles: [
        {id: 'sub-srt-1', format: 'srt', source: 'embedded', language: 'eng', title: 'English SRT', forced: false, sdh: false, default: false},
        {id: 'sub-pgs-1', format: 'pgs', source: 'embedded', language: 'eng', title: 'Forced', forced: true, sdh: false, default: false},
        {id: 'sub-pgs-2', format: 'pgs', source: 'embedded', language: 'eng', title: 'Full', forced: false, sdh: false, default: true},
        {id: 'sub-ext-1', format: 'srt', source: 'sidecar', language: 'spa', title: 'External', forced: false, sdh: false, default: false},
      ],
    }],
  };
  const render = engineSubtitleRender(null, session, ['pgs', 'vobsub', 'dvb'], p => `https://portico.test${p}`, undefined, v1, options);
  assert.deepEqual(render, {
    kind: 'pgs',
    embedded: {
      language: 'eng',
      title: 'Full',
      ordinal: 2,
      subtitleCount: 3,
      kindOrdinal: 1,
      kindCount: 2,
      forced: false,
    },
  });
});
