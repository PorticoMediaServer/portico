/**
 * What a sign-in records about this installation (`packages/client-core` `InstallationIdentity`):
 * the family's own platform word (`webos`, `tizen`, `xbox`, `tv-web`) and the set's name, else its
 * model, else the family's product name ("LG TV"). The shared installation host
 * (`apps/native/src-next/platform/installation-host.ts`) owns everything else; this is only what
 * differs on a television browser, kept free of React Native so it can be tested on its own.
 */
import type {InstallationIdentity} from '../../../../packages/client-core/src/installation';
import type {TvWebPlatformAdapter} from './adapter';

const invalid = () => Object.assign(new Error('invalid_installation_metadata'), {code: 'invalid_installation_metadata'});
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export type TvWebInstallationHost = Readonly<{
  platform: () => string;
  description: (raw: unknown) => Pick<InstallationIdentity, 'name' | 'appVersion'>;
}>;

/** The platform word and device description for `createNativeInstallationHost`, from the family's adapter. */
export function tvWebInstallationHost(adapter: Pick<TvWebPlatformAdapter, 'platformId' | 'deviceKindName'>): TvWebInstallationHost {
  return {
    platform: () => adapter.platformId,
    description(raw) {
      if (!object(raw) || typeof raw.deviceName !== 'string' || typeof raw.appVersion !== 'string') throw invalid();
      const version = raw.appVersion.trim(), name = raw.deviceName.trim();
      // The shipped bundle's version must fit the canonical header unchanged; never substitute another.
      if (!version || version.length > 64 || !/^[\x21-\x7e]+$/.test(raw.appVersion) || /[\x00-\x1f\x7f]/.test(raw.deviceName)) throw invalid();
      const model = typeof raw.model === 'string' ? raw.model.trim() : '';
      const deviceName = name || model || adapter.deviceKindName;
      if (!deviceName || /[\r\n\x00-\x1f\x7f]/.test(deviceName)) throw invalid();
      return {name: deviceName, appVersion: version};
    },
  };
}
