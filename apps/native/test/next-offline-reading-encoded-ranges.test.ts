import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {offlineModule} from './helpers/offline-module.mjs';
import {NativeModules, Platform} from './react-native-stub.mjs';
import {createReadingHost, connectReadingHost} from '../../../packages/client-core/src/reading-host';
import {parsePreferenceSnapshot} from '../../../packages/client-core/src/preferences';

// A downloaded comic is read through the real reading module and the real bridge; only the native file reader is a stand-in.
const native = NativeModules.PorticoDownloads as Record<string, any>;
let file = new Uint8Array();
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const answer = async (_handle: string, _operation: number, offset: number, length: number) => base64(file.subarray(offset, offset + length));
native.publicationOpen = async () => file.length; native.publicationRead = answer;
native.publicationMember = native.publicationMemberRead = async () => {throw new Error('unexpected member read');};
native.publicationCancel = () => {}; native.publicationClose = () => {};
const reading = await offlineModule(new URL('../src-next/platform/offline-reading.ts', import.meta.url), {
  'react-native': {NativeModules, Platform}, './server-connections': {nativeRouteCrypto: {random: (length: number) => new Uint8Array(length), sha256: async () => new Uint8Array(32)}},
});
const {publicationChunk, joinPublicationChunks} = reading;
const noise = (length: number) => {let x = 987654321; return Uint8Array.from({length}, () => {x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 255;});};
const open = () => reading.openDownloadedBook({id: 'copy', owner: 'owner', digest: 'c'.repeat(64), bytes: file.length, itemId: 'comic', versionId: 'version', revision: '0123456789abcdef', format: 'cbz', title: 'A Comic',
  current: () => true, signal: new AbortController().signal, onClose() {}, progress: async () => ({progress: null}), save: async () => ({saved: false, progress: null}), notes: {list: () => [], change: async () => {}}});
const refused = {code: 'reading_unavailable'};

test('a downloaded comic page of 2.3 MB reaches the reader byte for byte, with the native text never decoded on the way', async t => {
  file = noise(2_300_000);
  const session = await open(), preferences = parsePreferenceSnapshot(JSON.parse(readFileSync(new URL('../../../packages/client-core/test/fixtures/preferences.json', import.meta.url), 'utf8')).response.data);
  let input: ((message: string) => void) | undefined; const methods: string[] = [];
  const host = createReadingHost({session, channel: 'captured_unique_channel', preferences: () => preferences, initialProgress: {progress: null}, current: () => true, send: message => input?.(message), onBack() {}, onSettings() {}});
  const connection = connectReadingHost({send: message => {methods.push(JSON.parse(message).method); host.receive(message);}, subscribe: listener => {input = listener; return () => {input = undefined;};}});
  t.after(async () => {connection.dispose(); host.dispose(); await session.close();});
  const guest = await connection.ready, decoded = t.mock.method(globalThis, 'atob');
  for (let start = 0; start < file.length; start += 65536) {
    const endExclusive = Math.min(file.length, start + 65536);
    assert.deepEqual(await guest.session.readRange({start, endExclusive}), file.slice(start, endExclusive));
  }
  assert.equal(decoded.mock.callCount(), 0); assert.equal(methods.filter(method => method === 'release').length, 0);
});

test('a range is the same bytes as text or decoded, for every remainder of three on either side of a native read', async () => {
  file = noise(70_000);
  const session = await open();
  for (const length of [1, 2, 3, 4, 5, 6, 49151, 49152, 49153, 49154, 49155, 65535, 65536]) {
    const range = {start: 11, endExclusive: 11 + length}, expected = file.slice(11, 11 + length);
    assert.deepEqual(await session.readRange(range), expected);
    assert.equal(await session.readRangeEncoded(range), base64(expected));
  }
  for (const range of [{start: 0, endExclusive: 0}, {start: 0, endExclusive: 65537}, {start: 69_999, endExclusive: 70_001}]) await assert.rejects(session.readRangeEncoded(range), {code: 'invalid_range'});
  await session.close(); await assert.rejects(session.readRangeEncoded({start: 0, endExclusive: 1}), {code: 'cancelled'});
});

test('text that is not the one base64 encoding of the bytes asked for is refused', async t => {
  assert.equal(publicationChunk('', 0), '');
  const malformed: [unknown, number][] = [[undefined, 3], [null, 0], ['AAAA', 0], ['', 1], ['AAA', 3], ['AAAAA', 3], ['AAAA', 6], ['AAAAAAAA', 3],
    ['AA*A', 3], ['AA-A', 3], ['AA_A', 3], ['AA A', 3], ['AAA\n', 3], ['AAAé', 3],
    ['AAA=', 3], ['AA==', 3], ['AAAA', 2], ['AA==', 2], ['AAA=', 1], ['AAAA', 1], ['A===', 1], ['A=A=', 2], ['=AAA', 3], ['AA==AAAA', 6], ['AAA=AAAA', 6]];
  for (const [value, length] of malformed) assert.throws(() => publicationChunk(value, length), refused, JSON.stringify([value, length]));
  // Exactly the texts an encoder writes: any other last character has bits set that belong to no byte.
  for (const last of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') for (const [text, length] of [[`A${last}==`, 1], [`AA${last}=`, 2], [`AAA${last}`, 3]] as const) {
    if (Buffer.from(text, 'base64').toString('base64') === text) assert.equal(publicationChunk(text, length), text);
    else assert.throws(() => publicationChunk(text, length), refused, text);
  }
  file = noise(65536); const session = await open();
  t.after(async () => {native.publicationRead = answer; await session.close();});
  // Either native read of a range, damaged, fails the whole range in both forms.
  for (const damaged of [0, 49152]) {
    native.publicationRead = async (handle: string, operation: number, offset: number, length: number) => {const text = await answer(handle, operation, offset, length); return offset === damaged ? '*' + text.slice(1) : text;};
    for (const read of [session.readRange, session.readRangeEncoded]) await assert.rejects(read({start: 0, endExclusive: 65536}), refused);
  }
});

test('chunks join as text only where three-byte groups meet; any other split comes back as its bytes', () => {
  const split = (bytes: Uint8Array, ...sizes: number[]) => {let at = 0; return sizes.map(length => {const text = base64(bytes.subarray(at, at + length)); at += length; return {text, length};});};
  const bytes = noise(20);
  assert.equal(joinPublicationChunks([]), ''); assert.equal(joinPublicationChunks(split(bytes, 0)), '');
  for (const sizes of [[20], [3, 17], [9, 9, 2], [18, 2], [3, 0, 17]]) assert.equal(joinPublicationChunks(split(bytes, ...sizes)), base64(bytes), String(sizes));
  for (const sizes of [[1, 19], [2, 18], [10, 10], [3, 4, 13], [16, 4]]) assert.deepEqual(joinPublicationChunks(split(bytes, ...sizes)), bytes, String(sizes));
});
