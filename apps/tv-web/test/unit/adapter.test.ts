import assert from 'node:assert/strict';
import {test} from 'node:test';
import {adapterProblem, defineTvWebPlatform, type TvWebPlatformAdapter} from '../../src/platform/adapter.ts';
import {memoryStorage} from '../../src/platform/storage.ts';
import {chromiumVersion} from '../../src/platform/user-agent.ts';
import genericAdapter from '../../src/platform/default-adapter.ts';
import {capabilityDocumentProblem} from '../../../../packages/client-core/src/client-profile.ts';

test('the generic adapter is one the core accepts', () => {
  assert.equal(adapterProblem(genericAdapter), undefined);
  assert.equal(genericAdapter.platformId, 'tv-web');
  assert.equal(genericAdapter.deviceNoun, 'device.noun.tv');
  assert.ok(Object.isFrozen(genericAdapter));
});

test('its declared document is a TV that the server accepts', () => {
  const document = genericAdapter.capabilityProfile({chromium: 87});
  assert.equal(capabilityDocumentProblem(document), null);
  assert.equal(document.client.form, 'tv');
  assert.equal(document.client.platformVersion, '87');
});

test('an adapter missing what the core needs is refused with the reason', () => {
  const base: TvWebPlatformAdapter = {...genericAdapter};
  assert.equal(adapterProblem(undefined), 'no platform adapter');
  assert.match(adapterProblem({...base, platformId: 'roku' as never}) ?? '', /unknown platform id roku/);
  assert.equal(adapterProblem({...base, deviceKindName: ' '}), 'deviceKindName is required');
  assert.equal(adapterProblem({...base, deviceNoun: 'next.home.title' as never}), 'deviceNoun must be a device.noun.* message');
  assert.equal(adapterProblem({...base, playback: {streamReader: 'native' as never}}), 'playback.streamReader must be hls.js or portico');
  assert.equal(adapterProblem({...base, playback: {streamReader: 'hls.js', liveStreamReader: 'x' as never}}), 'playback.liveStreamReader must be hls.js or portico');
  assert.equal(adapterProblem({...base, exitApp: undefined as never}), 'exitApp is required');
});

test('defineTvWebPlatform freezes the adapter it declares', () => {
  const declared = defineTvWebPlatform({...genericAdapter, platformId: 'webos', deviceKindName: 'LG TV', deviceNoun: 'device.noun.lgTV'});
  assert.ok(Object.isFrozen(declared));
  assert.equal(adapterProblem(declared), undefined);
});

test('memory storage keeps records for the session only', () => {
  const storage = memoryStorage();
  assert.equal(storage.persistent, false);
  storage.setItem('a', '1');
  assert.equal(storage.getItem('a'), '1');
  storage.removeItem('a');
  assert.equal(storage.getItem('a'), null);
});

test('the Chromium version is read from the user agent', () => {
  assert.equal(chromiumVersion('Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager'), 79);
  assert.equal(chromiumVersion('Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36'), 85);
  assert.equal(chromiumVersion('Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox One) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0'), 120);
  assert.equal(chromiumVersion(''), undefined);
});
