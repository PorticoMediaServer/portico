export type HomeRowBox = Readonly<{id: string; y: number; height: number}>;

/** Sorted row geometry is also used on the UI thread. JS is notified only when
 * the intersecting range changes, not once per scrolling frame. */
export function homeVisibleRange(boxes: readonly HomeRowBox[], offset: number, height: number): readonly [number, number] {
  'worklet';
  let low = 0, high = boxes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (boxes[middle].y + boxes[middle].height <= offset) low = middle + 1;
    else high = middle;
  }
  const first = low;
  high = boxes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (boxes[middle].y < offset + Math.max(0, height)) low = middle + 1;
    else high = middle;
  }
  return [first, Math.max(first - 1, low - 1)];
}

/** Progressive Home row mounting for lite hardware tiers (1 GiB Vega sticks):
 * mount the initial visible fold immediately so `home-painted` and Row 0 focus are instant,
 * then yield between Fabric commits so large catalogs never block JSReactThread past LCM watchdog. */
export const HOME_LITE_INITIAL_ROWS = 2;
export const HOME_LITE_REVEAL_STEP = 1;
export const HOME_LITE_REVEAL_DELAY_MS = 60;
export const HOME_LITE_OVERSCAN = 1;

/** Keep neighbors available for native TV Up/Down and keep the original return
 * target resident even while an overlay owns focus. Other rows become spacers.
 * When `revealLimit` is provided (lite tier cold boot), viewport+overscan mounting is capped to
 * rows `< revealLimit` while pinned/focused rows and their immediate neighbors still mount at once. */
export function homeMountedRows(
  count: number,
  first: number,
  last: number,
  pinned: readonly number[],
  overscan = 2,
  revealLimit?: number,
): ReadonlySet<number> {
  const mounted = new Set<number>();
  const add = (from: number, to: number, limit = count - 1) => {
    for (let index = Math.max(0, from); index <= Math.min(limit, to); index++) mounted.add(index);
  };
  const windowLimit = revealLimit !== undefined ? Math.min(count - 1, Math.max(-1, revealLimit - 1)) : count - 1;
  add(first - overscan, Math.max(first, last) + overscan, windowLimit);
  for (const index of pinned) if (index >= 0 && index < count) add(index - 1, index + 1);
  return mounted;
}
