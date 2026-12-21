import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineTvWebPlatform} from '../../src/platform/adapter.ts';
import genericAdapter from '../../src/platform/default-adapter.ts';
import {tvWebInstallationHost} from '../../src/platform/installation.ts';

const families = [
  defineTvWebPlatform({...genericAdapter, platformId: 'webos', deviceKindName: 'LG TV', deviceNoun: 'device.noun.lgTV'}),
  defineTvWebPlatform({...genericAdapter, platformId: 'tizen', deviceKindName: 'Samsung TV', deviceNoun: 'device.noun.samsungTV'}),
  defineTvWebPlatform({...genericAdapter, platformId: 'xbox', deviceKindName: 'Xbox', deviceNoun: 'device.noun.xbox'}),
];

test('each family signs in under its own platform word, never as a Fire TV', () => {
  assert.deepEqual(families.map(adapter => tvWebInstallationHost(adapter).platform()), ['webos', 'tizen', 'xbox']);
  assert.equal(tvWebInstallationHost(genericAdapter).platform(), 'tv-web');
});

test('the installation is named by the set, else its model, else the family\'s product name', () => {
  const host = tvWebInstallationHost(families[0]!);
  assert.deepEqual(host.description({deviceName: ' Living Room ', model: 'OLED55C2', appVersion: '0.1.0'}), {name: 'Living Room', appVersion: '0.1.0'});
  assert.deepEqual(host.description({deviceName: '', model: 'OLED55C2', appVersion: '0.1.0'}), {name: 'OLED55C2', appVersion: '0.1.0'});
  assert.deepEqual(host.description({deviceName: '', model: '', appVersion: '0.1.0'}), {name: 'LG TV', appVersion: '0.1.0'});
});

test('metadata the server would refuse is refused here first', () => {
  const host = tvWebInstallationHost(families[1]!);
  for (const raw of [null, {deviceName: 'TV'}, {deviceName: 'TV', appVersion: ''}, {deviceName: 'TV', appVersion: '1 0'}, {deviceName: 'a\nb', appVersion: '1'}]) {
    assert.throws(() => host.description(raw), {code: 'invalid_installation_metadata'});
  }
});
