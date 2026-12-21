/**
 * The spatial focus engine a TV browser does not have: the part of tvOS (and of Android TV's and
 * Fire TV's systems) that moves focus when an arrow key is pressed. The shared screens never move
 * focus by key themselves. The kit (`apps/native/src-next/kit/focus`) decides regions, entry,
 * memory and edges, and hands the engine only React Native's TV properties, which this file gives
 * meaning to over the DOM:
 *
 * - A region (`TVFocusGuideView`, `guide.tsx`). `focusable={false}` puts everything inside out of
 *   reach (a page that is not the front one, a player's hidden controls). `trapFocusUp/Down/Left/
 *   Right`: focus may not leave it that way. Focus arriving from outside goes to its destination
 *   (`destinations`, `setDestinations`), which may lie outside the region, as a tvOS focus guide's
 *   may (a one-pixel strip that sends Up to a tab). With `autoFocus` and no destination it goes to
 *   the control inside that had focus last, else to the one the key would reach anyway.
 * - `nextFocusUp/Down/Left/Right` on a control: where that key goes from it (a control or a
 *   region), before any geometry.
 * - `hasTVPreferredFocus`: where focus starts when nothing has it.
 * - `requestTVFocus()`: focus this, now (retried briefly while its control is still arriving).
 *
 * Inside a region, a key goes to the nearest reachable control in its direction (`geometry.ts`).
 * Focus is moved with `preventScroll`: the kit's rows and pages scroll themselves to follow focus
 * (`kit/layout/FocusAnchor.ts`), and any other scroll view is moved just enough to show the control.
 *
 * State lives on the elements (data attributes and weak maps), so the engine needs no React tree
 * of its own and the same rules hold for any control the screens draw.
 */
import type {Direction} from '../input/keymap';
import {choose, intersect, revealOffset, unscaled, type Candidate, type Rect} from './geometry';

type Target = Element | null | undefined;

export const GUIDE_ATTRIBUTE = 'data-tv-guide';
export const CLOSED_ATTRIBUTE = 'data-tv-closed';
export const AUTOFOCUS_ATTRIBUTE = 'data-tv-autofocus';
/** Set on a scroll view whose position the kit drives itself (`shims/reanimated/hooks.ts`). */
export const ANCHORED_ATTRIBUTE = 'data-tv-anchored';
export const trapAttribute = (direction: Direction): string => `data-tv-trap-${direction}`;

const nextFocus = new WeakMap<Element, Partial<Record<Direction, Element>>>();
const destinations = new WeakMap<Element, readonly Element[]>();
const remembered = new WeakMap<Element, Element>();
const preferred = new Set<Element>();
/** The controls that had focus, newest first: where focus returns when its control goes away. */
const history: Element[] = [];
const HISTORY = 30;
/** How long a request for a control that is still arriving keeps being tried (milliseconds). */
const RETRY_MS: readonly number[] = [16, 50, 150, 300, 600, 1000, 1500];
const REVEAL_MARGIN = 24;
/** A scroll view the kit drives is left alone unless the focused control is still wholly out of
 * view once the kit's slowest scroll has had time to finish. */
const ANCHORED_CHECK_MS = 450;

const elements = (value: unknown): Element[] => (Array.isArray(value) ? value : []).filter((target): target is Element => target instanceof Element);

/** What a control's `nextFocus*` props point at (`findNodeHandle` gives the element itself). */
export function setNextFocus(element: Element, edges: Partial<Record<Direction, unknown>>): void {
  const kept: Partial<Record<Direction, Element>> = {};
  for (const direction of ['up', 'down', 'left', 'right'] as const) {
    const target = edges[direction];
    if (target instanceof Element) kept[direction] = target;
  }
  if (Object.keys(kept).length) nextFocus.set(element, kept);
  else nextFocus.delete(element);
}

/** A region's destinations (`TVFocusGuideView`'s `destinations` prop and `setDestinations`). */
export function setDestinations(guide: Element, targets: unknown): void {
  const kept = elements(targets);
  if (kept.length) destinations.set(guide, kept);
  else destinations.delete(guide);
}

/**
 * `TVFocusGuideView`'s `destinations` prop, applied on each commit. `wasGiven` is whether the last
 * commit had the prop; the answer is whether this one does. While the prop is absent the
 * destinations are the kit's own (`setDestinations`, which `kit/focus/FocusRegion.tsx` sends each
 * time they change), so they are cleared only when the prop is dropped: a region keeps no
 * destination its screen took back.
 */
export function applyDestinationsProp(guide: Element, given: unknown, wasGiven: boolean): boolean {
  if (given) setDestinations(guide, given);
  else if (wasGiven) setDestinations(guide, []);
  return !!given;
}

export function setPreferred(element: Element, wanted: boolean): void {
  if (wanted) preferred.add(element);
  else preferred.delete(element);
}

export type GuideFlags = Readonly<{closed: boolean; autoFocus: boolean; traps: Readonly<Partial<Record<Direction, boolean>>>}>;

/** Marks `element` as a region with these rules. */
export function markGuide(element: Element, flags: GuideFlags): void {
  const flag = (name: string, on: boolean | undefined) => (on ? element.setAttribute(name, '') : element.removeAttribute(name));
  element.setAttribute(GUIDE_ATTRIBUTE, '');
  flag(CLOSED_ATTRIBUTE, flags.closed);
  flag(AUTOFOCUS_ATTRIBUTE, flags.autoFocus);
  for (const direction of ['up', 'down', 'left', 'right'] as const) flag(trapAttribute(direction), flags.traps[direction]);
  // A region that closes while it holds focus hands it on.
  if (flags.closed && element.contains(document.activeElement)) requestAnimationFrame(() => { if (!reachable(document.activeElement)) start(); });
}

const isGuide = (element: Element) => element.hasAttribute(GUIDE_ATTRIBUTE);

/** A control the remote can reach now: focusable, shown, and in no closed region. */
export function reachable(element: Element | null | undefined): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (element.tabIndex < 0 || element.hasAttribute('disabled')) return false;
  if (element.closest(`[${CLOSED_ATTRIBUTE}]`)) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return getComputedStyle(element).visibility !== 'hidden';
}

const CONTROLS = '[tabindex="0"], input:not([type="hidden"]), textarea';
function controls(scope: ParentNode = document): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(CONTROLS)).filter(reachable);
}

/** Whether a region takes over focus that arrives from outside it: it has destinations or `autoFocus`. */
function redirects(guide: Element): boolean {
  return guide.hasAttribute(AUTOFOCUS_ATTRIBUTE) || (destinations.get(guide)?.length ?? 0) > 0;
}

/**
 * The control a region hands focus to when focus arrives from outside it: its first destination that
 * can take focus, wherever it lies; with `autoFocus`, the control inside that had focus last; else
 * `fallback`, else its first control. `seen` holds the regions already asked on this way, so regions
 * whose destinations lead back to each other end instead of going round.
 */
function entry(guide: Element, fallback?: HTMLElement, seen: Set<Element> = new Set()): HTMLElement | undefined {
  seen.add(guide);
  for (const destination of destinations.get(guide) ?? []) {
    if (seen.has(destination)) continue;
    const found = resolve(destination, undefined, seen);
    if (found) return found;
  }
  if (guide.hasAttribute(AUTOFOCUS_ATTRIBUTE)) {
    const last = remembered.get(guide);
    if (last && guide.contains(last) && reachable(last)) return last;
  }
  return fallback ?? controls(guide)[0];
}

/** A target that is a control, or a region's entry. */
function resolve(target: Target, fallback?: HTMLElement, seen: Set<Element> = new Set()): HTMLElement | undefined {
  if (!target || !target.isConnected) return undefined;
  if (isGuide(target)) return target.closest(`[${CLOSED_ATTRIBUTE}]`) ? undefined : entry(target, fallback, seen);
  if (reachable(target)) return target;
  return controls(target)[0];
}

function guidesAround(element: Element): Element[] {
  const found: Element[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) if (isGuide(node)) found.push(node);
  return found;
}

/** How many views around a focused control may carry its focus scale. */
const SCALE_WRAPPERS = 4;
const sameBox = (a: DOMRect, b: DOMRect) =>
  Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.right - b.right) < 1 && Math.abs(a.bottom - b.bottom) < 1;

/**
 * Where a control is drawn, as a native engine measures it: without its own focus scale, and cut
 * to the views that clip it (a closed rail's items are laid out at full width under the page). A
 * control scrolled wholly out of its row is measured where it lies, so a row can still bring it in.
 */
function measure(element: Element, clips: Map<Element, Rect | null>, ownScale: boolean): Rect {
  const box = element.getBoundingClientRect();
  let rect: Rect = {left: box.left, top: box.top, right: box.right, bottom: box.bottom};
  // The kit grows a focused control by scaling it or a view drawn exactly around it (a card's
  // focus wrapper): both are measured at rest.
  for (let node: Element | null = element, depth = 0; ownScale && node && depth < SCALE_WRAPPERS; node = node.parentElement, depth++) {
    if (node !== element && !sameBox(node.getBoundingClientRect(), box)) break;
    const scale = /^matrix\(([^,]+),[^,]+,[^,]+,([^,]+),/.exec(getComputedStyle(node).transform);
    if (scale) rect = unscaled(rect, Number(scale[1]) || 1, Number(scale[2]) || 1);
  }
  let clipped: Rect | undefined = rect;
  for (let node = element.parentElement; node && node !== document.body && clipped; node = node.parentElement) {
    let clip = clips.get(node);
    if (clip === undefined) {
      const style = getComputedStyle(node);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') clip = null;
      else {const r = node.getBoundingClientRect(); clip = {left: r.left, top: r.top, right: r.right, bottom: r.bottom};}
      clips.set(node, clip);
    }
    if (clip) clipped = intersect(clipped, clip);
  }
  return clipped ?? rect;
}

/**
 * Regions that are targets in their own right, as a `UIFocusGuide` is on tvOS: one with
 * destinations or `autoFocus` catches a key that reaches its frame, even where no control inside
 * lies in line (a closed rail, whose only reachable item sits far above or below the focused card).
 */
function catchingGuides(scope: ParentNode, from: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(`[${GUIDE_ATTRIBUTE}]`)).filter(guide =>
    !guide.contains(from) && redirects(guide)
    && !guide.closest(`[${CLOSED_ATTRIBUTE}]`) && hasArea(guide) && getComputedStyle(guide).visibility !== 'hidden');
}

function hasArea(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** The nearest control `direction` reaches from `from`, inside `scope`: its own region first. */
function nearest(from: HTMLElement, direction: Direction, scope: ParentNode): HTMLElement | undefined {
  const clips = new Map<Element, Rect | null>();
  const origin = measure(from, clips, true), region = guidesAround(from)[0];
  const related = (candidate: HTMLElement) => candidate === from || candidate.contains(from) || from.contains(candidate);
  if (region && (scope === document || (scope as Element).contains(region))) {
    const inside = controls(region).filter(candidate => !related(candidate))
      .map((candidate): Candidate<HTMLElement> => ({item: candidate, rect: measure(candidate, clips, false), inRegion: true}));
    const found = choose(origin, inside, direction);
    if (found) return found;
  }
  const outside = controls(scope).filter(candidate => !related(candidate) && !(region && region.contains(candidate)))
    .map((candidate): Candidate<HTMLElement> => ({item: candidate, rect: measure(candidate, clips, false), inRegion: false}));
  // Controls are listed first, so a control as near as its region's frame wins, as UIKit prefers a
  // focusable view in line over the guide around it.
  const guides = catchingGuides(scope, from).filter(guide => !(region && region.contains(guide)))
    .map((guide): Candidate<HTMLElement> => ({item: guide, rect: measure(guide, clips, false), inRegion: false}));
  const found = choose(origin, [...outside, ...guides], direction);
  if (!found || !isGuide(found)) return found;
  // A region reached by its frame hands focus to its entry; failing that, to its control nearest the key.
  const within = controls(found).map((candidate): Candidate<HTMLElement> => ({item: candidate, rect: measure(candidate, clips, false), inRegion: true}));
  return entry(found, choose(origin, within, direction) ?? within[0]?.item);
}

/** Move focus one step. Answers whether focus moved (or will, once its target arrives). */
export function move(direction: Direction): boolean {
  const from = document.activeElement;
  if (!reachable(from)) return start();
  const explicit = nextFocus.get(from)?.[direction];
  if (explicit) {
    // An edge that points at the control itself (or at a region that hands focus straight back to
    // it) is a wall, as on tvOS.
    const target = explicit === from ? from : resolve(explicit);
    if (target === from) return false;
    if (target) return focusElement(target);
    // The kit's edge points at a region still coming back (the spotlight returning over Home's
    // preview): focus goes there once it can, unless the viewer has moved on meanwhile.
    if (!target && explicit.isConnected) {
      for (const delay of RETRY_MS) setTimeout(() => {
        if (document.activeElement !== from) return;
        const late = resolve(explicit);
        if (late && late !== from) focusElement(late);
      }, delay);
      return true;
    }
  }
  // The innermost region that keeps focus from leaving this way bounds the search.
  const trap = guidesAround(from).find(guide => guide.hasAttribute(trapAttribute(direction)));
  const found = nearest(from, direction, trap ?? document);
  if (!found) return false;
  // Entering regions from outside: the outermost one entered with a destination or a memory decides.
  const entered = guidesAround(found).filter(guide => !guide.contains(from)).reverse();
  for (const guide of entered) {
    if (!redirects(guide)) continue;
    const target = entry(guide, found);
    if (target && target !== found) return focusElement(target);
  }
  return focusElement(found);
}

/** Focus where it was before when nothing has it (a sheet or the player closed), as the native
 * engines do; failing that, where the screen starts: a preferred control, else the first. */
export function start(): boolean {
  for (const element of history) if (reachable(element)) return focusElement(element);
  for (const element of Array.from(preferred).reverse()) if (reachable(element)) return focusElement(element);
  const first = controls()[0];
  return first ? focusElement(first) : false;
}

function remember(element: Element): void {
  for (const guide of guidesAround(element)) remembered.set(guide, element);
}

function scrollable(node: HTMLElement, axis: 'x' | 'y'): boolean {
  const style = getComputedStyle(node);
  const overflow = axis === 'x' ? style.overflowX : style.overflowY;
  if (overflow !== 'auto' && overflow !== 'scroll') return false;
  return axis === 'x' ? node.scrollWidth > node.clientWidth + 1 : node.scrollHeight > node.clientHeight + 1;
}

/** Moves `node` along `axis` just enough to show `element`. */
function revealIn(node: HTMLElement, element: HTMLElement, axis: 'x' | 'y', onlyIfHidden: boolean): void {
  const box = node.getBoundingClientRect(), target = element.getBoundingClientRect();
  const horizontal = axis === 'x';
  const size = horizontal ? node.offsetWidth : node.offsetHeight;
  // The canvas may be drawn scaled (a desktop window): rectangles are in screen pixels, offsets are not.
  const scale = size ? (horizontal ? box.width : box.height) / size : 1;
  if (!(scale > 0)) return;
  const viewportStart = horizontal ? box.left : box.top, viewportEnd = horizontal ? box.right : box.bottom;
  const start = horizontal ? target.left : target.top, end = horizontal ? target.right : target.bottom;
  if (onlyIfHidden && end > viewportStart && start < viewportEnd) return;
  const offset = horizontal ? node.scrollLeft : node.scrollTop;
  const contentStart = offset + (start - viewportStart) / scale, contentEnd = offset + (end - viewportStart) / scale;
  const next = revealOffset(offset, horizontal ? node.clientWidth : node.clientHeight, horizontal ? node.scrollWidth : node.scrollHeight, contentStart, contentEnd, REVEAL_MARGIN);
  if (Math.abs(next - offset) < 1) return;
  if (horizontal) node.scrollLeft = next;
  else node.scrollTop = next;
}

/** Scroll views the kit does not place itself are moved just enough to show the control. */
function reveal(element: HTMLElement): void {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const anchored = node.hasAttribute(ANCHORED_ATTRIBUTE);
    for (const axis of ['x', 'y'] as const) {
      if (!scrollable(node, axis)) continue;
      if (!anchored) {revealIn(node, element, axis, false); continue;}
      const scroller = node;
      setTimeout(() => {
        if (document.activeElement === element && scroller.isConnected) revealIn(scroller, element, axis, true);
      }, ANCHORED_CHECK_MS);
    }
  }
}

/** Focus `element` without the browser's own scrolling. */
export function focusElement(element: HTMLElement): boolean {
  if (!reachable(element)) return false;
  element.focus({preventScroll: true});
  if (document.activeElement !== element) return false;
  remember(element);
  // The control's own focus handlers have run: a row that places itself has done so.
  reveal(element);
  return true;
}

/** `requestTVFocus()`: focus this now, or as soon as it can take focus (a page still opening, not
 * laid out yet), unless focus has meanwhile landed somewhere the viewer can see. */
export function requestFocus(element: HTMLElement): void {
  const attempt = () => {const target = resolve(element); return !!target && focusElement(target);};
  if (attempt()) return;
  const before = document.activeElement;
  for (const delay of RETRY_MS) {
    setTimeout(() => {
      if (document.activeElement !== before && reachable(document.activeElement)) return;
      const target = resolve(element);
      if (target && document.activeElement !== target) attempt();
    }, delay);
  }
}

/** What has focus, by its test ID: for diagnostics and the browser tests. */
export function focusedTestId(): string | undefined {
  const element = document.activeElement;
  return element instanceof HTMLElement ? element.getAttribute('data-testid') ?? undefined : undefined;
}

let installed = false;
/** Starts the engine on this document. Safe to call more than once. */
export function installFocusEngine(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  (HTMLElement.prototype as unknown as {requestTVFocus: () => void}).requestTVFocus = function requestTVFocus(this: HTMLElement) {
    requestFocus(this);
  };
  // Focus that goes nowhere (its control was removed) is given a home on the next frame, as the
  // native engines do: the remembered control of a region still on screen, else the start.
  document.addEventListener('focusout', event => {
    if ((event as FocusEvent).relatedTarget) return;
    requestAnimationFrame(() => { if (!reachable(document.activeElement)) start(); });
  }, true);
  document.addEventListener('focusin', event => {
    if (!(event.target instanceof Element)) return;
    remember(event.target);
    const index = history.indexOf(event.target);
    if (index >= 0) history.splice(index, 1);
    history.unshift(event.target);
    history.length = Math.min(history.length, HISTORY);
  }, true);
  // A screen that appears while nothing has focus gets its start, as on tvOS, once it has settled:
  // the kit asks for each screen's own starting focus as its parts arrive, and a control focused
  // before that would take its place. Only added and removed views are watched.
  const SETTLE_MS = 300, LATEST_MS = 1200;
  let settling: ReturnType<typeof setTimeout> | undefined, latest: ReturnType<typeof setTimeout> | undefined;
  const home = () => {
    clearTimeout(settling); clearTimeout(latest); settling = latest = undefined;
    if (!reachable(document.activeElement)) start();
  };
  new MutationObserver(() => {
    if (reachable(document.activeElement)) return;
    clearTimeout(settling);
    settling = setTimeout(home, SETTLE_MS);
    latest ??= setTimeout(home, LATEST_MS);
  }).observe(document.documentElement, {childList: true, subtree: true});
}

/** Where a key would go from the focused control, and why: for a debugging session (`?debugfocus`). */
export function explain(direction: Direction): Record<string, unknown> {
  const from = document.activeElement as HTMLElement | null;
  const name = (element: Element | undefined | null) => element ? `${element.getAttribute('data-testid') ?? element.tagName}@${Math.round(element.getBoundingClientRect().left)},${Math.round(element.getBoundingClientRect().top)}` : null;
  if (!reachable(from)) return {from: null};
  const trap = guidesAround(from).find(guide => guide.hasAttribute(trapAttribute(direction)));
  const found = nearest(from, direction, trap ?? document);
  return {
    from: name(from), regions: guidesAround(from).map(name), explicit: name(nextFocus.get(from)?.[direction]), trap: name(trap), found: name(found),
    entered: found ? guidesAround(found).filter(guide => !guide.contains(from)).reverse().map(guide => ({guide: name(guide), redirects: redirects(guide), entry: name(entry(guide, found))})) : [],
  };
}
