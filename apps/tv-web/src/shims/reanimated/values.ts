/**
 * Shared values and the frame loop behind the lite Reanimated stand-in (`./index.ts`).
 *
 * A TV browser has one thread, so a "shared value" here is an observable box: reading `.value`
 * inside a tracked function (an animated style, a reaction, a derived value) records it as a
 * dependency, and writing it notifies everything that read it. Assigning an animation (from
 * `withTiming` and friends, `./animations.ts`) starts it on a single `requestAnimationFrame` loop
 * that advances every running value once per frame; finishing or cancelling calls the animation's
 * callback on a later frame, never inside the assignment, as Reanimated does.
 */
import {isAnimation, type AnimationSpec, type Running} from './animations';

type Listener = () => void;

let tracking: Set<SharedValue<unknown>> | undefined;

/** Runs `read`, collecting every shared value it reads. */
export function track<T>(read: () => T): {result: T; reads: Set<SharedValue<unknown>>} {
  const previous = tracking, reads = new Set<SharedValue<unknown>>();
  tracking = reads;
  try {
    return {result: read(), reads};
  } finally {
    tracking = previous;
  }
}

/** Runs `read` without recording what it reads (a callback that only peeks). */
export function untracked<T>(read: () => T): T {
  const previous = tracking;
  tracking = undefined;
  try {
    return read();
  } finally {
    tracking = previous;
  }
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const running = new Set<SharedValue<unknown>>();
let frame: number | undefined;

function schedule(): void {
  if (frame !== undefined || running.size === 0) return;
  frame = requestAnimationFrame(tick);
}

function tick(timestamp: number): void {
  frame = undefined;
  // A frame's timestamp is when the frame began, which can be a little before an animation that
  // was started during it: never step backwards.
  const at = Math.max(timestamp, 0);
  for (const value of [...running]) value.advance(at);
  schedule();
}

/** Callbacks run after the frame (or the assignment) that ended the animation. */
function later(callback: () => void): void {
  queueMicrotask(callback);
}

export class SharedValue<T> {
  private current: T;
  private readonly listeners = new Set<Listener>();
  private readonly keyed = new Map<number | string, (value: T) => void>();
  private animation: {spec: AnimationSpec; run: Running} | undefined;

  constructor(initial: T) {
    this.current = initial;
  }

  get value(): T {
    tracking?.add(this as SharedValue<unknown>);
    return this.current;
  }

  set value(next: T) {
    this.assign(next);
  }

  get(): T {
    return this.value;
  }

  set(next: T | ((previous: T) => T)): void {
    this.assign(typeof next === 'function' && !isAnimation(next) ? (next as (previous: T) => T)(this.current) : next as T);
  }

  modify(modifier?: (value: T) => T, forceUpdate = true): void {
    const next = modifier ? modifier(this.current) : this.current;
    this.stop(false);
    this.publish(next, forceUpdate);
  }

  addListener(id: number | string, listener: (value: T) => void): void {
    this.keyed.set(id, listener);
  }

  removeListener(id: number | string): void {
    this.keyed.delete(id);
  }

  /** Change notifications for the stand-in's own hooks and components. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stops a running animation where it is; its callback hears `false` unless `silently`. */
  stop(report = true): void {
    const animation = this.animation;
    if (!animation) return;
    this.animation = undefined;
    running.delete(this as SharedValue<unknown>);
    animation.run.cancel();
    if (report && animation.spec.callback) {
      const callback = animation.spec.callback, value = this.current;
      later(() => callback(false, value));
    }
  }

  /** One frame of the running animation. */
  advance(at: number): void {
    const animation = this.animation;
    if (!animation) {
      running.delete(this as SharedValue<unknown>);
      return;
    }
    const done = animation.run.step(at);
    this.publish(animation.run.value as T);
    if (!done || this.animation !== animation) return;
    this.animation = undefined;
    running.delete(this as SharedValue<unknown>);
    if (animation.spec.callback) {
      const callback = animation.spec.callback, value = this.current;
      later(() => callback(true, value));
    }
  }

  private assign(next: T): void {
    this.stop();
    if (!isAnimation(next)) {
      this.publish(next);
      return;
    }
    const spec = next as AnimationSpec;
    this.animation = {spec, run: spec.begin(this.current, now())};
    running.add(this as SharedValue<unknown>);
    schedule();
  }

  private publish(next: T, force = false): void {
    if (!force && Object.is(next, this.current)) return;
    this.current = next;
    for (const listener of [...this.listeners]) listener();
    if (this.keyed.size) for (const listener of [...this.keyed.values()]) listener(next);
  }
}

export function makeMutable<T>(initial: T): SharedValue<T> {
  return new SharedValue(initial);
}

export function isSharedValue(value: unknown): value is SharedValue<unknown> {
  return value instanceof SharedValue;
}

export function cancelAnimation<T>(value: SharedValue<T> | undefined | null): void {
  value?.stop();
}

/** Whether a frame is pending: the end-to-end tests wait for motion to settle. */
export function animating(): boolean {
  return running.size > 0;
}
