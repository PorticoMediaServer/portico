import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createReadingHost, connectReadingHost, type ReadingHostSession} from '../src/reading-host.ts';
import {parsePreferenceSnapshot} from '../src/preferences.ts';
import {ReadingError, type ReadingManifest} from '../src/reading.ts';
const preferences = parsePreferenceSnapshot(JSON.parse(readFileSync(new URL('fixtures/preferences.json', import.meta.url), 'utf8')).response.data);
function pair(format: 'pdf' | 'epub' | 'cbz' = 'pdf', beforeConnect?: (host: ReturnType<typeof createReadingHost>) => void,
  hint?: {hintSeen: boolean; onHintSeen: () => void}) {
  const life = new AbortController(), sent: string[] = [], calls: string[] = [];
  const payload = Uint8Array.from({length: 170003}, (_, i) => i % 251);
  const manifest: ReadingManifest = Object.freeze({sessionId: 'session', sourceId: 'asset', itemId: 'item', revision: 'a'.repeat(64), size: payload.length, format, metadata: {title: 'Actual title'},
    ...(format === 'epub' ? {resources: [{path: 'EPUB/chapter.xhtml', mime: 'application/xhtml+xml', size: payload.length}], spine: ['EPUB/chapter.xhtml']} : format === 'cbz' ? {pageNames: ['page.png']} : {})});
  let input: ((message: string) => void) | undefined, back = 0, settings = 0, current = true;
  const facade: ReadingHostSession = {manifest, signal: life.signal,
    async headPDF() {calls.push('head');},
    async readRange({start, endExclusive}, signal) {assert.equal(signal?.aborted, false); calls.push('range'); return payload.slice(start, endExclusive);},
    async readAsset() {calls.push('asset'); return payload.slice();},
    async page(index) {calls.push('page'); return {index, name: 'page.png', mime: 'image/png', bytes: payload.slice()};},
    async progress() {return {progress: null};}, async saveProgress() {calls.push('save'); return {progress: null, saved: false};},
  };
  const host = createReadingHost({session: facade, channel: 'captured_unique_channel', preferences: () => preferences, initialProgress: {progress: null}, current: () => current,
    send(message) {sent.push(message); input?.(message);}, onBack() {back++;}, onSettings() {settings++;}, ...hint});
  beforeConnect?.(host);
  const connection = connectReadingHost({send: host.receive, subscribe(listener) {input = listener; return () => {input = undefined;};}});
  return {connection, host, life, calls, payload, sent, facade, deliver(message: string) {input?.(message);}, get back() {return back;}, get settings() {return settings;}, retire() {current = false; host.dispose();}};
}
test('trusted bridge delivers actual source bytes in bounded chunks, metadata omission and confirmed preferences', async () => {
  for (const format of ['pdf', 'epub', 'cbz'] as const) {
    const f = pair(format), guest = await f.connection.ready;
    assert.equal(guest.session.manifest.metadata.author, undefined); assert.ok(Object.isFrozen(guest.session.manifest.metadata));
    let bytes: Uint8Array;
    if (format === 'pdf') {await guest.session.headPDF(); bytes = await guest.session.readRange({start: 100, endExclusive: 65000}); assert.deepEqual(bytes, f.payload.slice(100, 65000));}
    else if (format === 'epub') {bytes = await guest.session.readAsset('EPUB/chapter.xhtml'); assert.deepEqual(bytes, f.payload);}
    else {const page = await guest.session.page(0, {width: 320}); bytes = page.bytes; assert.equal(page.name, 'page.png'); assert.deepEqual(bytes, f.payload);}
    bytes[0] = 255; assert.equal(f.payload[0], 0);
    const chunks = f.sent.map(s => JSON.parse(s)).filter(m => m.kind === 'reply' && m.value?.bytes);
    assert.ok(chunks.length >= 2); assert.ok(chunks.every(m => m.value.bytes.length <= 65536));
    let confirmations = 0; const off = guest.preferences.subscribe(() => confirmations++);
    f.host.confirm(); assert.equal(confirmations, 1); assert.deepEqual(guest.preferences.getSnapshot(), preferences); off();
    await guest.openSettings(); await guest.back(); assert.equal(f.settings, 1); assert.equal(f.back, 1);
    const saved = await guest.session.saveProgress({expectedRevision: 0, location: format === 'epub' ? {format, progression: 0, cfi: 'epubcfi(/6/2!/4/1:0)'} : {format, progression: 0, pageIndex: 0}});
    assert.equal(saved.progress, null); assert.equal(saved.saved, false);
    guest.dispose(); f.host.dispose();
  }
});
test('range bounds and wrong channel fail before any facade I/O; retirement aborts the structural source', async () => {
  const f = pair(), guest = await f.connection.ready;
  await assert.rejects(guest.session.readRange({start: 0, endExclusive: 65537}), (error: unknown) => error instanceof ReadingError && error.code === 'invalid_range');
  f.host.receive(JSON.stringify({v: 1, channel: 'another_channel_name', kind: 'request', id: 100, method: 'head'}));
  assert.deepEqual(f.calls, []);
  f.retire(); assert.equal(guest.session.signal.aborted, true);
  await assert.rejects(guest.session.headPDF(), /cancelled/);
  guest.dispose();
});
test('caller cancellation aborts the actual in-flight facade callback and releases its transfer', async () => {
  const f = pair('epub'); let aborted = false;
  f.facade.readAsset = async (_path, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => {aborted = true; reject(new ReadingError('cancelled'));}, {once: true});
  });
  const guest = await f.connection.ready, caller = new AbortController();
  const pending = guest.session.readAsset('EPUB/chapter.xhtml', caller.signal);
  await new Promise<void>(resolve => setImmediate(resolve)); caller.abort();
  await assert.rejects(pending, /cancelled/); assert.equal(aborted, true);
  guest.dispose(); f.host.dispose();
});

test('a retained reader hidden before the handshake reports inactive to its first guest subscriber', async t => {
  const f = pair('pdf', host => host.setActive(false)), guest = await f.connection.ready;
  t.after(() => {guest.dispose(); f.host.dispose();});
  const states: boolean[] = [], off = guest.onActive(active => states.push(active));
  assert.deepEqual(states, [false]);
  f.host.setActive(true); assert.deepEqual(states, [false, true]);
  off(); f.host.setActive(false); assert.deepEqual(states, [false, true]);
  assert.deepEqual(f.calls, [], 'activity handoff starts no source, progress or Settings request');
});

test('activity received before a guest subscribes is replayed without accepting another channel or reviving a retired guest', async t => {
  const f = pair(), guest = await f.connection.ready;
  t.after(() => {guest.dispose(); f.host.dispose();});
  f.host.setActive(false); f.host.setActive(true); f.host.setActive(false);
  f.deliver(JSON.stringify({v: 1, channel: 'another_channel_name', kind: 'active', active: true}));
  const states: boolean[] = []; guest.onActive(active => states.push(active));
  assert.deepEqual(states, [false]);
  f.host.setActive(true); assert.deepEqual(states, [false, true]);
  f.retire(); f.host.setActive(false); guest.onActive(active => states.push(active));
  assert.equal(guest.session.signal.aborted, true); assert.deepEqual(states, [false, true]);
});

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

test('the first-run hint is the app\'s to remember: absent without a host memory, its seen fact at start, and Got it reaches only that host', async t => {
  const old = pair('epub'), oldGuest = await old.connection.ready;
  t.after(() => {oldGuest.dispose(); old.host.dispose();});
  assert.equal(oldGuest.hintSeen, undefined); assert.equal(oldGuest.markHintSeen, undefined);
  for (const seen of [false, true]) {
    let marks = 0;
    const f = pair('epub', undefined, {hintSeen: seen, onHintSeen: () => {marks++;}}), guest = await f.connection.ready;
    t.after(() => {guest.dispose(); f.host.dispose();});
    assert.equal(guest.hintSeen, seen);
    await guest.markHintSeen!();
    assert.equal(marks, 1);
    assert.deepEqual(f.calls, [], 'Got it reads nothing from the book');
  }
  old.host.receive(JSON.stringify({v: 1, channel: 'captured_unique_channel', kind: 'request', id: 99, method: 'hint-seen', args: {}}));
  await nextTurn();
  const replies = old.sent.map(value => JSON.parse(value)).filter(message => message.kind === 'reply' && message.id === 99);
  assert.equal(replies.length, 1); assert.ok(replies[0].error, 'a host with no memory answers Got it with an error, never a value');
});

test('a Reader that cannot start or read the book hands the reader back: the host closes and the app shows its own way out', async () => {
  const life = new AbortController();
  const manifest: ReadingManifest = Object.freeze({sessionId: 'session', sourceId: 'asset', itemId: 'item', revision: 'a'.repeat(64), size: 1, format: 'pdf', metadata: {title: 'Actual title'}});
  const facade: ReadingHostSession = {manifest, signal: life.signal, async headPDF() {}, async readRange() {return new Uint8Array();}, async readAsset() {return new Uint8Array();},
    async page(index) {return {index, name: 'p.png', mime: 'image/png', bytes: new Uint8Array()};}, async progress() {return {progress: null};}, async saveProgress() {return {progress: null, saved: false};}};
  let unavailable = 0, input: ((message: string) => void) | undefined;
  const host = createReadingHost({session: facade, channel: 'captured_unique_channel', preferences: () => preferences, initialProgress: {progress: null}, current: () => true,
    send(message) {input?.(message);}, onBack() {}, onSettings() {}, onUnavailable() {unavailable++;}});
  const connection = connectReadingHost({send: host.receive, subscribe(listener) {input = listener; return () => {input = undefined;};}});
  await connection.ready;
  connection.failed();
  assert.equal(unavailable, 1);
  // Once closed, a repeat (or a late one) changes nothing.
  host.receive(JSON.stringify({v: 1, kind: 'failed'}));
  assert.equal(unavailable, 1);
});

/** A comic whose page reads end only when the test says so, cancelled or not, as a native file read does. */
function slowPages(f: ReturnType<typeof pair>) {
  const reads: {index: number; end: () => void}[] = [];
  f.facade.page = async index => {
    await new Promise<void>(resolve => {reads.push({index, end: resolve});});
    return {index, name: 'page.png', mime: 'image/png', bytes: f.payload.slice()};
  };
  return reads;
}

test('a page asked for while a cancelled one is still letting go waits its turn and is delivered', async t => {
  const f = pair('cbz'), reads = slowPages(f), guest = await f.connection.ready;
  t.after(() => {guest.dispose(); f.host.dispose();});
  const first = new AbortController(), second = new AbortController();
  const abandoned = guest.session.page(0, {width: 320, signal: first.signal});
  await nextTurn(); first.abort(); await assert.rejects(abandoned, /cancelled/);
  // A second change of mind while the first read still holds the source leaves the third its turn too.
  const alsoAbandoned = guest.session.page(1, {width: 320, signal: second.signal});
  await nextTurn(); second.abort(); await assert.rejects(alsoAbandoned, /cancelled/);
  const wanted = guest.session.page(2, {width: 320});
  await nextTurn();
  assert.deepEqual(reads.map(read => read.index), [0], 'the source never carries two reads at once');
  reads[0]!.end(); await nextTurn();
  assert.deepEqual(reads.map(read => read.index), [0, 2], 'a read cancelled while it waited is never started');
  reads[1]!.end();
  assert.deepEqual((await wanted).bytes, f.payload);
  assert.equal(f.sent.some(message => message.includes('bridge_busy')), false);
});

test('a read beside one that is still wanted is refused, and a retired host answers no waiting read', async t => {
  const f = pair('cbz'), reads = slowPages(f), guest = await f.connection.ready;
  t.after(() => {guest.dispose(); f.host.dispose();});
  const request = (id: number, index: number) => f.host.receive(JSON.stringify({v: 1, channel: 'captured_unique_channel', kind: 'request', id, method: 'page', args: {index, width: 320}}));
  request(100, 0); await nextTurn(); request(101, 1); await nextTurn();
  assert.deepEqual(f.sent.map(message => JSON.parse(message)).find(message => message.id === 101)?.error, {code: 'bridge_busy'});
  f.host.receive(JSON.stringify({v: 1, channel: 'captured_unique_channel', kind: 'cancel', id: 100}));
  request(102, 2); await nextTurn(); f.retire(); reads[0]!.end(); await nextTurn();
  assert.deepEqual(reads.map(read => read.index), [0], 'the waiting read does not start for a retired host');
});

const requestsOf = (messages: readonly string[], method: string) => messages.map(message => JSON.parse(message)).filter(message => message.kind === 'request' && message.method === method);
/** A book read by range from a source that has bytes or, as a downloaded one does, checked base64. */
function ranges(file: Uint8Array, encoded: boolean) {
  const toHost: string[] = [], toGuest: string[] = [], life = new AbortController();
  const manifest: ReadingManifest = Object.freeze({sessionId: 'session', sourceId: 'asset', itemId: 'item', revision: 'a'.repeat(64), size: file.length, format: 'cbz', metadata: {title: 'Actual title'}, wholeFile: true});
  const facade: ReadingHostSession = {manifest, signal: life.signal, async headPDF() {}, async readRange({start, endExclusive}) {return file.slice(start, endExclusive);},
    ...(encoded ? {async readRangeEncoded({start, endExclusive}: {start: number; endExclusive: number}) {return Buffer.from(file.subarray(start, endExclusive)).toString('base64');}} : {}),
    async readAsset() {return new Uint8Array();}, async page() {throw new ReadingError('invalid_format');}, async progress() {return {progress: null};}, async saveProgress() {return {progress: null, saved: false};}};
  let input: ((message: string) => void) | undefined, intercept: (message: string) => string = message => message;
  const host = createReadingHost({session: facade, channel: 'captured_unique_channel', preferences: () => preferences, initialProgress: {progress: null}, current: () => true,
    send(message) {toGuest.push(message); input?.(intercept(message));}, onBack() {}, onSettings() {}});
  const connection = connectReadingHost({send(message) {toHost.push(message); host.receive(message);}, subscribe(listener) {input = listener; return () => {input = undefined;};}});
  return {facade, host, connection, toHost, toGuest, alter: (change: typeof intercept) => {intercept = change;}};
}
const noise = (length: number) => {let x = 123456789; return Uint8Array.from({length}, () => {x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 255;});};

test('base64 a source has already checked reaches the guest as the same chunks and the same bytes as an encode of its bytes', async t => {
  const file = noise(2_300_001), plain = ranges(file, false), encoded = ranges(file, true);
  encoded.facade.readRange = async () => {throw new Error('the bytes are not asked for as well');};
  const [a, b] = await Promise.all([plain.connection.ready, encoded.connection.ready]);
  t.after(() => {for (const side of [plain, encoded]) {side.connection.dispose(); side.host.dispose();}});
  // Every remainder of three on each side of a chunk boundary, then the whole file as a comic page is read.
  const wanted = [1, 2, 3, 4, 5, 6, 49150, 49151, 49152, 49153, 49154, 49155, 65534, 65535, 65536].map(length => ({start: 7, endExclusive: 7 + length}));
  for (let start = 0; start < file.length; start += 65536) wanted.push({start, endExclusive: Math.min(file.length, start + 65536)});
  for (const range of wanted) {
    const bytes = await b.session.readRange(range);
    assert.deepEqual(bytes, await a.session.readRange(range)); assert.deepEqual(bytes, file.slice(range.start, range.endExclusive));
  }
  assert.deepEqual(encoded.toGuest, plain.toGuest, 'the guest cannot tell the two apart');
});

test('a source that could not join its base64 hands over bytes, and an empty read is empty', async t => {
  const file = noise(50_000), f = ranges(file, true), guest = await f.connection.ready;
  t.after(() => {f.connection.dispose(); f.host.dispose();});
  f.facade.readRangeEncoded = async ({start, endExclusive}) => file.slice(start, endExclusive);
  assert.deepEqual(await guest.session.readRange({start: 0, endExclusive: 50_000}), file);
  f.facade.readRangeEncoded = async () => '';
  assert.deepEqual(await guest.session.readRange({start: 0, endExclusive: 1}), new Uint8Array());
  assert.equal(requestsOf(f.toHost, 'release').length, 1, 'an empty transfer has no last chunk, so only the release ends it');
  f.facade.readRangeEncoded = async () => 'not*';
  await assert.rejects(guest.session.readRange({start: 0, endExclusive: 3}), {code: 'invalid_bridge'});
});

test('a transfer read to its end sends no release, and the next read starts at once', async t => {
  for (const encoded of [false, true]) {
    const file = noise(200_000), f = ranges(file, encoded), guest = await f.connection.ready;
    t.after(() => {f.connection.dispose(); f.host.dispose();});
    for (let start = 0; start < file.length; start += 65536) await guest.session.readRange({start, endExclusive: Math.min(file.length, start + 65536)});
    assert.equal(requestsOf(f.toHost, 'range').length, 4); assert.equal(requestsOf(f.toHost, 'release').length, 0);
    assert.equal(f.toGuest.some(message => JSON.parse(message).error), false);
  }
});

test('a transfer cut short, by a damaged chunk or by the reader leaving, is still released and leaves the bridge free', async t => {
  const file = noise(65536), f = ranges(file, true), guest = await f.connection.ready;
  t.after(() => {f.connection.dispose(); f.host.dispose();});
  const range = {start: 0, endExclusive: 65536};
  f.alter(message => {const data = JSON.parse(message); if (data.value?.offset === 0) data.value.bytes = '*' + data.value.bytes.slice(1); return JSON.stringify(data);});
  await assert.rejects(guest.session.readRange(range), {code: 'invalid_bridge'});
  const [failed] = requestsOf(f.toHost, 'range');
  assert.deepEqual(requestsOf(f.toHost, 'release').map(message => message.args), [{transfer: failed.id}]);
  const caller = new AbortController();
  f.alter(message => {if (JSON.parse(message).value?.offset === 0) caller.abort(); return message;});
  await assert.rejects(guest.session.readRange(range, caller.signal), {code: 'cancelled'});
  assert.deepEqual(requestsOf(f.toHost, 'release').map(message => message.args.transfer), requestsOf(f.toHost, 'range').map(message => message.id));
  f.alter(message => message);
  assert.deepEqual(await guest.session.readRange(range), file);
  assert.equal(requestsOf(f.toHost, 'release').length, 2);
});
