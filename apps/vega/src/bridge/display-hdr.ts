import type * as KeplerGraphics from '@amazon-devices/kepler-graphics';
import type {DynamicRange} from '../../../../packages/client-core/src/client-profile';
import {trace} from '../debug';

/** Numeric enum values matching `@amazon-devices/kepler-graphics` `HdrType` / `HdrMode`. */
export const VEGA_HDR_TYPE = {
  NONE: 1,
  HDR10: 2,
  HDR10_PLUS: 3,
  HLG: 4,
  DOLBY_VISION: 5,
} as const;

export const VEGA_HDR_MODE = {
  DISABLED: 0,
  ADAPTIVE: 1,
  ALWAYS: 2,
} as const;

export type KeplerDisplayConfigLike = Readonly<{
  widthInPixels?: number;
  heightInPixels?: number;
  supportedHdrType?: readonly number[];
}>;

export type KeplerDisplayListenerLike = Readonly<{
  onConfigChange: (config: KeplerDisplayConfigLike) => void;
  onRefreshRateChange: (refreshRateInMillihertz: number) => void;
  onColorDepthChange: (colorDepth: number) => void;
  onColorSpaceChange: (colorSpace: number) => void;
  onHdcpLevelChange: (level: number) => void;
  onAutoConfigSwitchStateChange: (state: boolean) => void;
  onMultipleRefreshRateStateChange: (state: boolean) => void;
  onLowLatencyModeStateChange: (state: number) => void;
  onHdrModeChange: (hdrMode: number) => void;
}>;

export type KeplerGraphicsLike = Readonly<{
  Display?: Readonly<{
    getCurrentConfig?: () => KeplerDisplayConfigLike | null | undefined;
    getHdrMode?: () => number;
    isHDRSupported?: () => boolean;
    addDisplayListener?: (listener: KeplerDisplayListenerLike) => {unsubscribe?: () => void} | null | undefined;
  }>;
  DisplayController?: Readonly<{
    isPrimaryDisplayConnected?: () => boolean;
    addListener?: (listener: Readonly<{
      onAddDisplay?: (display: unknown) => void;
      onRemoveDisplay?: (display: unknown) => void;
      onSinkStateChange?: (state: unknown) => void;
    }>) => {unsubscribe?: () => void} | null | undefined;
  }>;
  HdrMode?: Readonly<{DISABLED?: number}>;
  HdrType?: Readonly<{NONE?: number; HDR10?: number; HDR10_PLUS?: number; HLG?: number; DOLBY_VISION?: number}>;
}>;
type _KeplerGraphicsContractCheck = typeof KeplerGraphics.Display;

export type VegaDisplayProbeResult = Readonly<{
  width?: number;
  height?: number;
  dynamicRanges: readonly DynamicRange[];
  hdrDisabledBySystem: boolean;
}>;

let graphicsLoader: (() => KeplerGraphicsLike | null) | undefined;

function loadDefaultKeplerGraphics(): KeplerGraphicsLike | null {
  if (typeof require !== 'function') return null;
  try {
    // Lazy require inside try/catch because `@amazon-devices/kepler-graphics` calls
    // `TurboModuleRegistry.getEnforcing('AmazonGraphicsTurboModule')` at module evaluation time.
    const mod = require('@amazon-devices/kepler-graphics') as Partial<KeplerGraphicsLike> | null | undefined;
    if (!mod || !mod.Display) return null;
    return mod as KeplerGraphicsLike;
  } catch (error) {
    trace(`display hdr module unavailable: ${String((error as Error)?.message ?? error)}`);
    return null;
  }
}

/** Test seam for injecting a controlled Kepler Graphics module without touching native bindings. */
export function setVegaDisplayGraphicsLoader(loader?: () => KeplerGraphicsLike | null): void {
  graphicsLoader = loader;
}

function resolveGraphics(override?: KeplerGraphicsLike | null): KeplerGraphicsLike | null {
  if (override !== undefined) return override;
  return graphicsLoader ? graphicsLoader() : loadDefaultKeplerGraphics();
}

const positiveDimension = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 32768 ? value : undefined;

/**
 * Queries Vega's native Kepler Graphics TurboModule (`IDisplayConfig#getSupportedHdrType`) for
 * actual HDMI display resolution and HDR modes. Wrapped in strict try/catch: if the module is
 * unavailable, the display is disconnected, or any native call throws, returns `null` so callers
 * gracefully fall back to the SDR floor.
 */
export function probeVegaDisplay(graphicsOverride?: KeplerGraphicsLike | null): VegaDisplayProbeResult | null {
  const graphics = resolveGraphics(graphicsOverride);
  if (!graphics?.Display?.getCurrentConfig) return null;
  try {
    if (graphics.DisplayController?.isPrimaryDisplayConnected) {
      if (graphics.DisplayController.isPrimaryDisplayConnected() === false) return null;
    }
    const disabledMode = graphics.HdrMode?.DISABLED ?? VEGA_HDR_MODE.DISABLED;
    let hdrDisabledBySystem = false;
    if (graphics.Display.getHdrMode) {
      try {
        hdrDisabledBySystem = graphics.Display.getHdrMode() === disabledMode;
      } catch {
        // Older firmware may omit getHdrMode(); fall through to getCurrentConfig().
      }
    }
    const config = graphics.Display.getCurrentConfig();
    if (!config || typeof config !== 'object') return null;
    const width = positiveDimension(config.widthInPixels);
    const height = positiveDimension(config.heightInPixels);
    const dynamicRanges: DynamicRange[] = ['sdr'];
    const addRange = (range: DynamicRange) => { if (!dynamicRanges.includes(range)) dynamicRanges.push(range); };
    if (!hdrDisabledBySystem && Array.isArray(config.supportedHdrType)) {
      const hdr10 = graphics.HdrType?.HDR10 ?? VEGA_HDR_TYPE.HDR10;
      const hdr10Plus = graphics.HdrType?.HDR10_PLUS ?? VEGA_HDR_TYPE.HDR10_PLUS;
      const hlg = graphics.HdrType?.HLG ?? VEGA_HDR_TYPE.HLG;
      const dolbyVision = graphics.HdrType?.DOLBY_VISION ?? VEGA_HDR_TYPE.DOLBY_VISION;
      for (const raw of config.supportedHdrType) {
        if (raw === hdr10) addRange('hdr10');
        else if (raw === hdr10Plus) { addRange('hdr10'); addRange('hdr10plus'); }
        else if (raw === hlg) addRange('hlg');
        else if (raw === dolbyVision) addRange('dolby_vision');
      }
    }
    return {
      ...(width !== undefined ? {width} : {}),
      ...(height !== undefined ? {height} : {}),
      dynamicRanges,
      hdrDisabledBySystem,
    };
  } catch (error) {
    trace(`display hdr probe failed; falling back to SDR: ${String((error as Error)?.message ?? error)}`);
    return null;
  }
}

/**
 * Subscribes to native display config / HDR mode changes so HDMI hot-plug or Fire TV HDR
 * settings changes refresh the published capability document. Safe no-op if unavailable.
 */
export function subscribeVegaDisplayChanges(
  onChange: () => void,
  graphicsOverride?: KeplerGraphicsLike | null,
): () => void {
  const graphics = resolveGraphics(graphicsOverride);
  if (!graphics?.Display?.addDisplayListener) return () => {};
  const subs: Array<{unsubscribe?: () => void} | null | undefined> = [];
  try {
    if (graphics.Display?.addDisplayListener) {
      const noop = () => {};
      subs.push(graphics.Display.addDisplayListener({
        onConfigChange: () => onChange(),
        onRefreshRateChange: noop,
        onColorDepthChange: noop,
        onColorSpaceChange: noop,
        onHdcpLevelChange: noop,
        onAutoConfigSwitchStateChange: noop,
        onMultipleRefreshRateStateChange: noop,
        onLowLatencyModeStateChange: noop,
        onHdrModeChange: () => onChange(),
      }));
    }
    if (graphics.DisplayController?.addListener) {
      try {
        subs.push(graphics.DisplayController.addListener({
          onAddDisplay: () => onChange(),
          onRemoveDisplay: () => onChange(),
          onSinkStateChange: () => onChange(),
        }));
      } catch { /* controller hot-plug listener optional on older firmware */ }
    }
    return () => {
      for (const sub of subs) {
        try { sub?.unsubscribe?.(); } catch { /* native listener already retired */ }
      }
    };
  } catch (error) {
    trace(`display listener registration skipped: ${String((error as Error)?.message ?? error)}`);
    return () => {};
  }
}
