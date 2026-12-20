import {nativePlaybackSettings as sharedNativePlaybackSettings} from '../../../../../native/src-next/shell/playback-settings';
import type {NativePlaybackSettings} from '../../../../../native/src-next/platform/playback/types';
import type {PreferenceValues} from '../../../../../../packages/client-core/src/preferences';
import type {CapabilityOverrides} from '../../../../../../packages/client-core/src/client-profile';

/** Vega-only extension carrying explicit `tvHdr`/`tvSurround` Settings overrides to `capability-document.ts`. */
export type VegaCapabilityOverrides = CapabilityOverrides & Readonly<{tvHdr?: boolean; tvSurround?: boolean}>;

/**
 * Wraps shared `nativePlaybackSettings` so Vega's `tvSupports` (`tvHdr` / `tvSurround`) Settings
 * toggles flow into Vega's `deviceCapabilityDocument` override while leaving `apps/native` untouched.
 */
export function nativePlaybackSettings(values: PreferenceValues, installation: unknown): NativePlaybackSettings {
  const settings = sharedNativePlaybackSettings(values, installation);
  const stored = installation && typeof installation === 'object' && !Array.isArray(installation)
    ? installation as Record<string, unknown>
    : {};
  const declared: {tvHdr?: boolean; tvSurround?: boolean} = {};
  if (typeof stored.tvHdr === 'boolean') declared.tvHdr = stored.tvHdr;
  if (typeof stored.tvSurround === 'boolean') declared.tvSurround = stored.tvSurround;
  if (!Object.keys(declared).length) return settings;
  return {
    ...settings,
    overrides: {...settings.overrides, ...declared} as CapabilityOverrides,
  };
}
