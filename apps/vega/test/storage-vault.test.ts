import test from 'node:test';
import assert from 'node:assert/strict';
import {KeplerFileSystem} from '@amazon-devices/kepler-file-system';
import {base64, fromBase64} from '../src/bridge/encoding.ts';
import {readRecord, writeRecord} from '../src/bridge/storage.ts';
import {profileTrust} from '../src/bridge/profile-trust.ts';
import {createRemoteEventTranslator, type TVRemoteEvent} from '../src/shims/tv-events.ts';

const code = (error: unknown) => (error as {code?: string}).code;

test('fromBase64 rejects malformed padding and non-zero trailing bits while accepting valid base64', () => {
  assert.deepEqual(fromBase64(''), new Uint8Array(0));
  assert.deepEqual(fromBase64(base64(new Uint8Array([1, 2, 3, 4]))), new Uint8Array([1, 2, 3, 4]));
  assert.deepEqual(fromBase64('AA=='), new Uint8Array([0]));
  assert.deepEqual(fromBase64('AA'), new Uint8Array([0]));
  assert.deepEqual(fromBase64('AAA='), new Uint8Array([0, 0]));
  for (const bad of ['====', 'AA===', 'AA=', 'AAA==', 'AAAA=', 'AB==', 'A', 'A===']) {
    assert.equal(fromBase64(bad), null, `expected null for ${bad}`);
  }
});

test('two-slot storage recovers intact sibling slot when a torn slot throws on UTF-8 read', async () => {
  const written: string[] = [];
  const origWrite = KeplerFileSystem.writeStringToFile;
  const origRead = KeplerFileSystem.readFileAsString;
  KeplerFileSystem.writeStringToFile = async (path, text, enc) => {
    written.push(path);
    return origWrite(path, text, enc);
  };
  try {
    await writeRecord('queues', 'torn-slot-test', '{"ok":1}');
    const intact = written.at(-1)!;
    const sibling = intact.endsWith('.a') ? intact.slice(0, -2) + '.b' : intact.slice(0, -2) + '.a';
    await origWrite(sibling, 'partial-bytes', 'UTF-8');
    KeplerFileSystem.readFileAsString = async (path, enc) => {
      if (path === sibling) throw new Error('invalid UTF-8');
      return origRead(path, enc);
    };
    assert.equal(await readRecord('queues', 'torn-slot-test'), '{"ok":1}');
    assert.equal(await readRecord('queues', 'torn-slot-test', {strict: true}), '{"ok":1}');
  } finally {
    KeplerFileSystem.writeStringToFile = origWrite;
    KeplerFileSystem.readFileAsString = origRead;
  }
});

test('strict storage and profileTrust.unlock fail closed with secure_storage on damaged or corrupt records', async () => {
  const written: string[] = [];
  const origWrite = KeplerFileSystem.writeStringToFile;
  KeplerFileSystem.writeStringToFile = async (path, text, enc) => {
    written.push(path);
    return origWrite(path, text, enc);
  };
  try {
    const installId = await profileTrust.installation();
    const scope = JSON.stringify(['portico-profile-trust-v1', 'local', 'acc1', 'srv1', 'prof1', installId]);
    const missingScope = JSON.stringify(['portico-profile-trust-v1', 'local', 'acc1', 'srv1', 'missing-prof', installId]);
    await assert.rejects(profileTrust.unlock(missingScope, ''), e => code(e) === 'profile_trust_missing');

    const metadata = JSON.stringify({
      authority: 'local', accountId: 'acc1', serverId: 'srv1', profileId: 'prof1', installationId: installId,
      profileName: 'Living Room', serverName: 'Home', serverUrl: 'http://home.test:32500',
      pinRequired: false, expiresAtMs: Date.now() + 86400_000,
    });
    const before = written.length;
    await profileTrust.save(scope, metadata, JSON.stringify({proof: 'secret'}), '');
    const profileSlot = written.slice(before).find(p => p.includes('portico.profile-trust.'))!;
    assert.ok(profileSlot);

    // Corrupting the single committed slot must reject as secure_storage, never profile_trust_missing.
    await origWrite(profileSlot, 'v1 999 deadbeef\ncorrupted', 'UTF-8');
    await assert.rejects(profileTrust.unlock(scope, ''), e => code(e) === 'secure_storage');
  } finally {
    KeplerFileSystem.writeStringToFile = origWrite;
  }
});

test('remote key translator isolates physical Menu from Back, suppresses late Back release after keyboard, and preserves tag', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const events: TVRemoteEvent[] = [];
  let keyboardBack = false;
  const translator = createRemoteEventTranslator(event => events.push(event), () => keyboardBack);

  // Physical Menu / context_menu must never become Apple TV menu (Back).
  translator.translate({eventType: 'menu', eventKeyAction: 0, tag: 7});
  translator.translate({eventType: 'menu', eventKeyAction: 1, tag: 7});
  translator.translate({eventType: 'context_menu', eventKeyAction: 0, tag: 7});
  translator.translate({eventType: 'context_menu', eventKeyAction: 1, tag: 7});
  assert.deepEqual(events, []);

  // Physical Back translates to Apple TV menu.
  translator.translate({eventType: 'back', eventKeyAction: 0, tag: 9});
  translator.translate({eventType: 'back', eventKeyAction: 1, tag: 9});
  assert.deepEqual(events, [{eventType: 'menu', tag: 9}]);

  // Back pressed down while keyboard owns Back must not emit a phantom Back if released after keyboard closes.
  events.length = 0;
  keyboardBack = true;
  translator.translate({eventType: 'back', eventKeyAction: 0, tag: 9});
  keyboardBack = false;
  t.mock.timers.tick(600);
  translator.translate({eventType: 'back', eventKeyAction: 1, tag: 9});
  assert.deepEqual(events, []);

  // Select tap and long press preserve tag.
  translator.translate({eventType: 'enter', eventKeyAction: 0, tag: 42});
  t.mock.timers.tick(500);
  translator.translate({eventType: 'enter', eventKeyAction: 1, tag: 42});
  assert.deepEqual(events, [
    {eventType: 'longSelect', eventKeyAction: 0, tag: 42},
    {eventType: 'longSelect', eventKeyAction: 1, tag: 42},
  ]);

  translator.reset();
});
