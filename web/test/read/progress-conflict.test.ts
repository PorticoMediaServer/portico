import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ReadingError} from '@portico/client-core';
import {bindReadingProgress} from '../../src/screens/read/progress.ts';

function harness({progress, saveProgress}: {
  progress?: (signal?: AbortSignal) => Promise<unknown>;
  saveProgress: (request: {expectedRevision: number; location: unknown}, signal?: AbortSignal) => Promise<unknown>;
}) {
  const listeners = new Set<() => void>(), errors: unknown[] = [];
  let snapshot = {status: 'ready', sourceId: 'src', sourceRevision: 'rev', location: {format: 'pdf', page: 0, progression: 0}};
  const controller = {subscribe: (listener: () => void) => {listeners.add(listener); return () => listeners.delete(listener);}, getSnapshot: () => snapshot};
  const move = (page: number) => {snapshot = {...snapshot, location: {format: 'pdf', page, progression: page / 10}}; for (const listener of listeners) listener();};
  const session = {manifest: {sourceId: 'src', revision: 'rev'}, signal: new AbortController().signal, saveProgress, ...(progress ? {progress} : {})};
  const writer = bindReadingProgress({controller: controller as never, session: session as never, authority: {isCurrent: () => true} as never,
    initial: {progress: {stale: false, revision: 1, location: {format: 'pdf', pageIndex: 0, progression: 0}}} as never,
    reportError: error => errors.push(error)});
  return {writer, move, errors};
}

test('HTTP 412 refreshes the server progress revision so subsequent saves succeed without blocking', async () => {
  const saves: {expectedRevision: number; pageIndex: number}[] = [];
  let reads = 0;
  const f = harness({
    progress: async () => {reads++; return {progress: {revision: 5, stale: false, location: {format: 'pdf', pageIndex: 2, progression: 0.2}}};},
    saveProgress: async request => {
      const location = request.location as {pageIndex: number};
      saves.push({expectedRevision: request.expectedRevision, pageIndex: location.pageIndex});
      if (request.expectedRevision < 5) throw new ReadingError('conflict', 412);
      return {saved: true, progress: {revision: request.expectedRevision + 1}};
    },
  });
  f.move(3); await f.writer.flush();
  assert.equal(reads, 1);
  assert.equal(f.writer.isBlocked(), false);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(saves, [{expectedRevision: 1, pageIndex: 3}, {expectedRevision: 5, pageIndex: 3}], 'conflict refreshes revision and retries the unsaved location');
  f.move(4); await f.writer.flush();
  assert.deepEqual(saves, [{expectedRevision: 1, pageIndex: 3}, {expectedRevision: 5, pageIndex: 3}, {expectedRevision: 6, pageIndex: 4}]);
  assert.equal(f.writer.isBlocked(), false);
  assert.deepEqual(f.errors, []);
  await f.writer.stop();
});

test('repeated HTTP 412 conflicts stop after the retry guard and surface the error', async () => {
  let reads = 0;
  const f = harness({
    progress: async () => {reads++; return {progress: {revision: reads + 1, stale: false, location: {format: 'pdf', pageIndex: 0, progression: 0}}};},
    saveProgress: async () => {throw new ReadingError('conflict', 412);},
  });
  for (let page = 1; page <= 4; page++) {f.move(page); await f.writer.flush();}
  assert.equal(reads, 3);
  assert.equal(f.writer.isBlocked(), true);
  assert.equal(f.errors.length, 1);
  assert.equal((f.errors[0] as ReadingError).status, 412);
  await f.writer.stop();
});

test('failed 412 recovery or missing progress reader blocks and reports cleanly', async () => {
  const recoveryError = new ReadingError('unavailable', 503);
  const failed = harness({
    progress: async () => {throw recoveryError;},
    saveProgress: async () => {throw new ReadingError('conflict', 412);},
  });
  failed.move(2); await failed.writer.flush();
  assert.equal(failed.writer.isBlocked(), true);
  assert.deepEqual(failed.errors, [recoveryError]);
  await failed.writer.stop();

  const noReader = harness({saveProgress: async () => {throw new ReadingError('conflict', 412);}});
  noReader.move(2); await noReader.writer.flush();
  assert.equal(noReader.writer.isBlocked(), true);
  assert.equal(noReader.errors.length, 1);
  await noReader.writer.stop();
});

test('A3 P1-11: stop() gives a newer pending page turn its own flush deadline after a slow prior save', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const savedPages: number[] = [];
  const pendingResolvers: Array<() => void> = [];
  const f = harness({
    saveProgress: (request, signal) => new Promise((resolve, reject) => {
      const page = (request.location as {pageIndex: number}).pageIndex;
      const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
      signal?.addEventListener('abort', onAbort, {once: true});
      pendingResolvers.push(() => {
        signal?.removeEventListener('abort', onAbort);
        savedPages.push(page);
        resolve({saved: true, progress: {revision: request.expectedRevision + 1}});
      });
    }),
  });
  // Page 8 starts flushing (debounce fires at 1500ms); takes 1800ms.
  f.move(8);
  t.mock.timers.tick(1500);
  assert.equal(pendingResolvers.length, 1);
  // At 1700ms into page 8's write, user turns to page 9; at 1800ms, user closes the book.
  t.mock.timers.tick(1700);
  f.move(9);
  const stopping = f.writer.stop();
  // Resolve slow page 8 at 1800ms -> page 9 starts with its OWN fresh 2000ms deadline (not just 200ms left!).
  t.mock.timers.tick(100);
  pendingResolvers.shift()!();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(pendingResolvers.length, 1, 'page 9 write started after page 8 completed');
  // Page 9 takes 500ms (which would have aborted under a shared 2000ms timer!).
  t.mock.timers.tick(500);
  pendingResolvers.shift()!();
  await stopping;
  assert.deepEqual(savedPages, [8, 9], 'both page 8 and page 9 saved cleanly before stop() resolved');
});

test('A3 P1-11: transient 503 preserves pending for retry and sync_pending (OutboxWaiting) never reports error or blocks', async () => {
  let attempts = 0;
  const saved: number[] = [];
  const transient = harness({
    saveProgress: async request => {
      attempts++;
      const page = (request.location as {pageIndex: number}).pageIndex;
      if (attempts === 1) throw new ReadingError('unavailable', 503);
      saved.push(page);
      return {saved: true, progress: {revision: request.expectedRevision + 1}};
    },
  });
  transient.move(5);
  await transient.writer.flush();
  assert.equal(attempts, 1);
  assert.equal(transient.errors.length, 1);
  assert.equal(transient.writer.isBlocked(), false);
  // Because page 5 stayed pending after transient 503, a later flush() or stop() retries page 5!
  await transient.writer.stop();
  assert.equal(attempts, 2);
  assert.deepEqual(saved, [5]);

  // sync_pending (OutboxWaiting): deferred offline write, not a fatal error.
  const offline = harness({
    saveProgress: async () => { throw new ReadingError('sync_pending'); },
  });
  offline.move(7);
  await offline.writer.flush();
  assert.deepEqual(offline.errors, [], 'sync_pending does not report an error');
  assert.equal(offline.writer.isBlocked(), false, 'sync_pending does not block future saves');
  await offline.writer.stop();
});
