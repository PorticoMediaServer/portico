import test from 'node:test';
import assert from 'node:assert/strict';
import {AppState} from './react-native-stub.mjs';
import {MAX_JOURNAL_GROUPS, NativeAnnotationJournal, type NativeAnnotationSource} from '../src-next/screens/read/annotation-journal.ts';
import {NativeAnnotationSync} from '../src-next/screens/read/annotation-sync.ts';
import {bindNativeAnnotationFlush} from '../src-next/shell/annotation-flush.ts';

const identity = {serverId: 'server', accountId: 'account', profileId: 'profile'};
const viewer = {authority: 'local', role: 'member', ...identity};
const source = (id: number): NativeAnnotationSource => ({itemId: `item-${id}`, sourceId: `source-${id}`, sourceRevision: '1', format: 'epub'});
const content = (id: string): any => ({id, kind: 'highlight', text: 'quote', note: '', colour: 'yellow', location: {format: 'epub', cfi: 'epubcfi(/6/2)', section: 0, progression: .1}});
const edit = (id: string, observedAt = 1): any => ({id, delete: false, content: content(id), observedAt, baseRevision: 0, baseUpdatedAt: 0});
function records() {
  let held: unknown = null;
  return {read: () => held as any, change: async <T,>(_key: string, update: (raw: unknown) => {record: unknown; value: T}) => {
    const out = update(held === null ? null : JSON.parse(JSON.stringify(held))); held = out.record ?? null; return out.value;
  }} as const;
}
const settle = async () => {for (let i = 0; i < 12; i++) await new Promise(done => setImmediate(done));};

test('an offline edit is kept however many books were opened before it', async () => {
  const store = records(), journal = new NativeAnnotationJournal(store as any);
  for (let id = 0; id < MAX_JOURNAL_GROUPS; id++) await journal.cache(identity, source(id), 1, []);
  await journal.cache(identity, source(0), 2, []);
  await journal.enqueue(identity, source(100), edit('note'));
  const items = () => store.read().groups.map((group: any) => group.source.itemId);
  assert.equal(items().length, MAX_JOURNAL_GROUPS);
  assert.ok(items().includes('item-100')); assert.ok(!items().includes('item-1'), 'the book unread for longest gives up its cached page');
  assert.ok(items().includes('item-0'), 'one read again since keeps its page');
});

test('a queued edit is never dropped for room', async () => {
  const store = records(), journal = new NativeAnnotationJournal(store as any);
  for (let id = 0; id < MAX_JOURNAL_GROUPS; id++) await journal.enqueue(identity, source(id), edit(`note-${id}`));
  await journal.cache(identity, source(100), 1, []);
  assert.equal(store.read().groups.length, MAX_JOURNAL_GROUPS, 'a page that does not fit is not kept');
  await assert.rejects(journal.enqueue(identity, source(100), edit('late')), {message: 'native_annotation_journal_full'});
  assert.deepEqual(store.read().groups.map((group: any) => group.operations.length), Array(MAX_JOURNAL_GROUPS).fill(1));
  assert.deepEqual((await journal.list(identity)).length, MAX_JOURNAL_GROUPS, 'the record can still be read');
});

/** The server's highlights for each book, and which books were opened to reach them. */
function shell(journal: NativeAnnotationJournal) {
  const opened: string[] = [], server = new Map<string, any[]>(), revisions = new Map<string, number>();
  const session = {sessionFamilyId: 'family', viewer};
  const context: any = {session: () => session, current: () => true, authority: () => ({...identity, epoch: 'epoch', viewerFence: 'fence'}), api: {reading: () => ({
    versions: async (itemId: string) => ({versions: [{sourceId: itemId.replace('item', 'source')}]}), dispose() {},
    open: async ({itemId, sourceId}: {itemId: string; sourceId: string}) => {
      opened.push(itemId);
      const rows = server.get(itemId) ?? []; server.set(itemId, rows);
      return {signal: new AbortController().signal, manifest: {itemId, sourceId, revision: '1', canAnnotate: true}, close: async () => {},
        annotations: async () => ({sourceId, sourceRevision: '1', revision: revisions.get(itemId) ?? 0, entries: [...rows], nextCursor: ''}),
        mutateAnnotation: async ({operation: _operation, expectedRevision, ...body}: any) => {
          rows.push({...body, createdAt: 10, updatedAt: 10}); revisions.set(itemId, expectedRevision + 1); return {revision: expectedRevision + 1};
        }};
    },
  })}};
  return {opened, server, sync: new NativeAnnotationSync(context, journal)};
}

test('sending queued edits opens only the books that have one to send', async () => {
  const journal = new NativeAnnotationJournal(records() as any);
  await journal.cache(identity, source(1), 1, []);
  await journal.enqueue(identity, source(2), edit('sent'));
  await journal.enqueue(identity, source(3), edit('refused')); await journal.resolve(identity, source(3), [{id: 'refused', observedAt: 1, outcome: 'unresolved', reason: 'refused'}]);
  const f = shell(journal); await f.sync.flush();
  assert.deepEqual(f.opened, ['item-2']); assert.deepEqual(f.server.get('item-2')!.map(row => row.id), ['sent']);
  assert.deepEqual(f.sync.getSnapshot(), {phase: 'idle', queued: 1, unresolved: 1}, 'the edit the server settled against stays on the device');
});

test('the shell sends waiting edits at start, when the server answers again and when the app returns, with no reader open', async () => {
  const journal = new NativeAnnotationJournal(records() as any); await journal.enqueue(identity, source(1), edit('first'));
  const f = shell(journal), app = new Set<(state: string) => void>(), listeners = new Set<() => void>(); let state: 'reachable' | 'unreachable' = 'reachable';
  const prior = {listen: AppState.addEventListener, current: AppState.currentState};
  Object.assign(AppState, {currentState: 'active', addEventListener: (_name: string, listener: (state: string) => void) => {app.add(listener); return {remove: () => app.delete(listener)};}});
  try {
    const stop = bindNativeAnnotationFlush({} as any, {getSnapshot: () => state, subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};}}, f.sync);
    await settle(); assert.deepEqual(f.opened, ['item-1']);
    state = 'unreachable'; for (const listener of listeners) listener();
    await journal.enqueue(identity, source(2), edit('second')); for (const listener of app) listener('active'); await settle();
    assert.deepEqual(f.opened, ['item-1'], 'nothing is tried while the server is out of reach');
    state = 'reachable'; for (const listener of listeners) listener(); await settle();
    assert.deepEqual(f.opened, ['item-1', 'item-2']);
    await journal.enqueue(identity, source(3), edit('third')); for (const listener of app) listener('active'); await settle();
    assert.deepEqual(f.opened, ['item-1', 'item-2', 'item-3']);
    stop(); assert.equal(app.size + listeners.size, 0);
  } finally {Object.assign(AppState, {currentState: prior.current, addEventListener: prior.listen});}
});
