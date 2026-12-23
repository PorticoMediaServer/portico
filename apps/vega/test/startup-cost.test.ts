/**
 * What a launch pays on the JavaScript thread. A television runs this code some twenty times
 * slower than a computer, so the work itself is counted, not the time it takes here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {ed25519} from '@noble/curves/ed25519';
import {KeplerFileSystem} from '@amazon-devices/kepler-file-system';
import {base64Url} from '../src/bridge/encoding.ts';
import {PorticoNetwork} from '../src/bridge/network.ts';
import {readRecord, writeRecord} from '../src/bridge/storage.ts';

const bytes = (hex: string) => new Uint8Array(hex.match(/../g)!.map(pair => parseInt(pair, 16)));

test('the first signature check of a launch does not build the curve\'s large table', async () => {
  // RFC 8032, section 7.1, test 2.
  const key = base64Url(bytes('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c'));
  const signature = bytes('92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00');
  const point = ed25519.Point.prototype as unknown as Record<'add' | 'double', (...values: unknown[]) => unknown>;
  const {add, double} = point;
  let steps = 0;
  point.add = function (...values) { steps++; return add.apply(this, values); };
  point.double = function (...values) { steps++; return double.apply(this, values); };
  try {
    assert.equal(await PorticoNetwork.verify(key, base64Url(signature), base64Url(bytes('72'))), true);
    const first = steps;
    // The library's own table alone takes more than 4,000.
    assert.ok(first > 0 && first < 1500, `the first check took ${first} curve steps`);
    steps = 0;
    assert.equal(await PorticoNetwork.verify(key, base64Url(signature), base64Url(bytes('72'))), true);
    assert.ok(steps < first, `the next took ${steps}`);
    signature[0] ^= 1;
    assert.equal(await PorticoNetwork.verify(key, base64Url(signature), base64Url(bytes('72'))), false);
    signature[0] ^= 1;
    assert.equal(await PorticoNetwork.verify(key, base64Url(signature), base64Url(bytes('73'))), false);
  } finally { Object.assign(point, {add, double}); }
});

test('a record that was checked once is still read from its file, and damage to it is still found', async () => {
  const files = KeplerFileSystem as unknown as {writeStringToFile: (path: string, text: string, encoding: string) => Promise<void>; readFileAsString: (path: string, encoding: string) => Promise<string>};
  const write = files.writeStringToFile;
  const written: [string, string][] = [];
  files.writeStringToFile = async (path, text, encoding) => { written.push([path, text]); await write(path, text, encoding); };
  try {
    await writeRecord('queues', 'startup-cost', '{"n":1}');
    const [path, text] = written.at(-1)!;
    assert.equal(await readRecord('queues', 'startup-cost'), '{"n":1}');
    // Changed under the app, with the length kept: the checksum no longer matches.
    await write(path, text.replace('{"n":1}', '{"n":7}'), 'UTF-8');
    assert.equal(await readRecord('queues', 'startup-cost'), null);
    await assert.rejects(readRecord('queues', 'startup-cost', {strict: true}));
    // Whole again.
    await write(path, text, 'UTF-8');
    assert.equal(await readRecord('queues', 'startup-cost', {strict: true}), '{"n":1}');
    // Written and removed as before.
    await writeRecord('queues', 'startup-cost', '{"n":2}');
    assert.equal(await readRecord('queues', 'startup-cost'), '{"n":2}');
    await writeRecord('queues', 'startup-cost', null);
    assert.equal(await readRecord('queues', 'startup-cost', {strict: true}), null);
  } finally { files.writeStringToFile = write; }
});
