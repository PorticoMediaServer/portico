/**
 * `react-native`, as the shared TV screens (`apps/native/src-next`) see it in a TV browser.
 *
 * Everything is react-native-web except the exports below, which the shared code uses with the
 * names and behaviour of the Apple TV build (react-native-tvos), as the Fire TV app's shim does
 * (`apps/vega/src/shims/react-native.ts`):
 *
 * - `Platform`: a television (`isTV`) on the web (`OS` is `web`, which the shared kit treats as a
 *   television with a geometric focus engine, like tvOS, whose Back opens the rail on Home first).
 * - `View`, `Pressable`, `TextInput`, `TVFocusGuideView`, `findNodeHandle`: the focus engine
 *   (`focus/engine.ts`, `components.tsx`, `focus/guide.tsx`); a host's handle is its element.
 * - `useTVEventHandler`, `TVEventHandler`, `TVEventControl`, `BackHandler`: the remote
 *   (`input/remote.ts` reports through `input/tv-events.ts`).
 * - `NativeModules`, `NativeEventEmitter`, `requireNativeComponent`, `UIManager`: Portico's modules
 *   and views, from the Fire TV bridge (`apps/vega/src/bridge`) over browser stand-ins for the
 *   Amazon SDK (`src/sdk`).
 * - `useWindowDimensions`, `Dimensions`, `PixelRatio`, `StyleSheet.hairlineWidth`, `Modal`: the
 *   1920×1080 design canvas (`canvas.tsx`).
 * - `Keyboard`: whether a text field is being typed into (its on-screen keyboard is up).
 * - `AppState`: the platform's foreground and low-memory signals (`app-state.ts`).
 *
 * Vite resolves `react-native` to this file for everything outside this folder (`vite/config.ts`).
 */
import React, {useEffect, useRef} from 'react';
import * as Web from 'react-native-web';
import {porticoModules, porticoViewConfigs, porticoViews} from '../../../vega/src/bridge';
import {eventsOf, type ModuleEvents} from '../../../vega/src/bridge/events';
import {addBackHandler, addTVListener, type TVRemoteEvent} from '../input/tv-events';
import {platform} from '../platform/active';
import {Canvas, currentCanvas, subscribeCanvas, useCanvas} from './canvas';

export * from 'react-native-web';
export {View, Pressable, TextInput} from './components';
export {TVFocusGuideView} from '../focus/guide';
export {AppState} from './app-state';

export type FocusGuideMethods = {setDestinations(destinations: unknown[]): void};
export type HWEvent = TVRemoteEvent;
export type {TVRemoteEvent};

export const Platform = {
  ...Web.Platform,
  OS: 'web' as const,
  isTV: true,
  isTVOS: false,
  isPad: false,
  Version: '',
  /** What the shared code reads of the system: the TV platform is named by `device-platform.ts`. */
  constants: {isTesting: false, reactNativeVersion: {major: 0, minor: 83, patch: 0}, Model: '', Release: ''},
  select<T>(choices: {web?: T; native?: T; default?: T; [os: string]: T | undefined}): T | undefined {
    return 'web' in choices ? choices.web : 'default' in choices ? choices.default : undefined;
  },
};

/** The element itself: what `nextFocus*` and `setDestinations` take here. */
export function findNodeHandle(host: unknown): any {
  if (host instanceof Element) return host;
  const scrollable = (host as {getScrollableNode?: () => unknown} | null)?.getScrollableNode?.();
  return scrollable instanceof Element ? scrollable : null;
}

export function useTVEventHandler(handler: (event: HWEvent) => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => addTVListener(event => latest.current(event)), []);
}

export class TVEventHandler {
  static addListener(listener: (event: HWEvent) => void): {remove(): void} {
    return {remove: addTVListener(listener)};
  }
}

/** On an Apple TV this decides whether Menu reaches the app. Here Back always reaches it first. */
export const TVEventControl = {
  enableTVMenuKey(): void {},
  disableTVMenuKey(): void {},
  enableTVPanGesture(): void {},
  disableTVPanGesture(): void {},
  enableGestureHandlersCancelTouches(): void {},
  disableGestureHandlersCancelTouches(): void {},
};

export const BackHandler = {
  addEventListener(_type: 'hardwareBackPress', handler: () => boolean | null | undefined): {remove(): void} {
    return addBackHandler(handler);
  },
  exitApp(): void {
    platform.exitApp();
  },
};

export const NativeModules: Record<string, any> = new Proxy(porticoModules as Record<string, unknown>, {
  get: (modules, name) => (typeof name === 'string' ? modules[name] : undefined),
  has: (modules, name) => typeof name === 'string' && name in modules,
});

export const TurboModuleRegistry = {
  get: (_name: string): undefined => undefined,
  getEnforcing: (name: string): never => {
    throw new Error(`${name} is not available`);
  },
};

type Subscription = {remove(): void};

/** `new NativeEventEmitter(module)`: a Portico module's own events. */
export class NativeEventEmitter {
  private readonly events: ModuleEvents | undefined;
  constructor(module?: unknown) {
    this.events = eventsOf(module);
  }
  addListener(eventType: string, listener: (event: any) => void, context?: object): Subscription {
    return this.events ? this.events.addListener(eventType, context ? listener.bind(context) : listener) : {remove() {}};
  }
  removeAllListeners(eventType: string): void {
    this.events?.removeAll(eventType);
  }
  listenerCount(eventType: string): number {
    return this.events ? this.events.count(eventType) : 0;
  }
  emit(eventType: string, ...params: unknown[]): void {
    this.events?.emit(eventType, params[0]);
  }
}

const Absent = (): null => null;
export function requireNativeComponent<T>(viewName: string): React.ComponentType<T> {
  return (porticoViews[viewName] ?? Absent) as React.ComponentType<T>;
}

export const UIManager = new Proxy(Web.UIManager as unknown as Record<string | symbol, unknown>, {
  get(target, name) {
    if (name === 'hasViewManagerConfig') return (view: string) => porticoViewConfigs.has(view);
    if (name === 'getViewManagerConfig') return (view: string) => (porticoViewConfigs.has(view) ? {} : null);
    return target[name];
  },
}) as unknown as typeof Web.UIManager & {hasViewManagerConfig(name: string): boolean};

export function registerCallableModule(_name: string, _module: unknown): void {}

type Window = {width: number; height: number; scale: number; fontScale: number};
const asWindow = ({width, height, scale, fontScale}: Window): Window => ({width, height, scale, fontScale});

/** The design canvas, in place of the window. */
export function useWindowDimensions(): Window {
  return asWindow(useCanvas());
}

export const Dimensions = {
  get: (_dimension: 'window' | 'screen'): Window => asWindow(currentCanvas()),
  addEventListener(_type: 'change', handler: (sizes: {window: Window; screen: Window}) => void): Subscription {
    return {remove: subscribeCanvas(() => {
      const canvas = asWindow(currentCanvas());
      handler({window: canvas, screen: canvas});
    })};
  },
  set: (): void => {},
};

/** Pixels per canvas point: 1 on a 1080p screen. */
export const PixelRatio = {
  get: (): number => currentCanvas().scale,
  getFontScale: (): number => 1,
  getPixelSizeForLayoutSize: (size: number): number => Math.round(size * currentCanvas().scale),
  roundToNearestPixel: (size: number): number => {
    const ratio = currentCanvas().scale;
    return Math.round(size * ratio) / ratio;
  },
};

/** A hairline is one pixel: on the canvas, one over its pixel ratio. */
export const StyleSheet: typeof Web.StyleSheet = new Proxy(Web.StyleSheet, {
  get(target, name) {
    if (name === 'hairlineWidth') return 1 / Math.max(1, Math.round(currentCanvas().scale));
    return (target as unknown as Record<string | symbol, unknown>)[name];
  },
});

/** A modal is drawn over the page, outside the app's canvas: its contents get the canvas too. */
export function Modal({children, ...props}: React.ComponentProps<typeof Web.Modal>): React.ReactElement {
  return React.createElement(Web.Modal, props, React.createElement(Canvas, null, children));
}

const editing = (): HTMLInputElement | HTMLTextAreaElement | undefined => {
  const element = document.activeElement;
  return (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && !element.readOnly && !element.disabled ? element : undefined;
};

/** The on-screen keyboard is up while a text field is being typed into. */
export const Keyboard = {
  isVisible: (): boolean => editing() !== undefined,
  dismiss(): void {
    editing()?.blur();
  },
  metrics: (): undefined => undefined,
  addListener(type: string, listener: () => void): Subscription {
    const event = type === 'keyboardDidShow' || type === 'keyboardWillShow' ? 'focusin' : type === 'keyboardDidHide' || type === 'keyboardWillHide' ? 'focusout' : '';
    if (!event) return {remove() {}};
    const handler = (domEvent: Event) => {
      const target = domEvent.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) listener();
    };
    document.addEventListener(event, handler, true);
    return {remove: () => document.removeEventListener(event, handler, true)};
  },
  removeAllListeners(_type: string): void {},
  scheduleLayoutAnimation(): void {},
};

/** React Native's developer menu: none in a television build. */
export const DevSettings = {addMenuItem: (_title: string, _handler: () => void): void => {}, reload: (_reason?: string): void => { location.reload(); }};

/** iOS `NSUserDefaults`: nothing is kept there on a television (the development kit reads it). */
export const Settings = {
  get: (_key: string): unknown => undefined,
  set: (_settings: Record<string, unknown>): void => {},
  watchKeys: (_keys: string | string[], _callback: () => void): number => 0,
  clearWatch: (_watchId: number): void => {},
};
