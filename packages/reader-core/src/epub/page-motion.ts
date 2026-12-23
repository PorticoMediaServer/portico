import {motion, reducedMotion, springs, springPosition} from '../../../design/src/index.ts';

export type DragSample = Readonly<{at: number; position: number}>;
/** The stretch of a drag its release speed is taken over, in ms. */
const VELOCITY_WINDOW = 100;
/** Adds where the finger is now, letting go of what is older than the window. */
export function sampleDrag(samples: DragSample[], at: number, position: number): void {
  samples.push({at, position});
  while (samples.length > 2 && at - samples[0].at > VELOCITY_WINDOW) samples.shift();
}
/** The finger's speed over the window, in px/s. The last two touch points alone are too close together to give one: a
 * finger lifting, or a resampled touch, steps back a few pixels and would read as a fast swipe the other way. */
export function dragVelocity(samples: readonly DragSample[]): number {
  const first = samples[0], last = samples[samples.length - 1];
  return first && last.at > first.at ? (last.position - first.position) / (last.at - first.at) * 1000 : 0;
}

/** A quarter of the width, or a physical flick, turns the page; RTL mirrors the intent. A flick only ever turns the way
 * the page was dragged: flung back, a page stays, unless the drag was too long for the fling to bring it home. */
export function pageGesture(width: number, displacement: number, velocity: number, rtl = false): -1 | 0 | 1 {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(displacement) || !Number.isFinite(velocity)) return 0;
  const distance = displacement * (rtl ? -1 : 1), speed = velocity * (rtl ? -1 : 1);
  if (Math.abs(distance) < width / 4 && Math.abs(speed) < 600) return 0;
  const carried = (distance + speed * VELOCITY_WINDOW / 1000) * Math.sign(distance);
  if (distance * speed < 0 && Math.abs(speed) >= 600 && carried < width / 4) return 0;
  const direction = distance || speed;
  return direction < 0 ? 1 : -1;
}

/** The finger's speed relative to the distance left to travel, as the settle spring takes it. A finger let go at the
 * target, or a pixel from it, leaves almost nothing to divide by: unbounded, that launches the spring screens past
 * the page and keeps it ringing for seconds. */
function launchSpeed(distance: number, velocity: number): number {
  return Math.abs(distance) < 1 || !Number.isFinite(velocity) ? 0 : Math.max(-10, Math.min(60, velocity / distance));
}
/** How long the settle spring takes to rest, in ms; a distance too short to see takes one frame. */
function settleTime(distance: number, launch: number): number {
  if (Math.abs(distance) < 1) return 1;
  let last = 0;
  for (let ms = 0; ms < 3000; ms++) if (Math.abs(springPosition(springs.settle, ms / 1000, launch) - 1) >= .002) last = ms;
  return last + 1;
}

/** The settle spring sampled for WAAPI: linear keyframe positions from `from` to `to`, launched at the
 * finger's `velocity` (px/s), ending exactly at `to`, with a 0.002 rest threshold. */
export function settleFrames(from: number, to: number, velocity = 0): Readonly<{values: readonly number[]; duration: number}> {
  const distance = to - from, normalized = launchSpeed(distance, velocity);
  const duration = settleTime(distance, normalized), steps = Math.max(2, Math.ceil(duration / 16));
  return {values: Array.from({length: steps + 1}, (_, i) => i === steps ? to : from + distance * springPosition(springs.settle, duration * i / steps / 1000, normalized)), duration};
}

/** Canonical out (.2,.8,.2,1), evaluated against elapsed time, not parameter u. */
export function pageOut(time: number): number {
  if (time <= 0) return 0;if (time >= 1) return 1;
  let low = 0, high = 1;
  for (let n = 0; n < 24; n++) {const u = (low + high) / 2, x = .6 * u - .6 * u * u + u * u * u;if (x < time) low = u;else high = u;}
  const u = (low + high) / 2;return 2.4 * u - 1.8 * u * u + .4 * u * u * u;
}

export type PageTurnPaint = Readonly<{translation: number; opacity: number}>;
export type PageTurnPorts = Readonly<{
  frame(callback: (now: number) => void): number; cancelFrame(id: number): void;
  /** Exact original renderer/view/turn, never a new mounted publication. */
  current(): boolean; reduced(): boolean;
  paint(value: PageTurnPaint): void; commit(offset: number): void;
}>;

/** Construction is inert. The owner publishes this exact turn, then starts it.
 * Only transform/opacity paint while moving; the real scroll offset commits once. */
export function createPageTurnAnimation(input: Readonly<{from: number; to: number; offset: number; velocity?: number; spring?: boolean; ports: PageTurnPorts}>) {
  const {ports, from, to, offset} = input, velocity = Number.isFinite(input.velocity) ? input.velocity! : 0;
  let live = true, started = false, frame: number | undefined, start: number | undefined, fadeStart: number | undefined;
  let paint: PageTurnPaint = {translation: from, opacity: 1}, committed = false;
  let resolve!: (accepted: boolean) => void;
  const finished = new Promise<boolean>(done => {resolve = done;});
  const owns = () => {
    if (!live) return false;
    let accepted = false;try {accepted = ports.current();} catch { /* A refused original view has no paint authority. */ }
    return live && accepted;
  };
  const reduced = () => {try {return ports.reduced() !== false;} catch {return true;}};
  const settle = (accepted: boolean) => {if (!live) return;live = false;if (frame !== undefined) ports.cancelFrame(frame);frame = undefined;resolve(accepted);};
  const apply = (value: PageTurnPaint) => {if (!owns()) return false;paint = value;ports.paint(value);return owns();};
  const commit = () => {
    if (committed) return owns();
    if (!owns()) return false;
    ports.commit(offset);committed = true;return owns();
  };
  const launch = launchSpeed(to - from, velocity), duration = input.spring ? settleTime(to - from, launch) : motion.slow;
  /** A frame that fails ends the turn as refused. Left unsettled, the turn would hold the reader's lock with the
   * page wherever that frame had put it. */
  function step(now: number) {
    try {advance(now);} catch {settle(false);}
  }
  function advance(now: number) {
    frame = undefined;
    if (!owns()) {settle(false);return;}
    start ??= now;
    const reduce = reduced();
    if (!owns()) {settle(false);return;}
    if (reduce || fadeStart !== undefined) {
      fadeStart ??= now;
      const progress = Math.min(1, Math.max(0, (now - fadeStart) / reducedMotion.durationMs));
      if (progress < .5) {
        if (!apply({translation: paint.translation, opacity: 1 - progress * 2})) {settle(false);return;}
      } else {
        // Hide first, then snap to the real page at zero opacity. No spring or
        // transform interpolation survives a reduced-motion switch mid-turn.
        if (!committed && (!apply({translation: paint.translation, opacity: 0}) || !commit())) {settle(false);return;}
        if (!apply({translation: 0, opacity: (progress - .5) * 2})) {settle(false);return;}
      }
      if (progress >= 1) {settle(true);return;}
    } else {
      const elapsed = Math.max(0, now - start), time = Math.min(1, elapsed / duration);
      // The page stays between the finger and its target, and the turn is over once it arrives: past the target
      // the spring would only show the page after next.
      const position = Math.max(0, input.spring ? springPosition(springs.settle, elapsed / 1000, launch) : pageOut(time));
      const progress = position >= 1 ? 1 : time;
      if (!apply({translation: from + (to - from) * Math.min(1, position), opacity: 1})) {settle(false);return;}
      if (progress >= 1) {
        if (!commit() || !apply({translation: 0, opacity: 1})) {settle(false);return;}
        settle(true);return;
      }
    }
    if (owns()) frame = ports.frame(step);else settle(false);
  }
  return {finished,
    start() {if (!live || started) return;started = true;if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(offset)) {settle(false);return;}frame = ports.frame(step);},
    cancel() {
      if (!live) return;
      // Withdraw before cancellation/current callbacks can reenter this record.
      settle(false);
      let current = false;try {current = ports.current();} catch { /* Original view retired. */ }
      if (current) ports.paint({translation: 0, opacity: 1});
    },
  };
}
