/**
 * What a Samsung set says about itself, and the capability document declared for it.
 *
 * The set's word comes from Samsung's product API (`webapis.productinfo`, `webapis.avinfo`) and the
 * Tizen runtime (`tizen.systeminfo`). Each answer is optional: a call the firmware lacks, or one
 * that throws, is no answer, and the core falls back to what the browser itself reports.
 */
import {tizenDeclaredProfile, type CapabilityDocument, type DynamicRange} from '../../../packages/client-core/src/client-profile';
import type {TvWebDeviceInfo} from '../../tv-web/src/platform/adapter';
import {chromiumVersion} from '../../tv-web/src/platform/user-agent';
import {ask, tizenApi, webapisApi, type Tizen, type Webapis} from './tizen-api';

const PLATFORM_VERSION = 'http://tizen.org/feature/platform.version';

/** "6.5.0" → "6.5"; also the Tizen version in a user agent ("… Tizen 6.5) …"). */
export function tizenVersion(capability: unknown, userAgent = ''): string | undefined {
  const from = (text: string) => /^(\d+)\.(\d+)/.exec(text);
  const declared = typeof capability === 'string' ? from(capability.trim()) : null;
  const agent = /Tizen\s+(\d+)\.(\d+)/.exec(userAgent);
  const match = declared ?? agent;
  return match ? `${match[1]}.${match[2]}` : undefined;
}

export type DeviceSources = Readonly<{tizen?: Tizen; webapis?: Webapis; userAgent?: string; screen?: Readonly<{width: number; height: number}>}>;

function pageSources(): DeviceSources {
  const ratio = globalThis.devicePixelRatio || 1;
  const screen = globalThis.screen;
  return {
    tizen: tizenApi(),
    webapis: webapisApi(),
    userAgent: globalThis.navigator?.userAgent ?? '',
    ...(screen ? {screen: {width: Math.round(screen.width * ratio), height: Math.round(screen.height * ratio)}} : {}),
  };
}

/** The set's facts: its model, Tizen version, panel (size and HDR), memory and browser engine. */
export function readDeviceInfo(sources: DeviceSources = pageSources()): TvWebDeviceInfo {
  const product = sources.webapis?.productinfo;
  const model = ask(() => product?.getRealModel?.()) || ask(() => product?.getModel?.());
  const osVersion = tizenVersion(ask(() => sources.tizen?.systeminfo?.getCapability?.(PLATFORM_VERSION)), sources.userAgent);
  const chromium = chromiumVersion(sources.userAgent ?? '');
  const memory = ask(() => sources.tizen?.systeminfo?.getTotalMemory?.());

  let display: TvWebDeviceInfo['display'];
  if (product) {
    const eightK = ask(() => product.is8KPanelSupported?.()) === true;
    const uhd = eightK || ask(() => product.isUdPanelSupported?.()) === true;
    const hdr = ask(() => sources.webapis?.avinfo?.isHdrTvSupport?.());
    display = {
      width: eightK ? 7680 : uhd ? 3840 : 1920,
      height: eightK ? 4320 : uhd ? 2160 : 1080,
      // Samsung's HDR sets show HDR10 and HLG; none shows Dolby Vision.
      ...(typeof hdr === 'boolean' ? {hdr: {hdr10: hdr, hlg: hdr, dolbyVision: false}} : {}),
    };
  } else if (sources.screen) {
    display = {width: sources.screen.width, height: sources.screen.height};
  }
  return {
    ...(typeof model === 'string' && model.trim() ? {model: model.trim()} : {}),
    ...(osVersion ? {osVersion} : {}),
    ...(chromium ? {chromium} : {}),
    ...(display ? {display} : {}),
    ...(typeof memory === 'number' && Number.isSafeInteger(memory) && memory > 0 ? {memoryBytes: memory} : {}),
  };
}

/** The codecs that carry HDR10+ metadata (as SEI or OBU messages); VP9 has no place for it. */
const HDR10_PLUS_CODECS: ReadonlySet<string> = new Set(['hevc', 'av1']);

/**
 * The declared document for this set: Samsung's AVPlay table (`tizenDeclaredProfile`), held to the
 * panel's size and given the panel's HDR modes. HDR10+ is Samsung's own HDR format, shown by every
 * Samsung HDR set this app runs on, for the codecs that can carry it.
 */
export function tizenCapabilityProfile(info: TvWebDeviceInfo): CapabilityDocument {
  const document = tizenDeclaredProfile({
    ...(info.osVersion ? {osVersion: info.osVersion} : {}),
    ...(info.model ? {model: info.model} : {}),
  });
  document.client = {...document.client, app: 'portico-tizen', ...(info.chromium ? {platformVersion: String(info.chromium)} : {})};
  const width = info.display?.width, height = info.display?.height;
  const hdr = info.display?.hdr;
  const ranges: DynamicRange[] = ['sdr', ...(hdr?.hdr10 ? ['hdr10' as const, 'hdr10plus' as const] : []), ...(hdr?.hlg ? ['hlg' as const] : [])];
  for (const codec of document.engines.native.video ?? []) {
    if (width && height) {
      if (codec.maxWidth && codec.maxWidth > width) codec.maxWidth = width;
      if (codec.maxHeight && codec.maxHeight > height) codec.maxHeight = height;
    }
    if (ranges.length > 1 && codec.bitDepths?.includes(10)) codec.dynamicRanges = ranges.filter(range => range !== 'hdr10plus' || HDR10_PLUS_CODECS.has(codec.codec));
  }
  document.display = {...(width ? {width} : {}), ...(height ? {height} : {}), dynamicRanges: hdr ? ranges : ['sdr']};
  return document;
}
