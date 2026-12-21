/**
 * The Reanimated hooks the shared screens use, over the observable shared values in `./values.ts`.
 *
 * - `useAnimatedStyle` returns a handle whose style is recomputed when a value it read changes; the
 *   animated components (`./components.tsx`) write that style straight to their element, so a
 *   running animation never re-renders React.
 * - `useAnimatedReaction` and `useDerivedValue` re-run when what they read changes, batched to one
 *   run per frame (a microtask after the frame loop), as Reanimated runs its mappers once a frame.
 * - `useAnimatedScrollHandler` and `useAnimatedRef` + `scrollTo` drive React Native Web's scroll
 *   views directly.
 */
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {ANCHORED_ATTRIBUTE} from '../../focus/engine';
import {SharedValue, track, untracked} from './values';

const STYLE = Symbol('portico.animatedStyle');
type Style = Record<string, unknown>;

/** Keeps a set of subscriptions equal to the values last read. */
class Subscriptions {
  private readonly active = new Map<SharedValue<unknown>, () => void>();
  constructor(private readonly changed: () => void) {}

  follow(reads: Set<SharedValue<unknown>>): void {
    for (const [value, off] of this.active) {
      if (!reads.has(value)) {
        off();
        this.active.delete(value);
      }
    }
    for (const value of reads) if (!this.active.has(value)) this.active.set(value, value.subscribe(this.changed));
  }

  clear(): void {
    for (const off of this.active.values()) off();
    this.active.clear();
  }
}

/**
 * What `useAnimatedStyle` returns. Its data lives behind a symbol, so a handle that reaches an
 * ordinary view by mistake contributes no style instead of breaking the page.
 */
export type AnimatedStyleHandle = {readonly [STYLE]: AnimatedStyleState};

class AnimatedStyleState {
  current: Style = {};
  private reads = new Set<SharedValue<unknown>>();
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions = new Subscriptions(() => this.invalidate());
  private live = false;
  private pending = false;

  constructor(private updater: () => Style) {}

  update(updater: () => Style): void {
    this.updater = updater;
    this.evaluate();
  }

  attach(): void {
    this.live = true;
    this.subscriptions.follow(this.reads);
  }

  sync(): void {
    if (this.live) this.subscriptions.follow(this.reads);
  }

  detach(): void {
    this.live = false;
    this.subscriptions.clear();
  }

  listen(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private evaluate(): void {
    const {result, reads} = track(this.updater);
    this.current = result ?? {};
    this.reads = reads;
  }

  private invalidate(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (!this.live) return;
      this.evaluate();
      this.subscriptions.follow(this.reads);
      for (const listener of [...this.listeners]) listener();
    });
  }
}

export function animatedStyleState(value: unknown): AnimatedStyleState | undefined {
  return typeof value === 'object' && value !== null ? (value as Partial<AnimatedStyleHandle>)[STYLE] : undefined;
}

export function useAnimatedStyle<T extends Style>(updater: () => T, _dependencies?: readonly unknown[]): T {
  const [handle] = useState(() => {
    const state = new AnimatedStyleState(updater);
    return Object.freeze({[STYLE]: state}) as AnimatedStyleHandle;
  });
  const state = handle[STYLE];
  state.update(updater);
  useLayoutEffect(() => {
    state.attach();
    return () => state.detach();
  }, [state]);
  useLayoutEffect(() => state.sync());
  return handle as unknown as T;
}

export function useSharedValue<T>(initial: T): SharedValue<T> {
  const [value] = useState(() => new SharedValue(initial));
  useEffect(() => () => value.stop(false), [value]);
  return value;
}

/** Runs `prepare` now and whenever a value it read changes; `react` gets its result. */
function useMapper<T>(prepare: () => T, react: (next: T, previous: T | null) => void, dependencies: readonly unknown[] | undefined): void {
  const latest = useRef({prepare, react});
  latest.current = {prepare, react};
  useLayoutEffect(() => {
    let previous: T | null = null, pending = false, live = true;
    const run = () => {
      pending = false;
      if (!live) return;
      const {result, reads} = track(() => latest.current.prepare());
      subscriptions.follow(reads);
      const before = previous;
      previous = result;
      untracked(() => latest.current.react(result, before));
    };
    const subscriptions = new Subscriptions(() => {
      if (pending) return;
      pending = true;
      queueMicrotask(run);
    });
    run();
    return () => {
      live = false;
      subscriptions.clear();
    };
    // Without dependencies the mapper follows its closure, as Reanimated's does: every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, dependencies ?? [{}]);
}

export function useAnimatedReaction<T>(prepare: () => T, react: (prepared: T, previous: T | null) => void, dependencies?: readonly unknown[]): void {
  useMapper(prepare, react, dependencies);
}

export function useDerivedValue<T>(updater: () => T, dependencies?: readonly unknown[]): SharedValue<T> {
  const [derived] = useState(() => new SharedValue<T>(untracked(updater)));
  useMapper(updater, next => {
    derived.value = next;
  }, dependencies);
  return derived;
}

type ScrollEventLike = {contentOffset: {x: number; y: number}; contentSize?: unknown; layoutMeasurement?: unknown};
type ScrollHandlers = ((event: ScrollEventLike, context: Record<string, unknown>) => void)
  | Partial<Record<'onScroll' | 'onBeginDrag' | 'onEndDrag' | 'onMomentumBegin' | 'onMomentumEnd', (event: ScrollEventLike, context: Record<string, unknown>) => void>>;

export const SCROLL_HANDLER = Symbol('portico.scrollHandler');

export function useAnimatedScrollHandler(handlers: ScrollHandlers, _dependencies?: readonly unknown[]): (event: unknown) => void {
  const latest = useRef(handlers);
  latest.current = handlers;
  return useMemo(() => {
    const context: Record<string, unknown> = {};
    const handle = (event: unknown) => {
      const native = ((event as {nativeEvent?: ScrollEventLike})?.nativeEvent ?? event) as ScrollEventLike;
      const current = latest.current;
      if (typeof current === 'function') current(native, context);
      else current.onScroll?.(native, context);
    };
    return Object.assign(handle, {[SCROLL_HANDLER]: true});
  }, []);
}


type ScrollHost = {scrollTo?(options: {x?: number; y?: number; animated?: boolean}): void; getScrollableNode?(): unknown};
export type AnimatedRef<T> = {(component?: T | null): T | null; current: T | null};

/**
 * A ref whose scroll view is moved by `scrollTo` from a reaction. The scroll view is marked as
 * anchored so the focus engine's own reveal (`focus/engine.ts`) leaves its scrolling to the screen.
 */
export function useAnimatedRef<T>(): AnimatedRef<T> {
  return useMemo(() => {
    const ref = ((component?: T | null) => {
      if (component !== undefined) {
        ref.current = component;
        const scrollable = (component as ScrollHost | null)?.getScrollableNode?.();
        if (scrollable instanceof Element) scrollable.setAttribute(ANCHORED_ATTRIBUTE, '');
      }
      return ref.current;
    }) as AnimatedRef<T>;
    ref.current = null;
    return ref;
  }, []);
}

export function scrollTo(ref: AnimatedRef<unknown> | {current: unknown} | null | undefined, x: number, y: number, animated: boolean): void {
  const host = ref?.current as ScrollHost | null | undefined;
  host?.scrollTo?.({x, y, animated});
}
