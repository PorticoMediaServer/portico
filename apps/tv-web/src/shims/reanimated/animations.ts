/**
 * The animations the shared screens assign to shared values (`withTiming`, `withSpring`,
 * `withDecay`, `withDelay`, `withSequence`, `withRepeat`), stepped by the frame loop in
 * `./values.ts`.
 *
 * Each is a specification that can be begun more than once (a repeat restarts it), from the value
 * the shared value holds when it starts. Only numbers move; any other value (a colour string, a
 * transform list) jumps to its destination on the first frame, which is what a lite device should
 * do anyway.
 */
import {springPosition, type Spring} from '@portico/design';

export type AnimationCallback = (finished?: boolean, current?: unknown) => void;

/** One run of an animation. `step` answers whether it has finished. */
export interface Running {
  readonly value: unknown;
  step(at: number): boolean;
  cancel(): void;
}

export interface AnimationSpec {
  readonly __porticoAnimation: true;
  readonly callback?: AnimationCallback;
  /** `toward` replaces the destination (a reversed repeat runs back to where it began). */
  begin(from: unknown, at: number, toward?: unknown): Running;
}

export function isAnimation(value: unknown): value is AnimationSpec {
  return typeof value === 'object' && value !== null && (value as {__porticoAnimation?: unknown}).__porticoAnimation === true;
}

type Easing = (progress: number) => number;
/** Reanimated's `Easing.bezier` returns a factory object; React Native's returns the function. */
type EasingInput = Easing | {factory: () => Easing};

const linear: Easing = progress => progress;
// Reanimated's default timing curve, `Easing.inOut(Easing.quad)`.
const inOutQuad: Easing = t => (t < .5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

function easingOf(input: EasingInput | undefined): Easing {
  if (!input) return inOutQuad;
  if (typeof input === 'function') return input;
  return typeof input.factory === 'function' ? input.factory() : linear;
}

const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function jump(to: unknown): Running {
  return {value: to, step: () => true, cancel() {}};
}

export type TimingConfig = {duration?: number; easing?: EasingInput; reduceMotion?: unknown};

export function withTiming<T>(toValue: T, config: TimingConfig = {}, callback?: AnimationCallback): T {
  const duration = Math.max(0, config.duration ?? 300), easing = easingOf(config.easing);
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    callback,
    begin(from, start, toward = toValue) {
      if (!numeric(from) || !numeric(toward)) return jump(toward);
      const run = {
        value: from as unknown,
        step(at: number) {
          const progress = duration === 0 ? 1 : Math.min(1, Math.max(0, (at - start) / duration));
          run.value = progress >= 1 ? toward : from + (toward - from) * easing(progress);
          return progress >= 1;
        },
        cancel() {},
      };
      return run;
    },
  };
  return spec as unknown as T;
}

export type SpringConfig = Partial<Spring> & {velocity?: number; duration?: number; dampingRatio?: number; reduceMotion?: unknown;
  restDisplacementThreshold?: number; restSpeedThreshold?: number; overshootClamping?: boolean};

// Reanimated 4's defaults.
const DEFAULT_SPRING: Spring = {damping: 120, stiffness: 900, mass: 4};
const SPRING_LIMIT_SECONDS = 3;

export function withSpring<T>(toValue: T, config: SpringConfig = {}, callback?: AnimationCallback): T {
  if (config.duration !== undefined) {
    // A duration-based spring: an ease-out over that time looks the same at TV distance.
    return withTiming(toValue, {duration: config.duration, easing: t => 1 - (1 - t) ** 3}, callback);
  }
  const spring: Spring = {
    damping: config.damping ?? DEFAULT_SPRING.damping,
    stiffness: config.stiffness ?? DEFAULT_SPRING.stiffness,
    mass: config.mass ?? DEFAULT_SPRING.mass,
  };
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    callback,
    begin(from, start, toward = toValue) {
      if (!numeric(from) || !numeric(toward) || from === toward) return jump(toward);
      const distance = toward - from, velocity = (config.velocity ?? 0) / distance;
      let previous = 0;
      const run = {
        value: from as unknown,
        step(at: number) {
          const seconds = Math.max(0, (at - start) / 1000);
          let position = springPosition(spring, seconds, velocity);
          if (config.overshootClamping) position = Math.min(1, position);
          const settled = seconds >= SPRING_LIMIT_SECONDS || seconds > .05 && Math.abs(1 - position) < .002 && Math.abs(position - previous) < .0005;
          previous = position;
          run.value = settled ? toward : from + distance * position;
          return settled;
        },
        cancel() {},
      };
      return run;
    },
  };
  return spec as unknown as T;
}

export type DecayConfig = {velocity?: number; deceleration?: number; clamp?: readonly [number, number]; velocityFactor?: number;
  rubberBandEffect?: boolean; rubberBandFactor?: number; reduceMotion?: unknown};

export function withDecay(config: DecayConfig = {}, callback?: AnimationCallback): number {
  const deceleration = config.deceleration ?? .998;
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    callback,
    begin(from, start) {
      if (!numeric(from)) return jump(from);
      let velocity = (config.velocity ?? 0) * (config.velocityFactor ?? 1), position = from, last = start;
      const [low, high] = config.clamp ?? [-Infinity, Infinity];
      const run = {
        value: from as unknown,
        step(at: number) {
          const elapsed = Math.max(0, at - last);
          last = at;
          velocity *= deceleration ** elapsed;
          position += velocity * elapsed / 1000;
          const clamped = Math.min(high, Math.max(low, position));
          run.value = clamped;
          return clamped !== position || Math.abs(velocity) < 1;
        },
        cancel() {},
      };
      return run;
    },
  };
  return spec as unknown as number;
}

export function withDelay<T>(delayMs: number, animation: T): T {
  const inner = animation as unknown as AnimationSpec;
  if (!isAnimation(inner)) return withTiming(animation, {duration: delayMs, easing: t => (t >= 1 ? 1 : 0)});
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    callback: inner.callback,
    begin(from, start, toward) {
      let current: Running | undefined;
      const run = {
        value: from,
        step(at: number) {
          if (!current) {
            if (at - start < delayMs) return false;
            current = inner.begin(from, at, toward);
          }
          const done = current.step(at);
          run.value = current.value;
          return done;
        },
        cancel() {
          current?.cancel();
        },
      };
      return run;
    },
  };
  // The inner animation's callback belongs to this wrapper now: the shared value calls it once.
  return spec as unknown as T;
}

export function withSequence<T>(...animations: T[]): T {
  const specs = animations.map(animation => (isAnimation(animation) ? animation : withTiming(animation, {duration: 0}) as unknown as AnimationSpec));
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    begin(from, start) {
      let index = 0, current: Running | undefined = specs[0]?.begin(from, start);
      const run = {
        value: from,
        step(at: number) {
          while (current) {
            const done = current.step(at);
            run.value = current.value;
            if (!done) return false;
            const finished = specs[index]!.callback, value = run.value;
            if (finished) queueMicrotask(() => finished(true, value));
            index += 1;
            current = specs[index]?.begin(run.value, at);
          }
          return true;
        },
        cancel() {
          current?.cancel();
          const value = run.value;
          for (const pending of specs.slice(index)) if (pending.callback) queueMicrotask(() => pending.callback!(false, value));
          current = undefined;
        },
      };
      return run;
    },
  };
  return spec as unknown as T;
}

export function withRepeat<T>(animation: T, numberOfReps = 2, reverse = false, callback?: AnimationCallback, _reduceMotion?: unknown): T {
  const inner = animation as unknown as AnimationSpec;
  if (!isAnimation(inner)) return animation;
  const spec: AnimationSpec = {
    __porticoAnimation: true,
    callback,
    begin(from, start) {
      let iteration = 0, current = inner.begin(from, start);
      const run = {
        value: from,
        step(at: number) {
          const done = current.step(at);
          run.value = current.value;
          if (!done) return false;
          iteration += 1;
          if (inner.callback) {
            const value = run.value;
            queueMicrotask(() => inner.callback!(true, value));
          }
          if (numberOfReps > 0 && iteration >= numberOfReps) return true;
          current = reverse ? inner.begin(run.value, at, iteration % 2 === 1 ? from : undefined) : inner.begin(from, at);
          return false;
        },
        cancel() {
          current.cancel();
        },
      };
      return run;
    },
  };
  return spec as unknown as T;
}
