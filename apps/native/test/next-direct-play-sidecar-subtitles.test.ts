import test from 'node:test';
import assert from 'node:assert/strict';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import type {NativePlaybackTransport} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';

// Regression tests for BUG-045 (iPadOS) & BUG-050 (iOS):
// On Direct Play, the server serves all text sidecar subtitles beside the stream under the same
// grant so selecting, disabling, switching, or timing-nudging sidecar SRT tracks updates
// `session.presentation` WITHOUT incrementing `presentation.generation`.
// `NativePlaybackRuntime` must refresh its `SubtitleService` whenever the live `Session` object
// changes at the same generation so `applyPlaybackOptions` immediately dispatches the new
// subtitle command to the native engine (AVPlayer / ExoPlayer / mpv).

const viewer = {authority: 'local' as const, serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', role: 'member' as const};
const authority = {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', epoch: '["fam_1",false]', viewerFence: 'vf_1', privacyFence: 'pf_1'};

const EN_ID = 'f1-0';
const FR_ID = 'f2-0';
const GRANT = 'grant_direct_1';
const EN_VTT = `/v1/media/subtitles/${GRANT}/${EN_ID}/1.vtt`;
const FR_VTT = `/v1/media/subtitles/${GRANT}/${FR_ID}/1.vtt`;

function directPlayHarness(initialSubtitleTrackId: string | null) {
  const factListeners = new Set<(fact: any) => void>();
  const commands: any[] = [];
  let leases = 0, reqId = 0, factSeq = 0, lastCommandRevision = 0, currentBinding: any = null, currentInstance = '';
  let activeSubtitleTrackId: string | null = initialSubtitleTrackId;
  let activeOffsetMs = 0;

  const makeSession = () => ({
    id: 'sess_direct_1',
    kind: 'vod',
    state: 'playing',
    itemId: 'movie_timecode',
    versionId: 'ver_1',
    queue: {queueId: 'q_1', entryId: 'e_1', position: 0},
    lease: {expiresAt: '2099-01-01T00:05:00Z', reportEveryMs: 10_000},
    presentation: {
      generation: 1,
      mode: 'direct',
      url: `/v1/media/${GRANT}/original`,
      startPositionMs: 0,
      engine: 'native',
      route: 'original',
      container: 'mp4',
      quality: {mode: 'original'},
      audioTrackId: '1',
      ...(activeSubtitleTrackId ? {subtitle: {trackId: activeSubtitleTrackId, kind: 'text', delivery: 'sidecar'}} : {}),
      subtitles: [
        {trackId: EN_ID, format: 'vtt', url: EN_VTT, offsetMs: activeOffsetMs},
        {trackId: FR_ID, format: 'vtt', url: FR_VTT, offsetMs: activeOffsetMs},
      ],
      decision: {
        video: {action: 'direct'},
        audio: {action: 'direct'},
        ...(activeSubtitleTrackId ? {subtitles: {action: 'sidecar'}} : {}),
      },
    },
  });

  const queueBody = () => ({
    queue: {
      id: 'q_1',
      revision: '1',
      total: 1,
      medium: 'video',
      current: {entryId: 'e_1', position: 0},
      repeat: 'off',
      shuffle: false,
    },
    window: [{
      entryId: 'e_1',
      position: 0,
      itemId: 'movie_timecode',
      kind: 'movie',
      title: 'Timecode H264 1080p',
      available: true,
      durationMs: 180_000,
    }],
  });

  const optionsBody = () => ({
    itemId: 'movie_timecode',
    kind: 'movie',
    qualities: [{mode: 'original'}],
    versions: [{
      id: 'ver_1',
      label: '1080p H.264',
      container: 'mp4',
      durationMs: 180_000,
      video: [{id: '0', codec: 'h264', width: 1920, height: 1080}],
      audio: [{id: '1', codec: 'aac', language: 'en', title: 'English', channels: 2, default: true}],
      subtitles: [
        {id: EN_ID, format: 'srt', source: 'sidecar', language: 'en', title: 'English', default: false, forced: false, deliveries: [{format: 'text'}]},
        {id: FR_ID, format: 'srt', source: 'sidecar', language: 'fr', title: 'French', default: false, forced: false, deliveries: [{format: 'text'}]},
      ],
    }],
  });

  const transport: NativePlaybackTransport = {
    acquire: async () => {
      const id = ++leases;
      currentInstance = `inst_${id}`;
      factSeq = 0;
      return {lease: `lease_${id}`, instanceId: currentInstance};
    },
    command: async cmd => {
      commands.push(cmd);
      if (cmd.binding) currentBinding = cmd.binding;
      if (typeof cmd.commandRevision === 'number') lastCommandRevision = cmd.commandRevision;
    },
    release: async () => {},
    subscribe: listener => {factListeners.add(listener); return () => {factListeners.delete(listener);};},
  };

  const emitFact = (fact: Record<string, unknown>) => {
    const payload = {instanceId: currentInstance, binding: currentBinding, factSequence: ++factSeq, lastCommandRevision, ...fact};
    for (const listener of [...factListeners]) listener(payload);
  };

  const api: any = {
    baseUrl: 'https://server.invalid',
    requestRaw: async (path: string, method = 'GET', opts: {body?: any} = {}) => {
      if (path === '/v1/capabilities') return {status: 200, headers: {}, body: {features: {playback_v1_kinds: 'movie,episode,song,audiobook_file'}}};
      if (method === 'POST' && path === '/v1/queues') return {status: 201, headers: {}, body: queueBody()};
      if (method === 'GET' && path === '/v1/queues/q_1') return {status: 200, headers: {}, body: queueBody().queue};
      if (method === 'GET' && path.startsWith('/v1/queues/q_1/window')) return {status: 200, headers: {}, body: {entries: queueBody().window}};
      if (method === 'GET' && path.startsWith('/v1/items/movie_timecode/playback-options')) return {status: 200, headers: {}, body: optionsBody()};
      if (method === 'GET' && path === '/v1/items/movie_timecode') return {status: 200, headers: {}, body: {id: 'movie_timecode', libraryId: 'movies', kind: 'movie', title: 'Timecode H264 1080p'}};
      if (method === 'POST' && path === '/v1/playback/sessions') return {status: 201, headers: {}, body: makeSession()};
      if (method === 'PATCH' && path === '/v1/playback/sessions/sess_direct_1') {
        if (opts.body?.subtitles !== undefined) activeSubtitleTrackId = opts.body.subtitles.trackId ?? null;
        if (typeof opts.body?.subtitleOffsetMs === 'number') activeOffsetMs = opts.body.subtitleOffsetMs;
        // Direct Play keeps generation === 1 when only sidecar subtitle track or offset changes.
        return {status: 200, headers: {}, body: makeSession()};
      }
      if (method === 'PUT' && path === '/v1/playback/sessions/sess_direct_1/progress') return {status: 200, headers: {}, body: {expiresAt: '2099-01-01T00:05:00Z', reportEveryMs: 10_000, generation: 1}};
      if (method === 'DELETE' && path === '/v1/playback/sessions/sess_direct_1') return {status: 204, headers: {}, body: undefined};
      return {status: 404, headers: {}, body: {error: {code: 'not_found', message: `Unhandled ${method} ${path}`}}};
    },
    request: async (path: string, method = 'GET', body?: unknown) => {
      const res = await api.requestRaw(path, method, {body});
      if (res.status >= 400) throw Object.assign(new Error(res.body?.error?.message ?? 'http_error'), {status: res.status, code: res.body?.error?.code});
      return res.body;
    },
    mediaUrl: (p: string) => `https://server.invalid${p}`,
    getRouteConnection: () => undefined,
    getRouteSnapshot: () => ({phase: 'ready'}),
    getCertificateSessionEpoch: () => 0,
    recoverRoute: async () => {},
    subscribeRoute: () => () => {},
  };

  const runtime = new NativePlaybackRuntime({
    api,
    authority: () => authority,
    session: () => ({accessToken: 'a', installationId: 'dev_1', expiresAt: '2099-01-01T00:00:00Z', sessionFamilyId: 'fam_1', tokenGeneration: '1', authorizationHorizon: '2099-01-02T00:00:00Z', viewer}),
    subscribeAuthority: () => () => {},
    events: {on: () => () => {}, onResync: () => () => {}, subscribe: () => () => {}, prime: async () => {}} as any,
    settings: () => ({engine: 'native', videoRate: 1, audiobookRate: 1, skips: {intro: 'off', recap: 'off', credits: 'off'}, subtitles: {size: 'medium', background: 'translucent', color: 'white', position: 'bottom', font: 'default', keepStyling: true, useSystemCaptionStyle: false}, autoPictureInPicture: false}),
    subscribeSettings: () => () => {},
    requestId: () => `req_${++reqId}`,
    transport,
    engines: {initial: 'native', transport: () => transport, choose: () => 'native'},
    engineFeatures: () => ({pictureInPicture: true, airPlayVideo: true, liveChannels: true, musicSessions: true, audioTrackSwitching: false, subtitleRendering: ['text', 'ass', 'pgs', 'vobsub', 'dvb'], chapters: false}),
    capabilitiesReady: async () => {},
    disposeCapabilities: () => {},
  });

  const flush = async () => {
    for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r));
  };

  return {runtime, commands, emitFact, flush};
}

const movieEntry: any = {
  id: 'movie_timecode',
  libraryId: 'movies',
  kind: 'movie',
  title: 'Timecode H264 1080p',
  available: true,
  durationMs: 180_000,
  progressMs: 0,
  playback: {itemId: 'movie_timecode', startMs: 0},
};

test('BUG-045: selecting a sidecar SRT track mid-playback on Direct Play renders captions at the same generation', async () => {
  const {runtime, commands, emitFact, flush} = directPlayHarness(null);
  const detachSurface = runtime.attachSurface({});
  try {
    await runtime.start({entry: movieEntry, target: movieEntry.playback, startIntent: 'start-over'});
    await flush();
    assert.ok(commands.length > 0, 'initial playback command dispatched');
    emitFact({type: 'ready', position: 0, duration: 180, paused: false});
    const pendingSeek = runtime.getSnapshot().playback.pendingSeek;
    if (pendingSeek) emitFact({type: 'seekApplied', seekRevision: pendingSeek.revision, position: pendingSeek.positionSeconds, paused: false});
    await flush();

    const fence = runtime.getSnapshot().fence!;
    assert.equal(fence.kind, 'queue');
    assert.equal(runtime.getSnapshot().subtitles?.plan?.mode, 'off');
    assert.equal(commands.at(-1)?.subtitles?.mode, 'off', 'initial native subtitle command is off');

    // User selects "English, SRT, beside the file" mid-playback without restarting the Direct Play stream.
    await runtime.change(fence, {subtitleTrackId: EN_ID});
    await flush();

    const snap = runtime.getSnapshot();
    assert.equal(snap.session?.presentation.generation, 1, 'Direct Play kept the same generation');
    assert.equal(snap.subtitles?.plan?.mode, 'track', 'subtitle plan refreshed to active track');
    assert.equal(snap.subtitles?.plan?.selected?.id, EN_ID);
    assert.equal(snap.subtitles?.plan?.documentUrl, EN_VTT);

    const cmd = commands.at(-1);
    assert.equal(cmd?.subtitles?.mode, 'track', 'native engine received active sidecar track command');
    assert.equal(cmd?.subtitles?.resourceId, EN_ID);
    assert.equal(cmd?.subtitles?.resourceRevision, 1);
    assert.equal(cmd?.subtitles?.origin, 'sidecar');
    assert.equal(cmd?.subtitles?.documentUrl, `https://server.invalid${EN_VTT}`);
    assert.equal(cmd?.subtitles?.binding?.generation, 1);
  } finally {
    detachSurface();
    runtime.dispose();
  }
});

test('BUG-050: mid-playback Off clearing and English -> French -> English SRT switching immediately update native commands', async () => {
  const {runtime, commands, emitFact, flush} = directPlayHarness(EN_ID);
  const detachSurface = runtime.attachSurface({});
  try {
    await runtime.start({entry: movieEntry, target: movieEntry.playback, startIntent: 'start-over'});
    await flush();
    emitFact({type: 'ready', position: 10, duration: 180, paused: false});
    const pendingSeek = runtime.getSnapshot().playback.pendingSeek;
    if (pendingSeek) emitFact({type: 'seekApplied', seekRevision: pendingSeek.revision, position: pendingSeek.positionSeconds, paused: false});
    await flush();

    const fence = runtime.getSnapshot().fence!;
    assert.equal(runtime.getSnapshot().subtitles?.plan?.selected?.id, EN_ID);
    assert.equal(commands.at(-1)?.subtitles?.mode, 'track');
    assert.equal(commands.at(-1)?.subtitles?.documentUrl, `https://server.invalid${EN_VTT}`);

    // 1. Select Off -> native command immediately switches to mode: 'off' to clear English captions.
    await runtime.change(fence, {subtitleTrackId: null});
    await flush();
    assert.equal(runtime.getSnapshot().subtitles?.plan?.mode, 'off');
    assert.equal(runtime.getSnapshot().subtitles?.plan?.selected, null);
    assert.equal(commands.at(-1)?.subtitles?.mode, 'off', 'selecting Off immediately sends mode: off to native engine');

    // 2. Select French -> native command immediately replaces cues with French .vtt.
    await runtime.change(fence, {subtitleTrackId: FR_ID});
    await flush();
    assert.equal(runtime.getSnapshot().subtitles?.plan?.mode, 'track');
    assert.equal(runtime.getSnapshot().subtitles?.plan?.selected?.id, FR_ID);
    assert.equal(runtime.getSnapshot().subtitles?.plan?.documentUrl, FR_VTT);
    assert.equal(commands.at(-1)?.subtitles?.mode, 'track');
    assert.equal(commands.at(-1)?.subtitles?.resourceId, FR_ID);
    assert.equal(commands.at(-1)?.subtitles?.documentUrl, `https://server.invalid${FR_VTT}`);

    // 3. Direct switch French -> English without going through Off -> native command updates to English .vtt.
    await runtime.change(fence, {subtitleTrackId: EN_ID});
    await flush();
    assert.equal(runtime.getSnapshot().subtitles?.plan?.selected?.id, EN_ID);
    assert.equal(commands.at(-1)?.subtitles?.mode, 'track');
    assert.equal(commands.at(-1)?.subtitles?.resourceId, EN_ID);
    assert.equal(commands.at(-1)?.subtitles?.documentUrl, `https://server.invalid${EN_VTT}`);

    // 4. Hiding and restoring subtitle display keeps the latest selected track, never a stale one.
    runtime.setSubtitleDisplay(false);
    await flush();
    assert.equal(commands.at(-1)?.subtitles?.mode, 'off');
    runtime.setSubtitleDisplay(true);
    await flush();
    assert.equal(commands.at(-1)?.subtitles?.mode, 'track');
    assert.equal(commands.at(-1)?.subtitles?.resourceId, EN_ID);
  } finally {
    detachSurface();
    runtime.dispose();
  }
});

test('same-generation timing offset updates native command while progress ticks preserve plan identity and failure state', async () => {
  const {runtime, commands, emitFact, flush} = directPlayHarness(EN_ID);
  const detachSurface = runtime.attachSurface({});
  try {
    await runtime.start({entry: movieEntry, target: movieEntry.playback, startIntent: 'start-over'});
    await flush();
    emitFact({type: 'ready', position: 20, duration: 180, paused: false});
    const pendingSeek = runtime.getSnapshot().playback.pendingSeek;
    if (pendingSeek) emitFact({type: 'seekApplied', seekRevision: pendingSeek.revision, position: pendingSeek.positionSeconds, paused: false});
    await flush();

    const fence = runtime.getSnapshot().fence!;
    const planBeforeProgress = runtime.getSnapshot().subtitles?.plan;
    assert.ok(planBeforeProgress);

    // Native reports subtitle failure on English track; subsequent progress ticks must not clear it
    // or mint unnecessary replacement SubtitlePlan objects.
    emitFact({type: 'subtitleStatus', error: 'subtitle_unavailable'});
    assert.equal(runtime.getSnapshot().subtitleUnavailable, true);
    const commandCountBeforeProgress = commands.length;
    emitFact({type: 'progress', position: 21, duration: 180, paused: false});
    emitFact({type: 'progress', position: 22, duration: 180, paused: false});
    await flush();
    assert.equal(runtime.getSnapshot().subtitles?.plan, planBeforeProgress, 'progress ticks keep plan object reference stable');
    assert.equal(runtime.getSnapshot().subtitleUnavailable, true, 'progress ticks do not clear failure for current track');
    assert.equal(commands.length, commandCountBeforeProgress, 'progress ticks do not resend identical native commands');

    // Switching to French at the same generation mints a new plan and clears the stale English failure.
    await runtime.change(fence, {subtitleTrackId: FR_ID});
    await flush();
    assert.notEqual(runtime.getSnapshot().subtitles?.plan, planBeforeProgress);
    assert.equal(runtime.getSnapshot().subtitleUnavailable, undefined, 'switching tracks clears prior track failure');
    assert.equal(commands.at(-1)?.subtitles?.resourceId, FR_ID);

    // Nudging subtitle timing offset at the same generation updates offsetUs in the native command.
    await runtime.change(fence, {subtitleTrackId: FR_ID, subtitleOffsetMs: 500});
    await flush();
    assert.equal(runtime.getSnapshot().subtitles?.plan?.offsetUs, '500000');
    assert.equal(commands.at(-1)?.subtitles?.offsetUs, '500000');
  } finally {
    detachSurface();
    runtime.dispose();
  }
});
