/**
 * How far a control is from the focused one in the direction of a key: the measure the focus
 * engine (`engine.ts`) uses to choose where an arrow goes, as the native TV engines do. The edge
 * closest along the key's axis wins, and sideways distance counts double against a candidate, so
 * Down from a card in a grid keeps its column and Right in a row stays in the row.
 *
 * Pure functions over rectangles, so they are tested without a browser.
 */
import type {Direction} from '../input/keymap';

export type Rect = Readonly<{left: number; top: number; right: number; bottom: number}>;

const SLACK = 1;

/** How far `candidate` is from `from` in `direction`, or Infinity when it does not lie that way. */
export function distance(from: Rect, candidate: Rect, direction: Direction): number {
  let along: number, across: number;
  if (direction === 'left' || direction === 'right') {
    along = direction === 'right' ? candidate.left - from.right : from.left - candidate.right;
    if (along < -SLACK) {
      // Overlapping on the axis still counts when the candidate's centre lies that way.
      const centre = (candidate.left + candidate.right) / 2, fromCentre = (from.left + from.right) / 2;
      if (direction === 'right' ? centre <= fromCentre + SLACK : centre >= fromCentre - SLACK) return Infinity;
      along = 0;
    }
    across = candidate.bottom < from.top ? from.top - candidate.bottom : candidate.top > from.bottom ? candidate.top - from.bottom : 0;
  } else {
    along = direction === 'down' ? candidate.top - from.bottom : from.top - candidate.bottom;
    if (along < -SLACK) {
      const centre = (candidate.top + candidate.bottom) / 2, fromCentre = (from.top + from.bottom) / 2;
      if (direction === 'down' ? centre <= fromCentre + SLACK : centre >= fromCentre - SLACK) return Infinity;
      along = 0;
    }
    across = candidate.right < from.left ? from.left - candidate.right : candidate.left > from.right ? candidate.left - from.right : 0;
  }
  return Math.max(0, along) + across * 2;
}

/** Whether `candidate` lies in line with `from` across the key's axis (the "beam"): overlapping it
 * vertically for Left and Right, horizontally for Up and Down. Rectangles that only touch (a closed
 * rail clipped at the page's edge, a card at rest a fraction of a pixel inside it) are not in line. */
export function inBeam(from: Rect, candidate: Rect, direction: Direction): boolean {
  return direction === 'left' || direction === 'right'
    ? candidate.top < from.bottom - SLACK && candidate.bottom > from.top + SLACK
    : candidate.left < from.right - SLACK && candidate.right > from.left + SLACK;
}

/** `rect` with a uniform scale about its centre removed: a focused card drawn 1.08 times larger is
 * measured at its resting size, so growing on focus never changes where the next key goes. */
export function unscaled(rect: Rect, scaleX: number, scaleY: number): Rect {
  if (!(scaleX > 0) || !(scaleY > 0) || (scaleX === 1 && scaleY === 1)) return rect;
  const cx = (rect.left + rect.right) / 2, cy = (rect.top + rect.bottom) / 2;
  const halfWidth = (rect.right - rect.left) / scaleX / 2, halfHeight = (rect.bottom - rect.top) / scaleY / 2;
  return {left: cx - halfWidth, right: cx + halfWidth, top: cy - halfHeight, bottom: cy + halfHeight};
}

/** `rect` cut to `clip`, or undefined when nothing of it is inside. */
export function intersect(rect: Rect, clip: Rect): Rect | undefined {
  const left = Math.max(rect.left, clip.left), top = Math.max(rect.top, clip.top);
  const right = Math.min(rect.right, clip.right), bottom = Math.min(rect.bottom, clip.bottom);
  return right > left && bottom > top ? {left, top, right, bottom} : undefined;
}

export type Candidate<T> = Readonly<{item: T; rect: Rect; inRegion: boolean}>;

/**
 * The candidate a key reaches from `from`. As the kit's focus model has it, a key moves focus inside
 * the focused control's region (a row, a grid, a row of buttons) first; only when nothing in the
 * region lies that way does it look further, and then only at controls in line with the key, so Up
 * from the top of a page does not jump sideways into the rail.
 */
export function choose<T>(from: Rect, candidates: Iterable<Candidate<T>>, direction: Direction): T | undefined {
  let inside: T | undefined, insideScore = Infinity, outside: T | undefined, outsideScore = Infinity;
  for (const candidate of candidates) {
    const score = distance(from, candidate.rect, direction);
    if (!Number.isFinite(score)) continue;
    if (candidate.inRegion) {
      if (score < insideScore) {inside = candidate.item; insideScore = score;}
    } else if (inBeam(from, candidate.rect, direction) && score < outsideScore) {
      outside = candidate.item; outsideScore = score;
    }
  }
  return inside ?? outside;
}

/**
 * Where a scroll view along one axis comes to rest to show `[start, end)` (content coordinates),
 * moving as little as possible: unchanged when it is already in view, otherwise just far enough to
 * bring the near edge in, keeping `margin` between it and the viewport's edge.
 */
export function revealOffset(offset: number, viewport: number, content: number, start: number, end: number, margin = 0): number {
  const max = Math.max(0, content - viewport);
  let next = offset;
  if (start - margin < offset) next = start - margin;
  else if (end + margin > offset + viewport) next = Math.min(start - margin, end + margin - viewport);
  return Math.max(0, Math.min(max, next));
}
