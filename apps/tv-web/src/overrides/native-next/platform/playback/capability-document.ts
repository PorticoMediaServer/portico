/**
 * The device's capability document on a television browser. It replaces the shared one (Apple and
 * Android facts) and the Fire TV app's (Vega's decoder probe): the document is assembled from the
 * family's declared table, the browser's answers and the set's word (`media/capability.ts`), and
 * then the viewer's own Settings are laid over it exactly as on Fire TV.
 */
import type {CapabilityDocument, CapabilityOverrides} from '../../../../../../../packages/client-core/src/client-profile';
import {withViewerSettings} from '../../../../../../../packages/client-core/src/client-profile';
import type {NativeFacts} from '../../../../../../native/src-next/platform/playback/device-profile';
import {probedSettings, withDeclaredOutputs, type DeclaredOutputs} from '../../../../../../vega/src/bridge/capability-profile';
import type {VegaCapabilityOverrides} from '../../../../../../vega/src/overrides/native-next/shell/playback-settings';
import {tvWebCapabilityDocument} from '../../../../media/capability';
import {mediaSourceTakesTs} from '../../../../media/probe-environment';
import {platform} from '../../../../platform/active';
import type {TvWebDeviceInfo} from '../../../../platform/adapter';
import hlsPackage from 'hls.js/package.json';

export type {CapabilityDocument};
export type CapabilityDocumentInput = Readonly<{
  overrides?: VegaCapabilityOverrides;
  declared?: DeclaredOutputs;
  native: NativeFacts | null;
  appVersion: string;
  device: Readonly<{television: boolean; pad: boolean; osVersion?: string}>;
}>;

type TvWebFacts = NativeFacts & {tvWebInfo?: TvWebDeviceInfo; tvWebProbe?: CapabilityDocument | null};

/** Whether every reader in use turns MPEG-TS into fragmented MP4 itself (hls.js does; the Fire TV reader does not). */
function transmuxesTs(): boolean {
  const readers = [platform.playback.streamReader, platform.playback.liveStreamReader ?? 'portico'];
  return readers.every(reader => reader === 'hls.js') || mediaSourceTakesTs();
}

export function deviceCapabilityDocument(input: CapabilityDocumentInput): CapabilityDocument {
  const facts = input.native as TvWebFacts | null;
  const info = facts?.tvWebInfo ?? {};
  const raw = input.overrides;
  const overrides: CapabilityOverrides = {
    ...(typeof raw?.forceStereo === 'boolean' ? {forceStereo: raw.forceStereo} : {}),
    ...(typeof raw?.disablePassthrough === 'boolean' ? {disablePassthrough: raw.disablePassthrough} : {}),
    ...(typeof raw?.disableHdr === 'boolean' ? {disableHdr: raw.disableHdr} : {}),
  };
  const declared: DeclaredOutputs = {
    ...(typeof raw?.tvHdr === 'boolean' ? {hdr: raw.tvHdr} : {}),
    ...(typeof raw?.tvSurround === 'boolean' ? {surround: raw.tvSurround} : {}),
    ...input.declared,
  };
  const reader = platform.playback.streamReader;
  const document = tvWebCapabilityDocument({
    declared: platform.capabilityProfile(info),
    info,
    probed: facts?.tvWebProbe ?? null,
    transmuxesTs: transmuxesTs(),
    engine: reader === 'hls.js' ? {name: 'hls.js', version: hlsPackage.version} : {name: 'portico-hls'},
    appVersion: input.appVersion,
  });
  const shown = overrides.disableHdr === true ? {...document, display: {...document.display, dynamicRanges: ['sdr' as const]}} : document;
  return withViewerSettings(withDeclaredOutputs(shown, overrides.disableHdr === true ? {...declared, hdr: false} : declared), {engine: 'automatic', overrides});
}

export function nativeEngineCapabilities(document: CapabilityDocument) { return document.engines.native; }
export const probedDevice = probedSettings;
