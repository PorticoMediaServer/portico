import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bindReadingProgress, saveOnLeaving} from '../../src/screens/read/progress.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function reader() {
  const listeners = new Set<() => void>(), saves: number[] = [], sent: {path: string; method: string; page: number}[] = [], answers: (() => void)[] = [];
  let snapshot = {status: 'ready', sourceId: 'src', sourceRevision: 'rev', location: {format: 'pdf', page: 0, progression: 0}}, visibility = 'visible';
  const manifest = {itemId: 'itm_book', sourceId: 'src', revision: 'rev'};
  const document = Object.defineProperty(new EventTarget(), 'visibilityState', {get: () => visibility}), page = Object.assign(new EventTarget(), {document});
  const writer = bindReadingProgress({authority: {isCurrent: () => true} as never, reportError: () => {},
    controller: {subscribe: (listener: () => void) => {listeners.add(listener); return () => listeners.delete(listener);}, getSnapshot: () => snapshot} as never,
    session: {manifest, signal: new AbortController().signal, saveProgress: async (request: {location: {pageIndex: number}}) => {
      saves.push(request.location.pageIndex); await new Promise<void>(resolve => answers.push(resolve)); return {saved: true, progress: {revision: saves.length + 1}};
    }} as never,
    initial: {progress: {stale: false, revision: 1, location: {format: 'pdf', pageIndex: 0, progression: 0}}} as never});
  const off = saveOnLeaving(writer, manifest as never, {farewell: (path, method, body) => {sent.push({path, method, page: JSON.parse((body as {position: string}).position).pageIndex});}}, page as never);
  return {writer, saves, sent, off, answer: () => answers.shift()?.(),
    move: (to: number) => {snapshot = {...snapshot, location: {format: 'pdf', page: to, progression: to / 10}}; for (const listener of listeners) listener();},
    hide: () => {visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));}, show: () => {visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange'));},
    close: () => {page.dispatchEvent(new Event('pagehide'));}};
}

test('putting the reader away saves the last page turn at once', async () => {
  const f = reader(); f.move(3); assert.deepEqual(f.saves, []);
  f.hide(); assert.deepEqual(f.saves, [3]); f.answer(); await tick();
  f.show(); assert.deepEqual(f.saves, [3], 'coming back saves nothing'); assert.deepEqual(f.sent, []);
});

test('closing the page sends a place whose save was not answered, in a message that outlives the page', async () => {
  const f = reader(); f.move(4); f.hide(); f.close();
  assert.deepEqual(f.sent, [{path: '/v1/items/itm_book/state', method: 'PUT', page: 4}]); f.answer(); await tick();
  f.close(); assert.equal(f.sent.length, 1, 'a place the server has confirmed is not sent again');
});

test('a reader that was closed properly says nothing more', async () => {
  const f = reader(); f.move(5); f.off(); f.hide(); f.close();
  assert.deepEqual(f.saves, []); assert.deepEqual(f.sent, []);
});
