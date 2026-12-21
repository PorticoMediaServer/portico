import assert from 'node:assert/strict';
import {test} from 'node:test';
import {configFacts, deviceInfoFrom, DEVICE_CONFIG_NAMES, exitApplication, lunaCall, memoryBytesOf, readDeviceInfo, runtimeFacts, type ServiceBridgeLike, type WebOsHost} from '../../src/webos-host.ts';

const WEBOS_6_AGENT = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager';
const RUNTIME = JSON.stringify({modelName: 'OLED55C1PUB', platformVersion: '6.3.0', screenWidth: 1920, screenHeight: 1080});
const CONFIGS = {
  'tv.model.modelname': 'OLED55C1PUB',
  'tv.nyx.platformVersion': '6.3.0',
  'tv.hw.panelResolution': 'UD',
  'tv.model.supportHDR': true,
  'tv.config.supportDolbyHDRContents': true,
  'tv.hw.ddrSize': '2.5G',
};

type Calls = {uri: string; parameters: unknown}[];

/** A service bridge that answers each call with `reply(uri)`, now or on the next turn, and records the calls. */
function bridgeAnswering(reply: (uri: string) => string | undefined, calls: Calls, later = false): new () => ServiceBridgeLike {
  return class {
    onservicecallback?: ((message: string) => void) | null;
    cancelled = false;
    call(uri: string, parameters: string) {
      calls.push({uri, parameters: JSON.parse(parameters)});
      const answer = reply(uri);
      if (answer === undefined) return;
      const send = () => { if (!this.cancelled) this.onservicecallback?.(answer); };
      if (later) setTimeout(send, 0); else send();
    }
    cancel() { this.cancelled = true; }
  };
}

test('the runtime document gives the model, platform version and video plane', () => {
  const facts = (deviceInfo: string) => Object.fromEntries(Object.entries(runtimeFacts({PalmSystem: {deviceInfo}})).filter(([, value]) => value !== undefined));
  assert.deepEqual(facts(RUNTIME), {modelName: 'OLED55C1PUB', sdkVersion: '6.3.0', screenWidth: 1920, screenHeight: 1080});
  // The library's own names, when the runtime gives them: the SDK version first, then the OS version.
  assert.deepEqual(facts(JSON.stringify({sdkVersion: '6.4.0', platformVersion: '6.3.0', version: '6.3.0'})), {sdkVersion: '6.4.0', version: '6.3.0'});
  assert.deepEqual(facts(JSON.stringify({version: '6.3.0'})), {version: '6.3.0'});
  assert.equal(deviceInfoFrom(runtimeFacts({PalmSystem: {deviceInfo: JSON.stringify({version: '6.3.0'})}})).osVersion, '6.3.0', 'the OS version stands in for a missing SDK version');
  assert.deepEqual(runtimeFacts({PalmSystem: {deviceInfo: 'not json'}}), {});
  assert.deepEqual(runtimeFacts({}), {});
});

test('the set\'s configuration is read as LG\'s library reads it', () => {
  assert.deepEqual(configFacts(CONFIGS), {modelName: 'OLED55C1PUB', sdkVersion: '6.3.0', uhd: true, uhd8K: false, hdr10: true, dolbyVision: true, ddrSize: '2.5G'});
  assert.equal(configFacts({'tv.hw.panelResolution': '8K'}).uhd8K, true);
  assert.equal(configFacts({'tv.hw.panelResolution': 'FHD', 'tv.model.supportTemp8K': true}).uhd8K, true);
  const unsaid = configFacts({});
  assert.equal(unsaid.hdr10, undefined);
  assert.equal(unsaid.dolbyVision, undefined);
  assert.equal(unsaid.uhd, undefined);
});

test('a 4K set with HDR10 and Dolby Vision: the panel, HLG with HDR10, memory, Chromium', () => {
  const info = deviceInfoFrom({...configFacts(CONFIGS), screenWidth: 1920, screenHeight: 1080}, WEBOS_6_AGENT);
  assert.deepEqual(info, {
    model: 'OLED55C1PUB', osVersion: '6.3.0', chromium: 79,
    display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: true, dolbyVision: true}},
    memoryBytes: 2.5 * 1024 ** 3,
  });
});

test('an SDR 1080p set says no HDR; a set that did not say leaves HDR to the browser', () => {
  assert.deepEqual(deviceInfoFrom({screenWidth: 1920, screenHeight: 1080, hdr10: false, dolbyVision: false}).display,
    {width: 1920, height: 1080, hdr: {hdr10: false, hlg: false, dolbyVision: false}});
  assert.deepEqual(deviceInfoFrom({screenWidth: 1920, screenHeight: 1080}).display, {width: 1920, height: 1080});
  assert.deepEqual(deviceInfoFrom({uhd: true, uhd8K: true}).display, {width: 7680, height: 4320});
  assert.deepEqual(deviceInfoFrom({}), {});
});

test('LG\'s placeholder model and unreadable values are left out', () => {
  assert.deepEqual(deviceInfoFrom({modelName: 'webOS Device', sdkVersion: ' ', screenWidth: -1, ddrSize: 'lots'}), {});
  assert.equal(deviceInfoFrom({version: '03.21.15'}).osVersion, '03.21.15');
});

test('installed memory is read from the set\'s "G" and "M" forms', () => {
  assert.equal(memoryBytesOf('1.5G'), 1.5 * 1024 ** 3);
  assert.equal(memoryBytesOf('3G'), 3 * 1024 ** 3);
  assert.equal(memoryBytesOf('512M'), 512 * 1024 ** 2);
  assert.equal(memoryBytesOf('2GB'), 2 * 1024 ** 3);
  for (const unreadable of [undefined, '', 'G', '0G', 'three']) assert.equal(memoryBytesOf(unreadable), undefined, String(unreadable));
});

test('without LG\'s library: the runtime, then one configuration call through the service bridge', async () => {
  const calls: Calls = [];
  const host: WebOsHost = {
    PalmSystem: {deviceInfo: RUNTIME},
    PalmServiceBridge: bridgeAnswering(() => JSON.stringify({returnValue: true, configs: CONFIGS}), calls, true),
    navigator: {userAgent: WEBOS_6_AGENT},
  };
  const info = await readDeviceInfo(host);
  assert.deepEqual(calls, [{uri: 'luna://com.webos.service.config/getConfigs', parameters: {configNames: [...DEVICE_CONFIG_NAMES]}}]);
  assert.equal(info.model, 'OLED55C1PUB');
  assert.equal(info.chromium, 79);
  assert.deepEqual(info.display?.hdr, {hdr10: true, hlg: true, dolbyVision: true});
});

test('a refused, garbled or silent configuration call leaves the runtime\'s facts', async () => {
  for (const answer of [JSON.stringify({returnValue: false, errorCode: -1, errorText: 'denied'}), 'not json', undefined]) {
    const host: WebOsHost = {PalmSystem: {deviceInfo: RUNTIME}, PalmServiceBridge: bridgeAnswering(() => answer, [])};
    const info = await readDeviceInfo(host, 20);
    assert.deepEqual(info, {model: 'OLED55C1PUB', osVersion: '6.3.0', display: {width: 1920, height: 1080}}, String(answer));
  }
});

test('a set with no service bridge, or one that throws, still answers', async () => {
  assert.deepEqual(await readDeviceInfo({PalmSystem: {deviceInfo: RUNTIME}}), {model: 'OLED55C1PUB', osVersion: '6.3.0', display: {width: 1920, height: 1080}});
  const Throws = class { call(): void { throw new Error('no'); } };
  assert.equal(await lunaCall({PalmServiceBridge: Throws}, 'luna://x/y', {}), undefined);
  assert.equal(await lunaCall({}, 'luna://x/y', {}), undefined);
});

test('LG\'s library is used when the page has it, and its silence falls back to the runtime', async () => {
  const library = {deviceInfo: (callback: (facts: object) => void) => callback({modelName: '65NANO80', sdkVersion: '7.2.0', uhd: true, hdr10: true, dolbyVision: false, ddrSize: '1.5G'})};
  assert.deepEqual(await readDeviceInfo({webOS: library}), {model: '65NANO80', osVersion: '7.2.0', display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: true, dolbyVision: false}}, memoryBytes: 1.5 * 1024 ** 3});
  const silent = {deviceInfo: () => {}};
  assert.deepEqual(await readDeviceInfo({webOS: silent, PalmSystem: {deviceInfo: RUNTIME}}, 20), {model: 'OLED55C1PUB', osVersion: '6.3.0', display: {width: 1920, height: 1080}});
});

test('leaving asks webOS (library, then runtime), and closes the window only when it cannot', () => {
  const order: string[] = [];
  exitApplication({webOS: {platformBack: () => order.push('library')}, PalmSystem: {platformBack: () => order.push('runtime')}, close: () => order.push('close')});
  exitApplication({PalmSystem: {platformBack: () => order.push('runtime')}, close: () => order.push('close')});
  exitApplication({PalmSystem: {platformBack: () => { throw new Error('refused'); }}, close: () => order.push('close')});
  exitApplication({close: () => order.push('close')});
  exitApplication({});
  assert.deepEqual(order, ['library', 'runtime', 'close', 'close']);
});
