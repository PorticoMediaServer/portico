import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capabilityDocumentProblem} from '../../../../packages/client-core/src/client-profile.ts';
import {enUS} from '../../../../packages/i18n/src/index.ts';
import {remoteKeyOf} from '../../../tv-web/src/input/keymap.ts';
import {adapterProblem} from '../../../tv-web/src/platform/adapter.ts';
import adapter, {webosRemoteKeymap} from '../../src/platform.ts';

test('the LG adapter is one the core accepts, frozen', () => {
  assert.equal(adapterProblem(adapter), undefined);
  assert.ok(Object.isFrozen(adapter));
});

test('it names an LG TV, with the LG noun from the catalogue', () => {
  assert.equal(adapter.platformId, 'webos');
  assert.equal(adapter.deviceKindName, 'LG TV');
  assert.equal(adapter.deviceNoun, 'device.noun.lgTV');
  assert.equal(enUS[adapter.deviceNoun], 'LG TV');
});

test('LG\'s remote codes: Back 461, the media keys and the colour keys', () => {
  const key = (keyCode: number) => remoteKeyOf(webosRemoteKeymap, {keyCode});
  assert.equal(key(461), 'back');
  assert.equal(key(415), 'play');
  assert.equal(key(19), 'pause');
  assert.equal(key(413), 'stop');
  assert.equal(key(417), 'fastForward');
  assert.equal(key(412), 'rewind');
  assert.deepEqual([403, 404, 405, 406].map(key), ['red', 'green', 'yellow', 'blue']);
  assert.deepEqual([37, 38, 39, 40, 13].map(key), ['left', 'up', 'right', 'down', 'select']);
  assert.equal(adapter.keymap, webosRemoteKeymap);
});

test('other families\' Back codes are not LG\'s', () => {
  assert.equal(remoteKeyOf(webosRemoteKeymap, {keyCode: 10009}), undefined);
  assert.equal(remoteKeyOf(webosRemoteKeymap, {keyCode: 196}), undefined);
  // The cursor's own codes are the Magic Remote's (magic-remote.ts), never a remote key.
  assert.equal(remoteKeyOf(webosRemoteKeymap, {keyCode: 1536}), undefined);
  assert.equal(remoteKeyOf(webosRemoteKeymap, {keyCode: 1537}), undefined);
});

test('the Magic Remote points, no game controller; titles through hls.js, live through the Fire TV reader', () => {
  assert.equal(adapter.pointer, true);
  assert.equal(adapter.gamepad, false);
  assert.deepEqual(adapter.playback, {streamReader: 'hls.js', liveStreamReader: 'portico'});
});

test('records go to a store with the core\'s memory fallback (no localStorage under Node)', () => {
  const storage = adapter.storage;
  assert.ok(storage);
  storage.setItem('portico.test', 'kept');
  assert.equal(storage.getItem('portico.test'), 'kept');
  storage.removeItem('portico.test');
  assert.equal(storage.getItem('portico.test'), null);
  assert.equal(typeof storage.persistent, 'boolean');
});

test('the declared document is LG\'s table for this set, and one the server accepts', () => {
  const document = adapter.capabilityProfile({model: 'OLED55C1PUB', osVersion: '6.3.0', chromium: 79});
  assert.equal(capabilityDocumentProblem(document), null);
  assert.equal(document.client.family, 'webos');
  assert.equal(document.client.platform, 'webos');
  assert.equal(document.client.form, 'tv');
  assert.equal(document.client.model, 'OLED55C1PUB');
  assert.equal(document.client.osVersion, '6.3.0');
  assert.equal(document.client.app, 'portico-tv-web');
  assert.deepEqual(document.engines.native.audioPassthrough?.map(format => format.codec), ['ac3', 'eac3']);
});

test('a set that said nothing still gets a document the server accepts', () => {
  const document = adapter.capabilityProfile({});
  assert.equal(capabilityDocumentProblem(document), null);
  assert.equal(document.client.model, undefined);
  assert.equal(document.client.osVersion, undefined);
});
