/**
 * `react-native`, as the app and the shared screens (`apps/native/src-next`) see it on Vega.
 *
 * Everything is the Vega SDK's React Native except the exports below, which the shared code uses
 * with the names and behavior of the Apple TV build (react-native-tvos):
 *
 * - `NativeModules`: Portico's modules (`src/bridge`) by their Apple names, then the SDK's
 *   TurboModules. (The SDK's own `NativeModules` is the legacy bridge's, which this runtime does
 *   not have: reading it throws.)
 * - `NativeEventEmitter`: listens to a Portico module's events when given one.
 * - `requireNativeComponent`, `UIManager.hasViewManagerConfig`: Portico's views.
 * - `AccessibilityInfo`: guards legacy `setAccessibilityFocus` / `sendAccessibilityEvent` calls
 *   against Bridgeless `UIManager.getConstants()` returning `null` (see `accessibility.ts`).
 * - `useTVEventHandler`: the remote's keys in the Apple TV's vocabulary.
 * - `TVEventControl`: the Apple TV's Menu-key switch, which has nothing to switch here.
 * - `Pressable`: `hasTVPreferredFocus` as a preference read once (see `pressable.tsx`).
 * - `TVFocusGuideView`: `focusable={false}` puts everything inside it out of the remote's reach
 *   (see `focus.tsx`).
 * - `TextInput`: `enablesReturnKeyAutomatically` without the SDK's failure, and a field's hidden
 *   input that exists only while it is typed into (see `text-input.tsx`).
 * - `ScrollView`, `FlatList`, `View`: rows and pages that follow focus, as `snapToAlignment="item"`
 *   and the `scrollSnap…` marks do on the Apple TV (see `snap.tsx`).
 * - `useWindowDimensions`, `Dimensions`, `PixelRatio`, `StyleSheet.hairlineWidth`, `Modal`: the
 *   1920×1080 design canvas the app is drawn on (see `canvas.tsx`).
 *
 * Metro resolves `react-native` to this file for everything outside node_modules
 * (metro.config.js); `src/bridge` and this folder import the SDK's package by its own name.
 */
import * as Vega from '@amazon-devices/react-native-kepler';
import React, {useEffect, useLayoutEffect, useMemo, useRef} from 'react';
import {porticoModules, porticoViewConfigs, porticoViews} from '../bridge';
import {eventsOf, type ModuleEvents} from '../bridge/events';
import {createSafeAccessibilityInfo} from './accessibility';
import {createKeplerAnimated} from './animated';
import {Canvas, canvasFor, currentCanvas} from './canvas';
import {blurKeplerFocus, createSettledFocusRecovery, notifyModalClosed} from './focus';
import {keyboardHasBack} from './typing';
import {createRemoteEventMultiplexer, type TVRemoteEvent} from './tv-events';
import {DebugConsole, debugConsole, trace} from '../debug';

export * from '@amazon-devices/react-native-kepler';
// BaseViewConfig.kepler accepts native numeric focus tags; the SDK's ViewProps
// omits these while its FocusGuideProps declares the same supported fields.
export interface ViewProps extends Vega.ViewProps {
  nextFocusUp?: number; nextFocusDown?: number; nextFocusLeft?: number; nextFocusRight?: number; nextFocusForward?: number;
}
export type PressableProps = Vega.PressableProps & {tvParallaxProperties?: Readonly<Record<string, unknown>>};
export type HWEvent = Vega.HWEvent & {tag?: number};
export type FocusGuideMethods = {setDestinations(destinations: (number | Parameters<Vega.FocusGuideMethods['setDestinations']>[0][number])[]): void};
/** The newer subscription shape over the SDK's actual enable/disable listener. */
export class TVEventHandler extends Vega.TVEventHandler {
  static addListener(listener: (event: HWEvent) => void): {remove(): void} {
    const handler=new Vega.TVEventHandler();
    handler.enable(undefined, (_component, event) => listener(event));
    return {remove: () => handler.disable()};
  }
}

export {Pressable} from './pressable';
export {FlatList, ScrollView, View} from './snap';
export {TextInput} from './text-input';
export {TVFocusGuideView} from './focus';

const own = porticoModules as Record<string, unknown>;
const sdkModule = (name: string): unknown => {
  try { return Vega.TurboModuleRegistry.get(name) ?? undefined; } catch { return undefined; }
};
export const NativeModules: Record<string, any> = new Proxy(own, {
  get: (modules, name) => (typeof name !== 'string' ? undefined : name in modules ? modules[name] : sdkModule(name)),
  has: (modules, name) => typeof name === 'string' && (name in modules || sdkModule(name) !== undefined),
});

type Subscription = {remove(): void};

/** `new NativeEventEmitter(module)`: a Portico module's own events, or the SDK's emitter. */
export class NativeEventEmitter {
  private readonly events: ModuleEvents | undefined;
  private readonly native: InstanceType<typeof Vega.NativeEventEmitter> | undefined;

  constructor(module?: unknown) {
    this.events = eventsOf(module);
    if (!this.events) this.native = new Vega.NativeEventEmitter(module as never);
  }

  addListener(eventType: string, listener: (event: any) => void, context?: object): Subscription {
    if (this.events) return this.events.addListener(eventType, context ? listener.bind(context) : listener);
    return this.native!.addListener(eventType, listener, context);
  }

  removeAllListeners(eventType: string): void {
    if (this.events) this.events.removeAll(eventType);
    else this.native!.removeAllListeners(eventType);
  }

  listenerCount(eventType: string): number {
    return this.events ? this.events.count(eventType) : this.native!.listenerCount(eventType);
  }

  emit(eventType: string, ...params: unknown[]): void {
    if (this.events) this.events.emit(eventType, params[0]);
    else this.native!.emit(eventType, ...params);
  }
}

export function requireNativeComponent<T>(viewName: 'PorticoPlayer' | 'PorticoBackdrop' | 'PorticoAudioRoutePicker' | 'PorticoVolumeView'): React.ComponentType<T>;
export function requireNativeComponent<T>(viewName: string): Vega.HostComponent<T>;
export function requireNativeComponent<T>(viewName: string): React.ComponentType<T> {
  return (porticoViews[viewName] ?? Vega.requireNativeComponent<T>(viewName)) as React.ComponentType<T>;
}

const sdkUIManager = Vega.UIManager as unknown as Record<string | symbol, unknown> & {hasViewManagerConfig?: (name: string) => boolean};
const hasViewManagerConfig = (view: string): boolean => (view.startsWith('Portico') ? porticoViewConfigs.has(view) : sdkUIManager.hasViewManagerConfig?.(view) ?? false);
export const UIManager: typeof Vega.UIManager & {hasViewManagerConfig(name: string): boolean} = new Proxy(sdkUIManager, {
  get(target, name) {
    if (name === 'hasViewManagerConfig') return hasViewManagerConfig;
    return target[name];
  },
}) as never;

export const AccessibilityInfo: typeof Vega.AccessibilityInfo = createSafeAccessibilityInfo(Vega.AccessibilityInfo);

export const Animated: typeof Vega.Animated = createKeplerAnimated(Vega.Animated);
export namespace Animated {
  export type Value = Vega.Animated.Value;
  export type ValueXY = Vega.Animated.ValueXY;
  export type CompositeAnimation = Vega.Animated.CompositeAnimation;
  export type TimingAnimationConfig = Vega.Animated.TimingAnimationConfig;
  export type SpringAnimationConfig = Vega.Animated.SpringAnimationConfig;
  export type DecayAnimationConfig = Vega.Animated.DecayAnimationConfig;
  export type EndCallback = Vega.Animated.EndCallback;
  export type EndResult = Vega.Animated.EndResult;
  export type AnimatedProps<T> = Vega.Animated.AnimatedProps<T>;
  export type WithAnimatedValue<T> = Vega.Animated.WithAnimatedValue<T>;
  export type WithAnimatedObject<T> = Vega.Animated.WithAnimatedObject<T>;
  export type InterpolationConfigType = Vega.Animated.InterpolationConfigType;
}

/**
 * On an Apple TV this decides whether Menu reaches the app or leaves it. Here Back always
 * reaches the app first (`BackHandler`), and leaves it when no screen takes it.
 */
export const TVEventControl = {
  enableTVMenuKey(): void {},
  disableTVMenuKey(): void {},
  enableTVPanGesture(): void {},
  disableTVPanGesture(): void {},
  enableGestureHandlersCancelTouches(): void {},
  disableGestureHandlersCancelTouches(): void {},
};

/** A remote event as the Apple TV build reports it. */
export type {TVRemoteEvent};

const RECOVERY_KEYS = new Set(['up', 'down', 'left', 'right', 'select']);
const sharedTVEvents = createRemoteEventMultiplexer(
  onRaw => {
    const handler = new Vega.TVEventHandler();
    const settledRecovery = createSettledFocusRecovery();
    handler.enable(undefined, (_component, event) => {
      const raw = event as {eventType?: string; eventKeyAction?: number} | null | undefined;
      if (raw && typeof raw.eventType === 'string' && raw.eventKeyAction === 0) {
        const key = raw.eventType === 'enter' ? 'select' : raw.eventType;
        // Never recover focus synchronously on key-down: Volta briefly reports no focused tag
        // while moving focus natively, so synchronous recovery undoes live D-pad moves.
        settledRecovery.onKey(RECOVERY_KEYS.has(key));
      }
      onRaw(event as never);
    });
    return () => {
      settledRecovery.cancel();
      handler.disable();
    };
  },
  keyboardHasBack,
  debugConsole ? label => trace(label) : undefined,
);

export function useTVEventHandler(handler: (event: TVRemoteEvent) => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => sharedTVEvents.subscribe(event => latest.current(event)), []);
}

type Window = {width: number; height: number; scale: number; fontScale: number};
const asWindow = ({width, height, scale, fontScale}: Window): Window => ({width, height, scale, fontScale});

/** The design canvas, in place of the window. */
export function useWindowDimensions(): Window {
  const {width, height, scale, fontScale} = Vega.useWindowDimensions();
  return useMemo(() => asWindow(canvasFor({width, height, scale, fontScale})), [width, height, scale, fontScale]);
}

const sdkDimensions = Vega.Dimensions;
const dimensionsGet = (_dimension: 'window' | 'screen'): Window => asWindow(currentCanvas());
const dimensionsAddEventListener = (type: 'change', handler: (sizes: {window: Window; screen: Window}) => void) =>
  sdkDimensions.addEventListener(type, sizes => handler({window: asWindow(canvasFor(sizes.window)), screen: asWindow(canvasFor(sizes.screen))}));
export const Dimensions: typeof Vega.Dimensions = new Proxy(sdkDimensions, {
  get(target, name) {
    if (name === 'get') return dimensionsGet;
    if (name === 'addEventListener') return dimensionsAddEventListener;
    return (target as unknown as Record<string | symbol, unknown>)[name];
  },
});

/** Pixels per canvas point: 1 on a 1080p screen. */
const pixelRatioGet = (): number => currentCanvas().scale;
const pixelRatioGetPixelSize = (size: number): number => Math.round(size * currentCanvas().scale);
const pixelRatioRoundToNearest = (size: number): number => { const ratio = currentCanvas().scale; return Math.round(size * ratio) / ratio; };
export const PixelRatio: typeof Vega.PixelRatio = new Proxy(Vega.PixelRatio, {
  get(target, name) {
    if (name === 'get') return pixelRatioGet;
    if (name === 'getPixelSizeForLayoutSize') return pixelRatioGetPixelSize;
    if (name === 'roundToNearestPixel') return pixelRatioRoundToNearest;
    return (target as unknown as Record<string | symbol, unknown>)[name];
  },
});

/** A hairline is one pixel: on the canvas, one over its pixel ratio. */
export const StyleSheet: typeof Vega.StyleSheet = new Proxy(Vega.StyleSheet, {
  get(target, name) {
    if (name === 'hairlineWidth') return 1 / Math.max(1, Math.round(currentCanvas().scale));
    return (target as unknown as Record<string | symbol, unknown>)[name];
  },
});

/**
 * A modal is a window of its own, so its contents get the canvas too.
 * Before its `RCTModalHostView` tears down on Kepler, blur any focused modal child so Volta
 * never retains a dangling `RenderObject` focus target, then notify front guides to re-claim focus.
 */
export function Modal({children, ...props}: React.ComponentProps<typeof Vega.Modal>): React.ReactElement {
  const visible = props.visible !== false;
  const wasVisible = useRef(visible);
  useLayoutEffect(() => {
    if (visible) {
      wasVisible.current = true;
    } else if (wasVisible.current) {
      wasVisible.current = false;
      blurKeplerFocus();
      notifyModalClosed();
    }
  }, [visible]);
  useLayoutEffect(() => () => {
    if (wasVisible.current) {
      wasVisible.current = false;
      blurKeplerFocus();
      notifyModalClosed();
    }
  }, []);
  return React.createElement(Vega.Modal, props, React.createElement(Canvas, null, children, debugConsole ? React.createElement(DebugConsole) : null));
}
