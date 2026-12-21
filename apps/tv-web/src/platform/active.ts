/**
 * The platform adapter this build runs with. `@portico/tv-platform` is resolved by the build to
 * the family's adapter module (`vite/config.ts`): this app's generic one by default, or
 * `apps/<family>/src/platform.ts` when a family's app builds the core.
 */
import adapter from '@portico/tv-platform';
import {adapterProblem, type TvWebDeviceInfo, type TvWebPlatformAdapter, type TvWebStorage} from './adapter';
import {browserStorage} from './storage';

const problem = adapterProblem(adapter);
if (problem) throw new Error(`The TV platform adapter cannot run: ${problem}.`);

export const platform: TvWebPlatformAdapter = adapter;

let storage: TvWebStorage | undefined;
/** The app's record store: the adapter's, else the browser's. */
export function platformStorage(): TvWebStorage {
  storage ??= platform.storage ?? browserStorage();
  return storage;
}

let info: Promise<TvWebDeviceInfo> | undefined;
/** What the device says about itself, asked once. A failure is no facts, never a failed start. */
export function deviceInfo(): Promise<TvWebDeviceInfo> {
  info ??= Promise.resolve().then(() => platform.getDeviceInfo()).then(value => (value && typeof value === 'object' ? value : {}), () => ({}));
  return info;
}
