import type {CapabilityDocument, CapabilityOverrides, DynamicRange} from '../../../../../../../packages/client-core/src/client-profile';
import type {NativeFacts} from '../../../../../../native/src-next/platform/playback/device-profile';
import {vegaCapabilityDocument, probedSettings, type DeclaredOutputs} from '../../../../bridge/capability-profile';
import type {VegaCapabilityOverrides} from '../../shell/playback-settings';

export type {CapabilityDocument};
export type CapabilityDocumentInput = Readonly<{
  overrides?: VegaCapabilityOverrides;
  declared?: DeclaredOutputs;
  native: NativeFacts | null;
  appVersion: string;
  device: Readonly<{television: boolean; pad: boolean; osVersion?: string}>;
}>;

/** Shared publishing lifecycle, actual Vega decoder/output producer, one W3C engine. */
export function deviceCapabilityDocument(input: CapabilityDocumentInput): CapabilityDocument {
  const facts = input.native as (NativeFacts & {vegaProfile?: CapabilityDocument | null}) | null;
  const rawOverrides = input.overrides;
  const cleanOverrides: CapabilityOverrides = {
    ...(typeof rawOverrides?.forceStereo === 'boolean' ? {forceStereo: rawOverrides.forceStereo} : {}),
    ...(typeof rawOverrides?.disablePassthrough === 'boolean' ? {disablePassthrough: rawOverrides.disablePassthrough} : {}),
    ...(typeof rawOverrides?.disableHdr === 'boolean' ? {disableHdr: rawOverrides.disableHdr} : {}),
  };
  const declared: DeclaredOutputs = {
    ...(typeof rawOverrides?.tvHdr === 'boolean' ? {hdr: rawOverrides.tvHdr} : {}),
    ...(typeof rawOverrides?.tvSurround === 'boolean' ? {surround: rawOverrides.tvSurround} : {}),
    ...input.declared,
  };
  const document = vegaCapabilityDocument(
    {...facts, appVersion: input.appVersion},
    null,
    cleanOverrides,
    facts?.vegaProfile ?? null,
    declared,
  );
  return {...document, audioDecode: []};
}
export function nativeEngineCapabilities(document: CapabilityDocument) {return document.engines.native;}
export const probedDevice = probedSettings;

/** Vega has no mpv engine; kept for runtime export parity with the shared capability-document module. */
export function mpvDisplayRanges(_facts?: unknown): readonly DynamicRange[] {return ['sdr'];}
