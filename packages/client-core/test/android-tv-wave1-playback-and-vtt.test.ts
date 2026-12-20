import test from 'node:test';
import assert from 'node:assert/strict';
import {PlaybackService} from '../src/index.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';
import {V1QueuePlayer} from '../src/playback-v1/v1-queue-player.ts';
import {parseWebVtt} from '../src/playback-v1/webvtt.ts';
import {ContractError} from '../src/playback-v1/types.ts';
import type {V1Http} from '../src/playback-v1/http.ts';

function sessionBody(id: string, itemId: string, queueId: string, entryId: string) {
  return {
    id,
    kind: 'vod',
    state: 'playing',
    role: 'local',
    itemId,
    versionId: 'v1',
    queue: {queueId, entryId, position: 0},
    presentation: {
      generation: 1,
      mode: 'direct',
      url: `/v1/media/grant/${id}`,
      startPositionMs: 0,
      audio: {strategy: 'direct'},
    },
    lease: {expiresAt: new Date(Date.now() + 120_000).toISOString(), intervalMs: 15_000},
  };
}

function queueBody(queueId: string, entryId: string, itemId: string) {
  return {
    queue: {
      id: queueId,
      revision: 'rev-1',
      total: 1,
      remainingCount: 0,
      totalDurationMs: 60_000,
      durationKnown: true,
      repeat: 'off',
      shuffle: false,
      current: {entryId, position: 0},
      segments: [{id: 'seg-1', kind: 'items'}],
    },
    window: [{entryId, position: 0, itemId, kind: 'episode', available: true, durationMs: 60_000}],
  };
}

test('BUG-085: fresh beginQueueIntent retires a failed predecessor so Home Continue Watching play adopts cleanly', async t => {
  let queueCount = 0;
  let sessionCount = 0;
  const http: V1Http = {
    send: async ({method, path}) => {
      if (method === 'POST' && path === '/v1/queues') {
        queueCount++;
        return {status: 200, headers: {}, body: queueBody(`q-${queueCount}`, `e-${queueCount}`, 'ep-2')};
      }
      if (method === 'POST' && path === '/v1/playback/sessions') {
        sessionCount++;
        return {status: 200, headers: {}, body: sessionBody(`s-${sessionCount}`, 'ep-2', `q-${queueCount}`, `e-${queueCount}`)};
      }
      if (method === 'DELETE' && path.startsWith('/v1/playback/sessions/')) {
        return {status: 204, headers: {}, body: undefined};
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const api = createControllerTransport(http);
  const playback = new PlaybackService(api, () => 'device-req');
  const player = new V1QueuePlayer({
    http, api, playback,
    viewer: {serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof'},
  });
  t.after(() => { player.dispose(); playback.leave(); api.dispose(); });
  player.connect();

  // First start succeeds, then fails on the engine (landing on "Playback stopped at 0:00").
  await player.playItem('ep-2', undefined, undefined, undefined, undefined, undefined, {propagateError: true});
  const failedIntent = playback.getSnapshot().intentId;
  playback.fail(failedIntent, 'Playback could not continue. Please try again.');
  assert.equal(playback.getSnapshot().phase, 'error');

  // Pressing OK directly on Home Continue Watching for the same item must create a fresh queue,
  // retire the failed predecessor, and adopt the new session without throwing ContractError.
  await player.playItem('ep-2', undefined, undefined, undefined, undefined, undefined, {propagateError: true});
  assert.equal(queueCount, 2, 'failed session must not reuse restartCurrent shortcut');
  assert.equal(playback.getSnapshot().phase, 'starting');
  assert.equal(playback.getSnapshot().session?.id, 's-2');
});

test('BUG-085: propagateError does not throw spurious ContractError when an already-adopted session fails on the engine', async t => {
  const http: V1Http = {
    send: async ({method, path}) => {
      if (method === 'POST' && path === '/v1/queues') return {status: 200, headers: {}, body: queueBody('q-1', 'e-1', 'ep-1')};
      if (method === 'POST' && path === '/v1/playback/sessions') return {status: 200, headers: {}, body: sessionBody('s-1', 'ep-1', 'q-1', 'e-1')};
      if (method === 'DELETE') return {status: 204, headers: {}, body: undefined};
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const api = createControllerTransport(http);
  const playback = new PlaybackService(api, () => 'device-req');
  const player = new V1QueuePlayer({
    http, api, playback,
    viewer: {serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof'},
  });
  t.after(() => { player.dispose(); playback.leave(); api.dispose(); });
  player.connect();

  // Simulate the native engine immediately failing the adopted session as soon as it is installed.
  const off = playback.subscribe(() => {
    const snap = playback.getSnapshot();
    if (snap.session?.id === 's-1' && snap.phase === 'starting') {
      playback.fail(snap.intentId, 'Playback could not continue. Please try again.');
    }
  });
  t.after(off);

  // Adoption itself succeeded (session s-1 is owned by PlaybackService), so propagateError must NOT
  // throw a duplicate ContractError on top of the player recovery UI.
  await player.playItem('ep-1', undefined, undefined, undefined, undefined, undefined, {propagateError: true});
  assert.equal(playback.getSnapshot().session?.id, 's-1');
  assert.equal(playback.getSnapshot().phase, 'error');
});

test('BUG-085: propagateError still throws ContractError when session adoption genuinely fails', async t => {
  const http: V1Http = {
    send: async ({method, path}) => {
      if (method === 'POST' && path === '/v1/queues') return {status: 200, headers: {}, body: queueBody('q-1', 'e-1', 'ep-1')};
      if (method === 'POST' && path === '/v1/playback/sessions') {
        // Simulate another actor bumping PlaybackService intentId while start is in flight.
        playback.leave(false);
        return {status: 200, headers: {}, body: sessionBody('s-1', 'ep-1', 'q-1', 'e-1')};
      }
      if (method === 'DELETE') return {status: 204, headers: {}, body: undefined};
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const api = createControllerTransport(http);
  const playback = new PlaybackService(api, () => 'device-req');
  const player = new V1QueuePlayer({
    http, api, playback,
    viewer: {serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof'},
  });
  t.after(() => { player.dispose(); playback.leave(); api.dispose(); });
  player.connect();

  await assert.rejects(
    () => player.playItem('ep-1', undefined, undefined, undefined, undefined, undefined, {propagateError: true}),
    (err: unknown) => err instanceof ContractError && err.message.includes('queue playback adoption'),
  );
});

test('BUG-087: JS parseWebVtt decodes HTML numeric and named entities in a single pass', () => {
  const doc = parseWebVtt([
    'WEBVTT',
    '',
    '1',
    '00:00:01.000 --> 00:00:03.000',
    'Nous t&#39;attendions. &#x27;C&apos;est &#34;bon&quot;&#34; &amp;#39; &lt;ok&gt; &amp; fin.',
  ].join('\n'));
  assert.equal(doc.cues.length, 1);
  assert.equal(doc.cues[0]!.text, `Nous t'attendions. 'C'est "bon"" &#39; <ok> & fin.`);
});
