/**
 * An LG webOS 6 set's page globals for the browser tests: the web app runtime (`PalmSystem`) and
 * its service bridge (`PalmServiceBridge`), answering as a 2021 4K OLED with HDR10 and Dolby
 * Vision would. LG's optional `webOSTV.js` is absent, as on the real app's page. Every call the app
 * makes is recorded on `window.__webosCalls` for the tests to read.
 *
 * `installWebOsMock` runs in the page before any of the app's scripts (`addInitScript`), so it must
 * stand alone: no imports, no closures over this module.
 */
export const WEBOS_6_USER_AGENT = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager';

export const MOCK_SET = Object.freeze({
  modelName: 'OLED55C1PUB',
  platformVersion: '6.3.0',
  configs: {
    'tv.model.modelname': 'OLED55C1PUB',
    'tv.nyx.platformVersion': '6.3.0',
    'tv.hw.panelResolution': 'UD',
    'tv.model.supportHDR': true,
    'tv.config.supportDolbyHDRContents': true,
    'tv.hw.ddrSize': '2.5G',
  },
});

export type WebOsCall = string;

export function installWebOsMock(set: typeof MOCK_SET): void {
  const calls: string[] = [];
  (window as unknown as {__webosCalls: string[]}).__webosCalls = calls;
  Object.defineProperty(window, 'PalmSystem', {
    configurable: true,
    value: {
      deviceInfo: JSON.stringify({modelName: set.modelName, platformVersion: set.platformVersion, screenWidth: 1920, screenHeight: 1080}),
      platformBack: () => { calls.push('platformBack'); },
      activate: () => { calls.push('activate'); },
    },
  });
  class PalmServiceBridge {
    onservicecallback: ((message: string) => void) | null = null;
    private cancelled = false;
    call(uri: string, parameters: string): void {
      calls.push(`luna ${uri} ${parameters}`);
      const reply = uri === 'luna://com.webos.service.config/getConfigs'
        ? {returnValue: true, configs: set.configs}
        : {returnValue: false, errorCode: -1, errorText: `no service ${uri}`};
      setTimeout(() => { if (!this.cancelled) this.onservicecallback?.(JSON.stringify(reply)); }, 10);
    }
    cancel(): void { this.cancelled = true; }
  }
  Object.defineProperty(window, 'PalmServiceBridge', {configurable: true, value: PalmServiceBridge});
}
