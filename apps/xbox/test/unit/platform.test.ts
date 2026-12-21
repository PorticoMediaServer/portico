import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capabilityDocumentProblem} from '../../../../packages/client-core/src/client-profile.ts';
import {adapterProblem} from '../../../tv-web/src/platform/adapter.ts';
import {remoteKeyOf} from '../../../tv-web/src/input/keymap.ts';
import xbox, {xboxAppKeymap, xboxDeviceInfo, xboxModel} from '../../src/platform.ts';
import {EXIT_MESSAGE, MEMORY_WARNING_MESSAGE, hostFacts, onHostMessage, postToHost} from '../../src/host.ts';
import {xboxGamepadButtons} from '../../src/gamepad.ts';

const seriesX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox Series X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const xboxOne = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox One) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';

test('the Xbox adapter is one the core accepts, as an Xbox', () => {
  assert.equal(adapterProblem(xbox), undefined);
  assert.equal(xbox.platformId, 'xbox');
  assert.equal(xbox.deviceNoun, 'device.noun.xbox');
  assert.equal(xbox.deviceKindName, 'Xbox');
  assert.equal(xbox.gamepad, false, 'the core\'s generic reader stays off: the Xbox reader delivers the controller');
  assert.equal(typeof xbox.subscribePlatformKeys, 'function');
  assert.ok(Object.isFrozen(xbox));
});

test('its declared document is an Xbox television the server accepts, named by the console\'s facts', () => {
  const document = xbox.capabilityProfile({model: 'Xbox Series X', osVersion: '10.0.26100.6584', chromium: 131});
  assert.equal(capabilityDocumentProblem(document), null);
  assert.deepEqual(document.client, {family: 'xbox', form: 'tv', platform: 'xbox', os: 'xbox', osVersion: '10.0.26100.6584', model: 'Xbox Series X', app: 'portico-xbox'});
  assert.equal(capabilityDocumentProblem(xbox.capabilityProfile({})), null);
});

test('controller key codes mean what the same buttons mean through the Gamepad API', () => {
  const byCode: Record<number, number> = {195: 0, 196: 1, 197: 2, 198: 3, 199: 5, 200: 4, 201: 6, 202: 7, 203: 12, 204: 13, 205: 14, 206: 15, 207: 9, 208: 8};
  for (const [code, button] of Object.entries(byCode)) {
    assert.equal(remoteKeyOf(xboxAppKeymap, {keyCode: Number(code)}), xboxGamepadButtons[button], `key code ${code}`);
  }
  const byName: Record<string, number> = {GamepadA: 0, GamepadB: 1, GamepadX: 2, GamepadY: 3, GamepadView: 8, GamepadMenu: 9};
  for (const [key, button] of Object.entries(byName)) assert.equal(remoteKeyOf(xboxAppKeymap, {key}), xboxGamepadButtons[button], key);
});

test('a keyboard and a media remote work too', () => {
  const keys: [Readonly<{keyCode?: number; key?: string}>, string][] = [
    [{keyCode: 37, key: 'ArrowLeft'}, 'left'], [{keyCode: 13, key: 'Enter'}, 'select'], [{keyCode: 27, key: 'Escape'}, 'back'],
    [{keyCode: 8, key: 'Backspace'}, 'back'], [{keyCode: 179, key: 'MediaPlayPause'}, 'playPause'], [{key: 'MediaFastForward'}, 'fastForward'],
  ];
  for (const [event, key] of keys) assert.equal(remoteKeyOf(xboxAppKeymap, event), key, JSON.stringify(event));
});

test('the console model is read from the engine\'s user agent', () => {
  assert.equal(xboxModel(seriesX), 'Xbox Series X');
  assert.equal(xboxModel(xboxOne), 'Xbox One');
  assert.equal(xboxModel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'), undefined);
});

test('without a host, the device facts are the browser\'s', () => {
  const info = xboxDeviceInfo({navigator: {userAgent: seriesX}, screen: {width: 960, height: 540}, devicePixelRatio: 2});
  assert.deepEqual(info, {model: 'Xbox Series X', chromium: 131, display: {width: 1920, height: 1080}});
  const withMemory = xboxDeviceInfo({navigator: {userAgent: seriesX, deviceMemory: 8}, screen: {width: 1920, height: 1080}});
  assert.equal(withMemory.memoryBytes, 8 * 1024 ** 3, 'the engine\'s memory estimate comes from the scope it is given');
  for (const deviceMemory of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(xboxDeviceInfo({navigator: {userAgent: seriesX, deviceMemory}}).memoryBytes, undefined, `estimate ${deviceMemory} is no estimate`);
  }
});

test('the host\'s facts come first, and its HDR answer is taken as given', () => {
  const scope = {
    navigator: {userAgent: xboxOne}, screen: {width: 960, height: 540}, devicePixelRatio: 2,
    porticoXboxHost: {model: 'Xbox Series S', osVersion: '10.0.26100.6584', deviceName: 'Living Room', memoryBytes: 2147483648,
      display: {width: 3840, height: 2160, hdr10: true, dolbyVision: false}},
  };
  assert.deepEqual(xboxDeviceInfo(scope), {
    model: 'Xbox Series S', osVersion: '10.0.26100.6584', deviceName: 'Living Room', chromium: 120, memoryBytes: 2147483648,
    display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: false, dolbyVision: false}},
  });
});

test('host facts the page cannot use are dropped, one by one', () => {
  assert.deepEqual(hostFacts({}), {});
  assert.deepEqual(hostFacts({porticoXboxHost: 'Xbox'}), {});
  assert.deepEqual(hostFacts({porticoXboxHost: {model: '  ', osVersion: 'a\nb', deviceName: 'x'.repeat(129), memoryBytes: -1, display: {width: 0, height: 1.5, hdr10: 'yes'}}}), {});
  assert.deepEqual(hostFacts({porticoXboxHost: {model: ' Xbox One X ', memoryBytes: 2 ** 41, display: {height: 2160}}}), {model: 'Xbox One X', display: {height: 2160}});
});

test('the page asks the host to close the app, and hears its memory warnings', () => {
  const posted: unknown[] = [];
  const listeners = new Set<(event: {data: unknown}) => void>();
  const scope = {chrome: {webview: {
    postMessage: (message: unknown) => posted.push(message),
    addEventListener: (_type: string, listener: (event: {data: unknown}) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: {data: unknown}) => void) => listeners.delete(listener),
  }}};
  assert.equal(postToHost(EXIT_MESSAGE, scope), true);
  assert.deepEqual(posted, [{type: 'portico.exit'}]);
  let warnings = 0;
  const stop = onHostMessage(MEMORY_WARNING_MESSAGE, () => warnings++, scope);
  for (const listener of listeners) {
    listener({data: {type: 'portico.memory-warning'}});
    listener({data: {type: 'portico.something-else'}});
    listener({data: 'portico.memory-warning'});
  }
  assert.equal(warnings, 1);
  stop();
  assert.equal(listeners.size, 0);
});

test('without a host there is nobody to ask, and nothing to hear', () => {
  assert.equal(postToHost(EXIT_MESSAGE, {}), false);
  assert.equal(postToHost(EXIT_MESSAGE, {chrome: {webview: {}}}), false);
  const stop = onHostMessage(MEMORY_WARNING_MESSAGE, () => assert.fail('no host'), {});
  stop();
});
