import * as Vega from '@amazon-devices/react-native-kepler';
import React, {createContext, forwardRef, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {lastBackAt, remoteMoves, remotePresses} from './remote-keys';
import {afterTyping, isTyping, keyboardHasBack} from './typing';

/**
 * `TVFocusGuideView` as the Apple TV build means it, in the three respects where the SDK's differs.
 *
 * `focusable={false}`: nothing inside the guide can be reached with the remote. The shared code
 * relies on it to keep a text field's real input, a screen that is not the front one, and the
 * player's hidden controls out of the way. The SDK's guide is a view that passes `focusable` on
 * to itself, which says nothing about what is inside it. Here the guide tells its contents
 * instead: a `Pressable` inside an unreachable guide is not focusable, and a `TextInput` there
 * exists only while it is being typed into (`pressable.tsx`, `text-input.tsx`). The guide still
 * gets the prop: a guide that is focusable is how focus arriving from outside finds its way in.
 *
 * `autoFocus`: focus entering the guide goes to the control inside it that had focus last, or to
 * its first one. The SDK's guide remembers the last one natively and keeps sending focus there
 * after that control has been hidden or has gone (a destination root the shell keeps alive but
 * not displayed, a card a list no longer mounts), where focus is refused or lost. So the choice
 * is made here, from the controls that are in reach right now, and given to the guide as its
 * destination.
 *
 * Focus that is nowhere. On tvOS the focus engine finds a new home for focus whenever the focused
 * view goes away: a pushed screen takes it, and the screen beneath takes it back. On Vega nothing
 * does, and the remote then moves nothing. A screen's guide (one told whether it is the front
 * screen, `focusable={true | false}`) therefore asks for focus when it becomes the front screen,
 * or gets its first control, while no control holds it.
 */
export const Unreachable = createContext(false);

type FocusNode = {requestTVFocus?: () => void};

export type KeplerFocusDirection = 'up' | 'down' | 'left' | 'right' | 'all';
export type NextFocusDirection = 'up' | 'down' | 'left' | 'right';
export type NextFocusMap = Partial<Record<NextFocusDirection, number | undefined>>;
export type KeplerFocusManagerLike = Readonly<{
  getFocused?: () => number | undefined;
  focus?: (tag: number) => void;
  blur?: (tag: number) => void;
  setNextFocus?: (fromTag: number, toTag: number, direction: KeplerFocusDirection) => void;
  clearNextFocus?: (fromTag: number, direction?: KeplerFocusDirection) => void;
}>;

const NEXT_FOCUS_DIRECTIONS: readonly NextFocusDirection[] = ['up', 'down', 'left', 'right'];
const RAW_REQUEST_TV_FOCUS = Symbol('porticoRawRequestTVFocus');
type WrappedFocusNode = FocusNode & {[RAW_REQUEST_TV_FOCUS]?: (() => void) | null};

const MAX_STALE_FOCUSABLE_TAGS = 512;
const liveFocusableTags = new Set<number>();
const staleFocusableTags = new Set<number>();
const detachedFocusableTags = new Set<number>();
const committedFocusableTags = new Set<number>();
const pendingFocusCommitWaiters = new Map<number, Set<() => void>>();
const pendingFocusRearmWaiters = new Map<number, Set<() => void>>();
const activeRearmTokens = new Set<object>();
const rearmDrainWaiters = new Set<() => void>();
let cachedWaveFocusedTag: number | undefined;
let waveFocusedTagValid = false;

/** Invalidates the per-microtask `FocusManager.getFocused()` cache after imperative focus/blur. */
export function invalidateFocusedTagCache(): void {
  waveFocusedTagValid = false;
  cachedWaveFocusedTag = undefined;
}

/** Reads `FocusManager.getFocused()` at most once per microtask/wave flush across all guides and Pressables. */
export function getCachedFocusedTag(manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): number | undefined {
  if (!waveFocusedTagValid) {
    waveFocusedTagValid = true;
    try { cachedWaveFocusedTag = manager?.getFocused?.(); } catch { cachedWaveFocusedTag = undefined; }
    queueMicrotask(() => { waveFocusedTagValid = false; });
  }
  return cachedWaveFocusedTag;
}

function isHiddenStyle(style: unknown): boolean {
  if (!style) return false;
  if (Array.isArray(style)) {
    for (let i = style.length - 1; i >= 0; i--) {
      const entry = style[i];
      if (!entry) continue;
      if (Array.isArray(entry)) {
        if (isHiddenStyle(entry)) return true;
      } else if (typeof entry === 'object' && 'display' in entry) {
        return (entry as {display?: unknown}).display === 'none';
      }
    }
    return false;
  }
  return typeof style === 'object' && (style as {display?: unknown}).display === 'none';
}

/** Marks a guide or Pressable focusability re-arm wave as in flight so focus retries stay armed until it settles. */
export function beginRearmWave(token: object): void {
  activeRearmTokens.add(token);
}

/** Marks a guide or Pressable re-arm wave complete; wakes drain waiters once all in-flight waves settle. */
export function endRearmWave(token: object): void {
  if (!activeRearmTokens.delete(token)) return;
  if (activeRearmTokens.size === 0 && rearmDrainWaiters.size > 0) {
    const waiters = [...rearmDrainWaiters];
    rearmDrainWaiters.clear();
    for (const wake of waiters) wake();
  }
}

/** Returns true while any guide or Pressable focusability re-arm wave is currently in flight. */
export function hasActiveRearmWave(): boolean {
  return activeRearmTokens.size > 0;
}

/** Subscribes a one-shot callback to fire when all in-flight re-arm waves finish settling. */
export function awaitRearmWaveDrain(onDrain: () => void): () => void {
  if (activeRearmTokens.size === 0) return () => {};
  rearmDrainWaiters.add(onDrain);
  return () => { rearmDrainWaiters.delete(onDrain); };
}

/** Schedules a callback after the current Fabric commit flushes to Volta (next animation frame, or macrotask in headless tests). */
export function scheduleAfterCommit(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => callback());
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    };
  }
  const timer = setTimeout(callback, 0);
  (timer as {unref?: () => void}).unref?.();
  return () => clearTimeout(timer);
}

/** Notifies pending focus retries that `tag` finished a post-unblock focusability re-arm commit. */
export function noteFocusableTagRearmed(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0 || detachedFocusableTags.has(tag)) return;
  const waiters = pendingFocusRearmWaiters.get(tag);
  if (!waiters) return;
  pendingFocusRearmWaiters.delete(tag);
  for (const retry of [...waiters]) retry();
}

/** Subscribes a focus retry to wake immediately when `tag` finishes a focusability re-arm pulse. */
export function awaitFocusableTagRearm(tag: number, onRearm: () => void): () => void {
  if (!Number.isInteger(tag) || tag <= 0 || detachedFocusableTags.has(tag)) {
    return () => {};
  }
  let waiters = pendingFocusRearmWaiters.get(tag);
  if (!waiters) {
    waiters = new Set();
    pendingFocusRearmWaiters.set(tag, waiters);
  }
  waiters.add(onRearm);
  return () => {
    const current = pendingFocusRearmWaiters.get(tag);
    if (!current) return;
    current.delete(onRearm);
    if (current.size === 0) pendingFocusRearmWaiters.delete(tag);
  };
}

/** Records a mounted, reachable Kepler focusable tag so focus recovery distinguishes live views from dangling RenderObjects. */
export function noteFocusableTagLive(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0) return;
  staleFocusableTags.delete(tag);
  detachedFocusableTags.delete(tag);
  liveFocusableTags.add(tag);
}

/** Records a reachable tag whose Fabric layout has committed in Volta, flushing any waiting focus claims. */
export function noteFocusableTagCommitted(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0 || detachedFocusableTags.has(tag)) return;
  const first = !committedFocusableTags.has(tag);
  committedFocusableTags.add(tag);
  if (first) {
    const waiters = pendingFocusCommitWaiters.get(tag);
    if (waiters) {
      pendingFocusCommitWaiters.delete(tag);
      for (const retry of [...waiters]) retry();
    }
  }
}

/** Subscribes a focus request to fire once `tag` finishes its native Fabric layout commit in Volta. */
export function awaitFocusableTagCommit(tag: number, onCommit: () => void): () => void {
  if (!Number.isInteger(tag) || tag <= 0 || committedFocusableTags.has(tag) || detachedFocusableTags.has(tag)) {
    return () => {};
  }
  let waiters = pendingFocusCommitWaiters.get(tag);
  if (!waiters) {
    waiters = new Set();
    pendingFocusCommitWaiters.set(tag, waiters);
  }
  waiters.add(onCommit);
  return () => {
    const current = pendingFocusCommitWaiters.get(tag);
    if (!current) return;
    current.delete(onCommit);
    if (current.size === 0) pendingFocusCommitWaiters.delete(tag);
  };
}

/** Records a still-mounted but unreachable/unfocusable Kepler tag so Volta's stale `getFocused()` can be blurred and reclaimed. */
export function noteFocusableTagStale(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0) return;
  liveFocusableTags.delete(tag);
  staleFocusableTags.delete(tag);
  staleFocusableTags.add(tag);
  if (staleFocusableTags.size > MAX_STALE_FOCUSABLE_TAGS) {
    const oldest = staleFocusableTags.values().next().value;
    if (oldest !== undefined) staleFocusableTags.delete(oldest);
  }
}

/** Records an already-unmounted/detached Kepler tag. Volta rejects `FocusManager.blur(detachedTag)`
 *  with `invalid tag`, so recovery must reclaim focus directly onto a live tag instead of calling blur. */
export function noteFocusableTagDetached(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0) return;
  noteFocusableTagStale(tag);
  committedFocusableTags.delete(tag);
  pendingFocusCommitWaiters.delete(tag);
  pendingFocusRearmWaiters.delete(tag);
  detachedFocusableTags.delete(tag);
  detachedFocusableTags.add(tag);
  if (detachedFocusableTags.size > MAX_STALE_FOCUSABLE_TAGS) {
    const oldest = detachedFocusableTags.values().next().value;
    if (oldest !== undefined) detachedFocusableTags.delete(oldest);
  }
}

/** Returns true when `tag` was already unmounted/detached from Fabric. */
export function isDetachedFocusableTag(tag: number | undefined): boolean {
  return tag !== undefined && detachedFocusableTags.has(tag);
}

/** Returns true when a native tag returned by `FocusManager.getFocused()` is detached, unfocusable, or absent from live mounted Pressables. */
export function isStaleFocusableTag(tag: number | undefined): boolean {
  if (tag === undefined) return false;
  if (detachedFocusableTags.has(tag) || staleFocusableTags.has(tag)) return true;
  return liveFocusableTags.size > 0 && !liveFocusableTags.has(tag);
}

/** Resets live/stale/detached/committed focusable tag sets (for deterministic unit tests). */
export function resetFocusableTagTracking(): void {
  liveFocusableTags.clear();
  staleFocusableTags.clear();
  detachedFocusableTags.clear();
  committedFocusableTags.clear();
  pendingFocusCommitWaiters.clear();
  pendingFocusRearmWaiters.clear();
  activeRearmTokens.clear();
  rearmDrainWaiters.clear();
  invalidateFocusedTagCache();
}

export function markRawRequestTVFocus(node: unknown, own: (() => void) | undefined): void {
  if (!node || typeof node !== 'object') return;
  try { (node as WrappedFocusNode)[RAW_REQUEST_TV_FOCUS] = own ?? null; } catch { /* frozen stub */ }
}

export function clearRawRequestTVFocus(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  try { delete (node as WrappedFocusNode)[RAW_REQUEST_TV_FOCUS]; } catch { /* frozen stub */ }
}

export function keplerFocusManager(): KeplerFocusManagerLike | undefined {
  try { return (Vega as {FocusManager?: KeplerFocusManagerLike}).FocusManager; } catch { return undefined; }
}

/** Resolves a positive numeric Kepler native view tag from a host ref or existing handle. */
export function resolveKeplerTag(node: unknown): number | null {
  if (typeof node === 'number') return Number.isInteger(node) && node > 0 ? node : null;
  if (!node || typeof node !== 'object') return null;
  try {
    const tag = typeof Vega.findNodeHandle === 'function' ? Vega.findNodeHandle(node as never) : null;
    if (typeof tag === 'number' && Number.isInteger(tag) && tag > 0) return tag;
  } catch { /* host may already be detaching */ }
  const raw = (node as {_nativeTag?: unknown})._nativeTag;
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

/**
 * Synchronizes dynamic `nextFocus{Up,Down,Left,Right}` numeric tags with Kepler's native
 * `FocusManager` TurboModule. Kepler Fabric prop updates on already-mounted views (such as
 * `TVRail` items whose `nextFocusRight` changes when switching between Home, Search, and Music)
 * do not reliably update Volta's directional graph unless pushed through `FocusManager`.
 */
export function syncKeplerNextFocus(
  node: unknown,
  desired: NextFocusMap,
  applied: NextFocusMap,
  manager: KeplerFocusManagerLike | undefined = keplerFocusManager(),
  force = false,
): void {
  const fromTag = resolveKeplerTag(node);
  if (fromTag === null || !manager) return;
  for (const direction of NEXT_FOCUS_DIRECTIONS) {
    const raw = desired[direction];
    const nextTag = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
    if (!force && applied[direction] === nextTag) continue;
    if (nextTag !== undefined) {
      if (typeof manager.setNextFocus === 'function') {
        try {
          manager.setNextFocus(fromTag, nextTag, direction);
          applied[direction] = nextTag;
        } catch { /* host or target may be unmounting */ }
      }
    } else if (applied[direction] !== undefined) {
      if (typeof manager.clearNextFocus === 'function') {
        try {
          manager.clearNextFocus(fromTag, direction);
          applied[direction] = undefined;
        } catch { /* host may be unmounting */ }
      }
    }
  }
}

/**
 * Clears all previously applied native `nextFocus*` links for a detaching or unfocusable node so
 * Volta never follows stale directional handles after unmount.
 */
export function clearKeplerNextFocus(
  node: unknown,
  applied: NextFocusMap,
  manager: KeplerFocusManagerLike | undefined = keplerFocusManager(),
): void {
  const fromTag = resolveKeplerTag(node);
  if (fromTag !== null && manager && typeof manager.clearNextFocus === 'function') {
    for (const direction of NEXT_FOCUS_DIRECTIONS) {
      if (applied[direction] === undefined) continue;
      try { manager.clearNextFocus(fromTag, direction); } catch { /* host may already be detaching */ }
      applied[direction] = undefined;
    }
    return;
  }
  for (const direction of NEXT_FOCUS_DIRECTIONS) applied[direction] = undefined;
}

/**
 * Blurs a single host if Volta's native focus manager currently holds it. Called when a focused
 * `Pressable` unmounts or becomes unreachable so Volta never keeps a dangling `RenderObject`
 * pointer (`ERROR Volta: [AbiUtils] IView not found for the RenderObject`).
 */
export function blurHostIfFocused(
  node: unknown,
  manager: KeplerFocusManagerLike | undefined = keplerFocusManager(),
): void {
  const tag = resolveKeplerTag(node);
  if (tag === null || isDetachedFocusableTag(tag) || typeof manager?.getFocused !== 'function' || typeof manager?.blur !== 'function') return;
  try {
    if (manager.getFocused() === tag) {
      manager.blur(tag);
      invalidateFocusedTagCache();
    }
  } catch { /* focus manager unavailable or view already gone */ }
}

/**
 * When a request that has not landed is made again. The tail is long because of what it outlasts on
 * a 1 GB stick: a page being uncovered re-arms its controls one guide at a time, which takes seconds
 * there, and none of them can take focus before its turn. It costs nothing where it is not needed,
 * as a request ends the moment it lands.
 */
const FOCUS_CONFIRM_DELAYS: readonly number[] = [40, 120, 260, 500, 850, 1400, 2200, 3000];
/** Maximum extra wait beyond the final retry delay when a top-down re-arm wave is still in flight. */
const REARM_EXTENSION_WAIT_MS = 1500;
/** How long focus must stay on a control nobody asked for before the request is made again over it. */
const STRAY_LANDING_MS = 80;
/** How long an accepted request takes to show, at the least. */
const LANDING_MS = 60;
let cancelPendingFocusConfirm: (() => void) | undefined;
/** The control a request is still under way for. */
let pendingFocusTag: number | undefined;
/** The control last asked for by name, and how many keys had been pressed by then. */
let askedFor: {tag: number; presses: number} | undefined;

function cancelFocusConfirm(): void {
  const cancel = cancelPendingFocusConfirm;
  cancelPendingFocusConfirm = undefined;
  pendingFocusTag = undefined;
  cancel?.();
}

/**
 * Whether `tag` is a mounted control that Volta has not laid out yet. Volta does not know such a
 * view: `FocusManager.focus` logs `called with invalid tag` and focus stays nowhere, so the first
 * press of the remote is spent on finding a control. Tags no `Pressable` has reported (a text
 * input, a guide) are not judged.
 */
function awaitsLayout(tag: number | null): tag is number {
  return tag !== null && liveFocusableTags.has(tag) && !committedFocusableTags.has(tag);
}

/**
 * Asks Volta to focus `node`. Never for a view that has been unmounted, and (unless `force`, the
 * last resort of a request that has waited long enough) not for one it has not laid out yet: the
 * callers that wait for the layout ask again then. Answers the tag, or null when there is no view.
 */
function invokeHostFocus(node: unknown, fallbackRequest?: () => void, manager: KeplerFocusManagerLike | undefined = keplerFocusManager(), force = true): number | null {
  if (!node) return null;
  const tag = resolveKeplerTag(node);
  if (tag !== null && isDetachedFocusableTag(tag)) return null;
  if (!force && awaitsLayout(tag)) return tag;
  if (tag !== null && typeof manager?.getFocused === 'function' && typeof manager?.blur === 'function') {
    try {
      const current = manager.getFocused();
      // Only blur still-mounted stale tags; calling blur on an already-detached tag is a no-op
      // that logs `FocusManager::blur called with invalid tag` while `focus(liveTag)` replaces it.
      if (current !== undefined && current !== tag && isStaleFocusableTag(current) && !isDetachedFocusableTag(current)) {
        manager.blur(current);
      }
    } catch { /* ignore stale blur failure */ }
  }
  if (tag !== null && typeof manager?.focus === 'function') {
    try { manager.focus(tag); invalidateFocusedTagCache(); } catch { /* fall through to command fallback */ }
  }
  const wrapped = node as WrappedFocusNode | null | undefined;
  const hasRaw = !!wrapped && RAW_REQUEST_TV_FOCUS in wrapped;
  const request = fallbackRequest ?? (hasRaw ? wrapped[RAW_REQUEST_TV_FOCUS] ?? undefined : wrapped?.requestTVFocus);
  if (typeof request === 'function') {
    try { request.call(node); } catch { /* host may have unmounted */ }
  }
  return tag;
}

/**
 * Moves native focus to `node` on Kepler. Fabric's `Commands.requestTVFocus` alone is dropped
 * after native `<Modal>` teardown or across rail/content handoffs; calling `FocusManager.focus(tag)`
 * directly targets Volta's native focus manager while preserving `requestTVFocus` as a fallback.
 * Never re-enters a wrapped `Pressable` `requestTVFocus` when `fallbackRequest` is omitted.
 */
export function focusHost(node: unknown, fallbackRequest?: () => void, manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): void {
  cancelFocusConfirm();
  invokeHostFocus(node, fallbackRequest, manager);
}

/**
 * Whether a control other than `tag` was asked for by name and still has that claim: the request is
 * under way, or it landed there, and the viewer has pressed nothing since.
 *
 * A preference that turns on now is a consequence of that request and not a new wish. The player's
 * Play/Pause prefers focus whenever no control is owed it, so it starts to at the very moment focus
 * lands on the button a panel was opened from.
 */
export function isFocusSpokenFor(tag: number | null, manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): boolean {
  if (!askedFor || askedFor.tag === tag || askedFor.presses !== remotePresses() || staleFocusableTags.has(askedFor.tag)) return false;
  if (pendingFocusTag === askedFor.tag) return true;
  try { return manager?.getFocused?.() === askedFor.tag; } catch { return false; }
}

/**
 * Moves native focus to `node` and confirms via `FocusManager.getFocused()` with bounded retries,
 * plus one at each moment that makes a refused request possible: the layout commit of `node`, its
 * own re-arm, and the end of a re-arm wave. Volta says nothing when it drops a request, and it drops
 * one for a view it has not laid out, for a view whose guide is still being uncovered, and for a
 * view in a `<Modal>` whose window does not exist yet.
 *
 * The request ends when it lands, when a newer one is made, when the control or the wish for it is
 * gone, when a field is typed into, or when the viewer moves focus elsewhere. Focus being elsewhere
 * does not say the viewer moved it. Where it already was when the request was made is just where the
 * request starts from (behind a new `<Modal>`, Volta goes on reporting the control that opened it),
 * and Volta fills a gap with a control of its own choice.
 *
 * `named` is false for a request made only because focus was nowhere: any control that takes focus
 * meanwhile answers it.
 */
export function focusHostWithRetry(
  node: unknown,
  fallbackRequest?: () => void,
  manager: KeplerFocusManagerLike | undefined = keplerFocusManager(),
  delays: readonly number[] = FOCUS_CONFIRM_DELAYS,
  isAlive: () => boolean = () => true,
  named = true,
): () => void {
  cancelFocusConfirm();
  const confirms = typeof manager?.getFocused === 'function' && delays.length > 0;
  let startedFrom: number | undefined;
  if (confirms) try { startedFrom = manager.getFocused?.(); } catch { /* no focus to start from */ }
  const moves = remoteMoves();
  const tag = invokeHostFocus(node, fallbackRequest, manager, !confirms);
  if (tag !== null && named) askedFor = {tag, presses: remotePresses()};
  if (tag === null || !confirms) return () => {};
  try { if (manager.getFocused?.() === tag) return () => {}; } catch { return () => {}; }
  let stopped = false, askedAt = Date.now();
  let stray: number | undefined;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let unsubCommit: (() => void) | undefined;
  let unsubRearm: (() => void) | undefined;
  let unsubDrain: (() => void) | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubCommit?.();
    unsubCommit = undefined;
    unsubRearm?.();
    unsubRearm = undefined;
    unsubDrain?.();
    unsubDrain = undefined;
    for (const timer of timers) clearTimeout(timer);
    if (cancelPendingFocusConfirm === stop) {
      cancelPendingFocusConfirm = undefined;
      pendingFocusTag = undefined;
    }
  };
  const later = (run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    (timer as {unref?: () => void}).unref?.();
    timers.push(timer);
  };
  const attempt = (force = false) => {
    if (stopped) return;
    if (!isAlive() || isDetachedFocusableTag(tag) || isTyping()) { stop(); return; }
    let focusedTag: number | undefined;
    try { focusedTag = manager.getFocused?.(); } catch { stop(); return; }
    if (focusedTag === tag) { stop(); return; }
    const elsewhere = focusedTag !== undefined && !isStaleFocusableTag(focusedTag)
      && holderLive() && resolveKeplerTag(holder?.node()) === focusedTag;
    if (elsewhere && !named) { stop(); return; }
    if (elsewhere && focusedTag !== startedFrom) {
      if (remoteMoves() !== moves) { stop(); return; }
      // The focus event can be here before the key that caused it: wait for the key to show up.
      if (stray !== focusedTag) { stray = focusedTag; later(() => attempt(), STRAY_LANDING_MS); return; }
    }
    // Volta keeps one focused view per window. While a `<Modal>` was up, the main window kept the
    // control that opened it, so when the modal goes, asking for that control changes nothing: no
    // focus event, and still no focused tag. Letting go of it first makes the request a change.
    // Not before the last request has had its time, or a landing on its way is undone and redone.
    if (focusedTag === undefined && Date.now() - askedAt >= LANDING_MS && !awaitsLayout(tag)) {
      try { manager.blur?.(tag); } catch { /* it was not focused after all */ }
    }
    askedAt = Date.now();
    invokeHostFocus(node, fallbackRequest, manager, force);
    try { if (manager.getFocused?.() === tag) stop(); } catch { /* ignore */ }
  };
  cancelPendingFocusConfirm = stop;
  pendingFocusTag = tag;
  if (!committedFocusableTags.has(tag)) unsubCommit = awaitFocusableTagCommit(tag, () => attempt());
  // A control can be re-armed more than once while its page settles, and waves come one after
  // another: the pause between two of them is not the end.
  const onRearmed = () => {
    unsubRearm = awaitFocusableTagRearm(tag, onRearmed);
    attempt();
  };
  unsubRearm = awaitFocusableTagRearm(tag, onRearmed);
  const watchWaves = () => {
    if (stopped || unsubDrain || !hasActiveRearmWave()) return;
    unsubDrain = awaitRearmWaveDrain(() => { unsubDrain = undefined; attempt(); });
  };
  watchWaves();
  const expire = () => {
    if (stopped) return;
    stop();
    rescueLostFocus(manager);
  };
  delays.forEach((delay, index) => {
    const isLast = index === delays.length - 1;
    later(() => {
      // A view whose layout was never reported is asked for all the same, once, before giving up.
      attempt(isLast);
      watchWaves();
      if (!isLast || stopped) return;
      // Keep commit/re-arm listeners alive while a top-down re-arm wave is still flushing so
      // deep guide hierarchies on slow frames never time out before the leaf commits focusable=true.
      if (hasActiveRearmWave()) later(() => { attempt(); expire(); }, REARM_EXTENSION_WAIT_MS);
      else expire();
    }, delay);
  });
  return stop;
}

/**
 * A control that can take focus, as a guide knows it: `open` as of its last render (not inside an
 * unreachable guide), `live` once the guides around it know it is in reach, `prefers` while it
 * asks to be where focus starts, `label` its accessible name.
 */
export type Member = {node(): unknown; open: boolean; live: boolean; prefers: boolean; label?: string};

type Scope = {
  parent: Scope | null;
  add(member: Member): void;
  remove(member: Member): void;
  detached(member: Member): void;
  focused(member: Member): void;
  /** A front screen's guide inside this one has appeared (1) or gone (-1). */
  fronts(change: number): void;
};

const ScopeContext = createContext<Scope | null>(null);

/**
 * Hierarchical post-commit focusability re-arm context for Volta.
 *
 * Volta evaluates whether a native view can take focus only when that view's own `focusable` prop
 * is applied, against its ancestor `TVFocusGuideView` states at that exact moment, and never
 * re-evaluates descendants when an ancestor guide later becomes `focusable={true}`. When a guide
 * unblocks (or mounts into a settled tree), it commits `focusable={true}` first and then increments
 * its `wave` so direct child guides re-arm (`false -> true`) before propagating to leaf Pressables.
 */
export type RearmScope = Readonly<{
  wave: number;
  isSettled(): boolean;
  addTag(tag: number): void;
  removeTag(tag: number): void;
}>;

const RearmScopeContext = createContext<RearmScope | null>(null);

export function useRearmScope(): RearmScope | null {
  return useContext(RearmScopeContext);
}

/** The control that has focus, as far as its own focus and blur events tell. */
let holder: Member | null = null;
const watchers = new Set<() => void>();
const modalWatchers = new Set<() => void>();
const liveMembers = new Set<Member>();
const recentMembers: Member[] = [];
const frontClaimers = new Set<() => boolean>();
/** Told of each control that comes into reach. */
const arrivals = new Set<() => void>();
let openModals = 0;
let landedAt = -Infinity;
/** How many keys had been pressed when focus was last brought back without one. */
let rescuedAt = -1;

function hold(member: Member | null): void {
  if (holder === member) return;
  holder = member;
  if (member) landedAt = Date.now();
  for (const watcher of [...watchers]) watcher();
}

export const focusHolder = (): Member | null => holder;

const holderLive = (): boolean => !!holder && holder.open && holder.live && !!holder.node();

function isNativeFocusStale(manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): boolean {
  if (typeof manager?.getFocused !== 'function') return false;
  try {
    const focused = manager.getFocused();
    return focused !== undefined && isStaleFocusableTag(focused);
  } catch {
    return false;
  }
}

/** Select this soon after Back was pressed before the viewer could see what Back did. */
const BACK_SETTLE_MIN_MS = 300;
/** Focus that has just arrived was not what the viewer was looking at when they pressed Select. */
const BACK_LANDED_MS = 200;
/** Whatever is still going on by then, the remote works again. */
const BACK_SETTLE_MAX_MS = 1000;

/**
 * Whether the screen is still changing after Back. The control under focus is then not yet the one
 * the viewer sees there: as the side rail or a panel closes, focus goes to what was behind it, and
 * a quick Select would act on that.
 */
export function isBackSettling(now = Date.now()): boolean {
  const since = now - lastBackAt();
  if (since < 0 || since >= BACK_SETTLE_MAX_MS) return false;
  return since < BACK_SETTLE_MIN_MS || cancelPendingFocusConfirm !== undefined || now - landedAt < BACK_LANDED_MS;
}

/** Picks the best currently reachable mounted member when native focus is nowhere. */
function bestLiveMember(): Member | undefined {
  for (const member of liveMembers) {
    if (member.prefers && member.open && member.live && member.node()) return member;
  }
  for (const member of recentMembers) {
    if (liveMembers.has(member) && member.open && member.live && member.node()) return member;
  }
  for (const member of liveMembers) {
    if (member.open && member.live && member.node()) return member;
  }
  return undefined;
}

/**
 * Recovers lost or dangling native focus on Kepler when Volta cleared focus (`getFocused()` is
 * `undefined`) OR still points at a detached/unfocusable `RenderObject` tag (`ERROR Volta:
 * [AbiUtils] IView not found for the RenderObject`).
 * Returns `false` immediately when live native focus is still present or the keyboard owns input.
 */
export function recoverLostFocus(manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): boolean {
  if (keyboardHasBack()) return false;
  if (typeof manager?.getFocused !== 'function') return false;
  let focused: number | undefined;
  try {
    focused = manager.getFocused();
  } catch {
    return false;
  }
  const stale = focused !== undefined && isStaleFocusableTag(focused);
  if (focused !== undefined && !stale) return false;
  // Never call `FocusManager.blur(tag)` on an already-detached tag: Volta rejects it with
  // `invalid tag` while still holding the dangling RenderObject; focus(liveTag) replaces it cleanly.
  if (focused !== undefined && !isDetachedFocusableTag(focused) && typeof manager.blur === 'function') {
    try { manager.blur(focused); } catch { /* dangling view may already be gone */ }
  }
  hold(null);
  // A control asked for by name is already on its way: what the guides would choose is not better.
  if (cancelPendingFocusConfirm) return true;
  let claimed = false;
  for (const reclaim of [...frontClaimers]) {
    if (reclaim()) claimed = true;
  }
  if (!claimed) {
    const fallback = bestLiveMember();
    if (!fallback) return false;
    focusHostWithRetry(fallback.node(), undefined, manager, FOCUS_CONFIRM_DELAYS, () => fallback.open && fallback.live && !!fallback.node(), false);
    return true;
  }
  return true;
}

/**
 * Brings focus back to the front screen when a request has run out and focus is nowhere, without
 * waiting for the viewer to press a key and lose it. Once for each press, so a screen that cannot
 * take focus at all is not asked forever; and never the last resort of `recoverLostFocus`, any
 * control there is, which on a page that is still loading would be the side rail.
 */
function rescueLostFocus(manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): void {
  // A guide of the main window is not in front while a modal is up.
  if (openModals > 0 || rescuedAt === remotePresses() || cancelPendingFocusConfirm || keyboardHasBack()) return;
  let focused: number | undefined;
  try { focused = manager?.getFocused?.(); } catch { return; }
  if (focused !== undefined && !isStaleFocusableTag(focused)) return;
  rescuedAt = remotePresses();
  hold(null);
  for (const reclaim of [...frontClaimers]) reclaim();
}

/**
 * Schedules a settled focus-loss safety net after directional/select key-downs without ever running
 * `recoverLostFocus()` synchronously mid-move. Volta briefly reports no focused tag (`-1`/undefined)
 * while native focus traversal is in flight; reading synchronously on key-down misinterprets a live
 * move as lost focus and pulls focus back to the previous element.
 *
 * Recovery triggers only when native focus remains missing or stale across two consecutive delayed
 * reads (250 ms and 400 ms after the key), and cancels immediately if another key arrives or focus
 * lands in the meantime.
 */
export const SETTLED_RECOVERY_FIRST_DELAY_MS = 250;
export const SETTLED_RECOVERY_SECOND_DELAY_MS = 400;

type SettledTimerHandle = ReturnType<typeof setTimeout>;

export function createSettledFocusRecovery(options?: Readonly<{
  firstDelayMs?: number;
  secondDelayMs?: number;
  getManager?: () => KeplerFocusManagerLike | undefined;
  recover?: (manager?: KeplerFocusManagerLike) => boolean;
  setTimer?: (fn: () => void, ms: number) => SettledTimerHandle;
  clearTimer?: (handle: SettledTimerHandle) => void;
}>): {onKey(isRecoveryKey: boolean): void; cancel(): void} {
  const firstDelay = options?.firstDelayMs ?? SETTLED_RECOVERY_FIRST_DELAY_MS;
  const secondDelay = options?.secondDelayMs ?? SETTLED_RECOVERY_SECOND_DELAY_MS;
  const secondGap = Math.max(0, secondDelay - firstDelay);
  const getManager = options?.getManager ?? keplerFocusManager;
  const recover = options?.recover ?? recoverLostFocus;
  const setTimer: (fn: () => void, ms: number) => SettledTimerHandle =
    options?.setTimer ?? ((fn, ms) => setTimeout(fn, ms) as SettledTimerHandle);
  const clearTimer: (handle: SettledTimerHandle) => void =
    options?.clearTimer ?? (handle => clearTimeout(handle));
  let timer: SettledTimerHandle | undefined;
  let generation = 0;

  const isFocusMissingOrStale = (manager: KeplerFocusManagerLike | undefined): boolean => {
    if (keyboardHasBack()) return false;
    if (typeof manager?.getFocused !== 'function') return false;
    try {
      const focused = manager.getFocused();
      return focused === undefined || isStaleFocusableTag(focused);
    } catch {
      return false;
    }
  };

  const cancel = () => {
    generation++;
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const onFocusLanded = () => {
    if (holder !== null) cancel();
  };

  const arm = () => {
    cancel();
    const token = generation;
    watchers.add(onFocusLanded);
    timer = setTimer(() => {
      timer = undefined;
      if (token !== generation) {
        watchers.delete(onFocusLanded);
        return;
      }
      const manager = getManager();
      if (!isFocusMissingOrStale(manager)) {
        watchers.delete(onFocusLanded);
        return;
      }
      timer = setTimer(() => {
        timer = undefined;
        watchers.delete(onFocusLanded);
        if (token !== generation) return;
        const latestManager = getManager();
        if (isFocusMissingOrStale(latestManager)) recover(latestManager);
      }, secondGap);
      (timer as {unref?: () => void}).unref?.();
    }, firstDelay);
    (timer as {unref?: () => void}).unref?.();
  };

  return {
    onKey(isRecoveryKey: boolean) {
      cancel();
      watchers.delete(onFocusLanded);
      if (isRecoveryKey) arm();
    },
    cancel() {
      cancel();
      watchers.delete(onFocusLanded);
    },
  };
}

/** Registers a live member for focus-loss recovery tests/lifecycle. */
export function registerLiveMember(member: Member): () => void {
  liveMembers.add(member);
  return () => {
    liveMembers.delete(member);
    const idx = recentMembers.indexOf(member);
    if (idx >= 0) recentMembers.splice(idx, 1);
  };
}

/** Resets global focus recovery tracking (for deterministic unit tests). */
export function resetFocusRecoveryState(): void {
  cancelFocusConfirm();
  resetFocusableTagTracking();
  holder = null;
  liveMembers.clear();
  recentMembers.length = 0;
  frontClaimers.clear();
  settling?.();
  askedFor = undefined;
  openModals = 0;
  landedAt = -Infinity;
  rescuedAt = -1;
}

/**
 * Blurs any currently focused native view before a `<Modal>` tears down its `RCTModalHostView`.
 * Without blurring first, Volta retains a dangling `RenderObject` pointer (`IView not found for
 * the RenderObject`) and ignores subsequent D-pad input on the underlying screen.
 */
export function blurKeplerFocus(manager: KeplerFocusManagerLike | undefined = keplerFocusManager()): void {
  if (typeof manager?.getFocused === 'function' && typeof manager?.blur === 'function') {
    try {
      const tag = manager.getFocused();
      // The control behind the modal may have its focus back already: that is not the modal's to drop.
      if (tag !== undefined && askedFor?.tag === tag && askedFor.presses === remotePresses()) return;
      if (typeof tag === 'number' && Number.isInteger(tag) && tag > 0) manager.blur(tag);
    } catch { /* focus manager unavailable or already blurred */ }
  }
  hold(null);
}

/** A `<Modal>` is shown: a window of its own, over every guide of the main one. */
export function notifyModalOpened(): void {
  openModals++;
}

/** Notifies front `Remembering` guides that a `<Modal>` closed so they can re-claim lost focus. */
export function notifyModalClosed(): void {
  openModals = Math.max(0, openModals - 1);
  for (const watcher of [...modalWatchers]) watcher();
}

/** What a control tells the guides around it: that it is in reach, out of reach, detached, focused or not. */
export function useGuides(): {join(member: Member): () => void; detached(member: Member): void; focused(member: Member): void; blurred(member: Member): void} {
  const scope = useContext(ScopeContext);
  return useMemo(() => ({
    join(member) {
      member.live = true;
      liveMembers.add(member);
      for (const arrival of [...arrivals]) arrival();
      for (let around = scope; around; around = around.parent) around.add(member);
      return () => {
        member.live = false;
        liveMembers.delete(member);
        for (let around = scope; around; around = around.parent) around.remove(member);
        // Out of reach, it has lost focus for good.
        if (holder === member) hold(null);
      };
    },
    detached(member) {
      member.live = false;
      liveMembers.delete(member);
      const idx = recentMembers.indexOf(member);
      if (idx >= 0) recentMembers.splice(idx, 1);
      for (let around = scope; around; around = around.parent) around.detached(member);
      if (holder === member) hold(null);
    },
    focused(member) {
      // A screen being covered loses its controls one after another, and focus runs along them
      // on its way out: that is not the viewer choosing them.
      if (!member.open) return;
      if (recentMembers[0] !== member) {
        const idx = recentMembers.indexOf(member);
        if (idx > 0) recentMembers.splice(idx, 1);
        recentMembers.unshift(member);
        if (recentMembers.length > HISTORY) recentMembers.length = HISTORY;
      }
      hold(member);
      for (let around = scope; around; around = around.parent) around.focused(member);
    },
    blurred(member) {
      if (holder === member) hold(null);
    },
  }), [scope]);
}

/**
 * Asks for focus on `target()` until `done()`, once by default: a request made while a screen is
 * still arriving, or while the keyboard's window is still closing, is not honored, and nothing
 * says so. A caller may pass further `tries` for its own case. `finished` is called once, when
 * done or out of tries. Returns how to stop.
 */
export function seekFocus(target: () => Member | null | undefined, done: () => boolean, tries: readonly number[] = [0], finished?: () => void): () => void {
  let over = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let unsubDrain: (() => void) | undefined;
  let unsubLayout: (() => void) | undefined;
  const stop = () => {
    if (over) return false;
    over = true;
    unsubLayout?.();
    unsubLayout = undefined;
    unsubDrain?.();
    unsubDrain = undefined;
    for (const timer of timers) clearTimeout(timer);
    watchers.delete(check);
    return true;
  };
  const finish = () => { if (stop()) finished?.(); };
  const check = () => { if (done()) finish(); };
  const tryLand = () => {
    if (over) return;
    if (done()) { finish(); return; }
    // Never cancel an active `focusHostWithRetry` (such as a Back-to-Home layer restore waiting
    // on a Pressable's re-arm commit): invoke native focus directly only when no retry is pending
    // and no guide re-arm wave is currently in flight.
    if (cancelPendingFocusConfirm) return;
    if (hasActiveRearmWave()) {
      if (!unsubDrain) {
        unsubDrain = awaitRearmWaveDrain(() => {
          unsubDrain = undefined;
          tryLand();
        });
      }
      return;
    }
    const node = target()?.node(), tag = resolveKeplerTag(node);
    unsubLayout?.();
    unsubLayout = awaitsLayout(tag) ? awaitFocusableTagCommit(tag, () => { unsubLayout = undefined; tryLand(); }) : undefined;
    invokeHostFocus(node, undefined, undefined, false);
  };
  watchers.add(check);
  tries.forEach((delay, index) => {
    const timer = setTimeout(() => {
      tryLand();
      if (index === tries.length - 1) {
        const endTimer = setTimeout(() => {
          if (!over && !done() && !cancelPendingFocusConfirm) invokeHostFocus(target()?.node());
          finish();
        }, 300);
        (endTimer as {unref?: () => void}).unref?.();
        timers.push(endTimer);
      }
    }, delay);
    (timer as {unref?: () => void}).unref?.();
    timers.push(timer);
  });
  return () => { stop(); };
}

type GuideProps = React.ComponentProps<typeof Vega.TVFocusGuideView>;
type GuideNode = React.ComponentRef<typeof Vega.TVFocusGuideView>;

const HISTORY = 24;
/** Bounded retries while a freshly shown screen or closing Modal settles native layout. Stops immediately once focus lands. */
const FRONT_FOCUS_TRIES: readonly number[] = [0, 60, 180, 350, 600];

let settling: (() => void) | undefined;

/**
 * Brings focus to the screen once a field has been typed into, where no front screen's guide is
 * there to do it. The sign-in pages have none before anyone is signed in: they stand outside the
 * shell, and their guides are given their destinations. Submitting an address from the keyboard
 * disables every control and then draws another page, and nothing on that page asks for focus, so
 * the first press of the remote would be spent on finding a control.
 *
 * The next page can be a server's answer away, so this waits for controls to come into reach. It
 * ends as soon as a control has focus, or a screen with a guide of its own appears.
 */
export function settleFocusAfterTyping(): void {
  settling?.();
  let seeking: (() => void) | undefined, queued = false, over = false;
  const stop = () => {
    over = true;
    seeking?.();
    arrivals.delete(arrived);
    watchers.delete(look);
    if (settling === stop) settling = undefined;
  };
  const settled = () => keyboardHasBack() || (holderLive() && !isNativeFocusStale());
  function look(): void {
    if (over) return;
    // A guide of the main window is not in front while a modal is up.
    if (settled() || frontClaimers.size > 0 || openModals > 0) { stop(); return; }
    if (seeking || !bestLiveMember()) return;
    seeking = seekFocus(bestLiveMember, settled, FRONT_FOCUS_TRIES, () => { seeking = undefined; });
  }
  // The controls of a page arrive one by one in the same commit: the choice is made among them all.
  function arrived(): void {
    if (queued) return;
    queued = true;
    void Promise.resolve().then(() => { queued = false; look(); });
  }
  settling = stop;
  arrivals.add(arrived);
  watchers.add(look);
  look();
}

/** Pure check for whether two imperative destination arrays are identical. */
export function sameDestinations(a: readonly unknown[] | null, b: readonly unknown[]): boolean {
  return a !== null && a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Resolves the `destinations` prop passed to Kepler's `TVFocusGuideView` so imperative
 * `setDestinations(...)` updates survive subsequent re-renders instead of being wiped to `[]`.
 */
export function resolveGuideDestinations<T>(
  managing: boolean,
  managedDestinations: T | undefined,
  propDestinations: T | undefined,
  imperativeDestinations: T | null,
): T | undefined {
  if (managing) return managedDestinations;
  if (propDestinations !== undefined) return propDestinations;
  return imperativeDestinations ?? undefined;
}

/**
 * Computes the next managed destination member for a `Remembering` guide.
 * Never retains an unmounted/detached host (`!member.node()`) so Kepler's `findNodeHandle`
 * cannot keep feeding a stale `_nativeTag` into `UIManager::tryGetViewFromTag`.
 */
export function nextManagedDestination(
  chosen: Member | undefined,
  currentMember: Member | null,
  reachable: boolean,
): {member: Member | null; node: unknown} {
  const chosenNode = chosen?.node() ?? null;
  if (chosen && chosenNode) return {member: chosen, node: chosenNode};
  const preservedNode = !reachable ? currentMember?.node() ?? null : null;
  if (currentMember && preservedNode) return {member: currentMember, node: preservedNode};
  return {member: null, node: null};
}

/**
 * A guide that, when `managing`, chooses where focus goes when it enters. (One component either
 * way: a guide that starts or stops being given its destinations must not draw its contents anew.)
 */
const Remembering = forwardRef<GuideNode, GuideProps & {reachable: boolean; managing: boolean; imperativeDestinations: readonly Destination[] | null}>(
  function Remembering({reachable, managing, imperativeDestinations, ...props}, ref) {
  const parent = useContext(ScopeContext);
  const parentRearm = useContext(RearmScopeContext);
  const parentWave = parentRearm?.wave ?? 0;
  const members = useRef(new Set<Member>());
  const guideNode = useRef<GuideNode | null>(null);
  const descendantTags = useRef(new Set<number>());
  // The controls that had focus here, latest first.
  const history = useRef<Member[]>([]);
  const destinationMember = useRef<Member | null>(null);
  const [destination, setDestination] = useState<unknown>(null);
  const [rearming, setRearming] = useState(false);
  const [childWave, setChildWave] = useState(0);
  const settledRef = useRef(false);
  const wasReachable = useRef(false);
  const wasBlocked = useRef(!reachable);
  const lastParentWave = useRef(parentWave);
  const propagateAfterRearm = useRef(false);
  const rearmToken = useRef({});
  const setGuideRef = useCallback((node: GuideNode | null) => {
    guideNode.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as {current: GuideNode | null}).current = node;
  }, [ref]);
  const addDescendantTag = useCallback((tag: number) => {
    descendantTags.current.add(tag);
    parentRearm?.addTag(tag);
  }, [parentRearm]);
  const removeDescendantTag = useCallback((tag: number) => {
    descendantTags.current.delete(tag);
    parentRearm?.removeTag(tag);
  }, [parentRearm]);
  const isSettled = useCallback(() => settledRef.current, []);
  const effectiveReachable = reachable && !isHiddenStyle(props.style);
  const containsFocusedDescendant = useCallback((): boolean => {
    const focused = getCachedFocusedTag();
    if (focused === undefined) return false;
    const ownTag = resolveKeplerTag(guideNode.current);
    if (ownTag !== null && ownTag === focused) return true;
    return descendantTags.current.has(focused);
  }, []);
  const rearmScope = useMemo<RearmScope>(() => ({
    wave: childWave,
    isSettled,
    addTag: addDescendantTag,
    removeTag: removeDescendantTag,
  }), [childWave, isSettled, addDescendantTag, removeDescendantTag]);
  // Hierarchical top-down post-commit focusability re-arming for Volta:
  // 1. Scoped strictly to active visible subtrees (`effectiveReachable` excludes covered and
  //    `display: 'none'` layers so hidden kept-mounted pages never churn on unblock waves).
  // 2. When a root guide transitions `reachable: false -> true` after having been blocked, wait
  //    one commit, pulse its own `focusable=false -> true`, then advance `childWave`.
  // 3. When a child guide receives a new `parentWave` while reachable, pulse `focusable=false -> true`
  //    (skipping the `false` pulse if this guide already holds native focus on itself or a descendant),
  //    and only advance `childWave` AFTER its `focusable=true` commit flushes.
  useEffect(() => {
    const token = rearmToken.current;
    if (!effectiveReachable) {
      settledRef.current = false;
      wasReachable.current = false;
      wasBlocked.current = true;
      propagateAfterRearm.current = false;
      lastParentWave.current = parentWave;
      endRearmWave(token);
      if (rearming) setRearming(false);
      return undefined;
    }
    if (rearming) {
      settledRef.current = false;
      beginRearmWave(token);
      return scheduleAfterCommit(() => setRearming(false));
    }
    if (parentWave !== lastParentWave.current) {
      lastParentWave.current = parentWave;
      wasReachable.current = true;
      wasBlocked.current = false;
      if (containsFocusedDescendant()) {
        settledRef.current = true;
        beginRearmWave(token);
        return scheduleAfterCommit(() => {
          setChildWave(w => w + 1);
          endRearmWave(token);
        });
      }
      settledRef.current = false;
      propagateAfterRearm.current = true;
      beginRearmWave(token);
      setRearming(true);
      return undefined;
    }
    if (propagateAfterRearm.current) {
      propagateAfterRearm.current = false;
      settledRef.current = true;
      wasReachable.current = true;
      wasBlocked.current = false;
      beginRearmWave(token);
      return scheduleAfterCommit(() => {
        setChildWave(w => w + 1);
        endRearmWave(token);
      });
    }
    if (!wasReachable.current) {
      wasReachable.current = true;
      if (parentRearm && !parentRearm.isSettled()) return undefined;
      if (!parentRearm && wasBlocked.current) {
        wasBlocked.current = false;
        if (!containsFocusedDescendant()) {
          settledRef.current = false;
          propagateAfterRearm.current = true;
          beginRearmWave(token);
          let fired = false;
          const cancel = scheduleAfterCommit(() => {
            fired = true;
            // Focus may have landed in here since: blocking this guide now would throw it out.
            if (!containsFocusedDescendant()) { setRearming(true); return; }
            propagateAfterRearm.current = false;
            settledRef.current = true;
            setChildWave(w => w + 1);
            endRearmWave(token);
          });
          return () => {
            cancel();
            if (!fired) endRearmWave(token);
          };
        }
      }
      wasBlocked.current = false;
      // The wave goes out even with no control in here yet: a guide inside this one has none
      // either while it waits for this very wave, and would never let its controls be reached.
      settledRef.current = true;
      beginRearmWave(token);
      return scheduleAfterCommit(() => {
        setChildWave(w => w + 1);
        endRearmWave(token);
      });
    }
    settledRef.current = true;
    endRearmWave(token);
    return undefined;
  }, [effectiveReachable, rearming, parentWave, parentRearm, containsFocusedDescendant]);
  useEffect(() => {
    const token = rearmToken.current;
    return () => endRearmWave(token);
  }, []);
  // The control focused most recently that is still in reach and mounted. Failing that, the first
  // mounted control that asks to be where focus starts, or the first mounted one there is.
  const chosen = useCallback((): Member | undefined => {
    const all = members.current;
    // The control that had focus here, while it is still here: a real remembered landing, not a
    // name looked up again. A control drawn anew is a different control.
    for (const was of history.current) if (all.has(was) && was.node()) return was;
    let first: Member | undefined;
    for (const member of all) {
      if (!member.node()) continue;
      if (member.prefers) return member;
      first ??= member;
    }
    return first;
  }, []);
  // A screen's guide: brings focus to its choice when it is the front screen and focus is
  // nowhere, or has just landed on another of its controls (the system's pick as the screen
  // came back). Focus held outside the screen (the rail, a sheet over it) is left alone. Screens
  // nest (a destination holds a stack of pages): the innermost front one is the one that acts.
  const front = managing && props.focusable === true && reachable;
  const state = useRef({front, reachable, mounted: true});
  state.current.front = front;
  state.current.reachable = reachable;
  const inner = useRef(0);
  const announcedFront = useRef(false);
  const syncParentFront = useCallback((active: boolean) => {
    if (announcedFront.current === active) return;
    announcedFront.current = active;
    for (let around = parent; around; around = around.parent) around.fronts(active ? 1 : -1);
  }, [parent]);
  const seeking = useRef<(() => void) | undefined>(undefined);
  const pending = useRef(false);
  const choosePending = useRef(false);
  const decide = useCallback(() => {
    pending.current = false;
    // Never while a field is being typed into: the keyboard has focus then.
    if (!state.current.mounted || !state.current.front || inner.current > 0 || seeking.current) return;
    if (keyboardHasBack()) { afterTyping(decide); return; }
    // Anything already holding focus stays where it is. A landing inside this region is the
    // viewer's or the native guide's, and there is no window in which it is "put right": that
    // window was a second manager, and it could take a valid in-region landing away.
    if (holderLive() && !isNativeFocusStale()) return;
    const intended = chosen();
    // No reachable control mounted yet: wait for the first member to join and claim focus.
    if (!intended) return;
    const settled = () => keyboardHasBack() || (holderLive() && !isNativeFocusStale());
    // Ask with bounded retries while focus is nowhere (e.g., while a Modal closes or layout settles);
    // seekFocus stops immediately via `watchers` as soon as any control takes focus.
    seeking.current = seekFocus(chosen, settled, FRONT_FOCUS_TRIES, () => {
      seeking.current = undefined;
      if (keyboardHasBack()) afterTyping(decide); // a field was opened meanwhile
      else if (state.current.mounted) rescueLostFocus();
    });
  }, [chosen]);
  // Decided once everything that changed together has said so: a screen's controls arrive, and
  // another screen's leave, in one go.
  const claim = useCallback(() => {
    if (pending.current) return;
    pending.current = true;
    void Promise.resolve().then(decide);
  }, [decide]);
  const reclaimNow = useCallback((): boolean => {
    if (!state.current.mounted || !state.current.front || inner.current > 0 || keyboardHasBack()) return false;
    const intended = chosen();
    if (!intended) return false;
    if (seeking.current) {
      seeking.current();
      seeking.current = undefined;
    }
    focusHostWithRetry(intended.node(), undefined, undefined, FOCUS_CONFIRM_DELAYS, () => intended.open && intended.live && !!intended.node(), false);
    claim();
    return true;
  }, [chosen, claim]);
  const claimIfLost = useCallback(() => {
    if (!holderLive()) claim();
  }, [claim]);
  // After a native `<Modal>` closes, cancel any expiring seek loop and run a fresh retry window
  // so focus lands after Volta finishes tearing down the modal's native surface.
  const reclaimAfterModal = useCallback(() => {
    if (seeking.current) {
      seeking.current();
      seeking.current = undefined;
    }
    claim();
  }, [claim]);
  // Coalesce member mount/unmount/focus bursts in a commit into one destination update so
  // mounting or covering N controls stays O(N) instead of O(N^2) and preserves the focused item.
  const applyChoice = useCallback(() => {
    choosePending.current = false;
    if (!state.current.mounted) return;
    const resolved = nextManagedDestination(chosen(), destinationMember.current, state.current.reachable);
    destinationMember.current = resolved.member;
    setDestination((current: unknown) => (current === resolved.node ? current : resolved.node));
  }, [chosen]);
  const scheduleChoose = useCallback(() => {
    if (choosePending.current) return;
    choosePending.current = true;
    void Promise.resolve().then(applyChoice);
  }, [applyChoice]);
  const scope = useMemo<Scope>(() => {
    return {
      parent,
      add(member) {
        const first = members.current.size === 0;
        members.current.add(member);
        if (first && state.current.front) syncParentFront(true);
        scheduleChoose();
        if (first || !holder) claim();
      },
      remove(member) {
        members.current.delete(member);
        if (members.current.size === 0) syncParentFront(false);
        if (!member.node()) {
          const idx = history.current.indexOf(member);
          if (idx >= 0) history.current.splice(idx, 1);
        }
        scheduleChoose();
      },
      detached(member) {
        members.current.delete(member);
        if (members.current.size === 0) syncParentFront(false);
        const idx = history.current.indexOf(member);
        if (idx >= 0) history.current.splice(idx, 1);
        if (destinationMember.current === member) {
          destinationMember.current = null;
          setDestination((current: unknown) => (current === null ? current : null));
        }
        scheduleChoose();
      },
      focused(member) {
        const list = history.current;
        if (list[0] !== member) {
          const existing = list.indexOf(member);
          if (existing > 0) list.splice(existing, 1);
          list.unshift(member);
          if (list.length > HISTORY) list.length = HISTORY;
        }
        scheduleChoose();
      },
      fronts(change) {
        inner.current = Math.max(0, inner.current + change);
        // When inner `FocusRegion`s finish switching from `managing` to imperative destinations
        // (or unmount), the outer screen guide becomes the active front again and must reclaim
        // focus if nothing currently holds it.
        if (inner.current === 0 && !holderLive()) claim();
      },
    };
  }, [parent, scheduleChoose, claim, syncParentFront]);
  useEffect(() => {
    if (!front) return;
    if (members.current.size > 0) syncParentFront(true);
    claim();
    // The screen that was in front may still hold focus until it has gone.
    watchers.add(claimIfLost);
    modalWatchers.add(reclaimAfterModal);
    frontClaimers.add(reclaimNow);
    return () => {
      watchers.delete(claimIfLost);
      modalWatchers.delete(reclaimAfterModal);
      frontClaimers.delete(reclaimNow);
      syncParentFront(false);
      seeking.current?.();
      seeking.current = undefined;
    };
  }, [front, syncParentFront, claim, claimIfLost, reclaimAfterModal, reclaimNow]);
  useEffect(() => () => {
    state.current.mounted = false;
    members.current.clear();
    history.current.length = 0;
    destinationMember.current = null;
  }, []);
  const liveDestination = destination && destinationMember.current?.node() === destination ? destination : null;
  const managedDestinations = useMemo(() => (liveDestination ? [liveDestination as never] : undefined), [liveDestination]);
  const effectiveDestinations = resolveGuideDestinations(
    managing,
    managedDestinations,
    props.destinations,
    imperativeDestinations as GuideProps['destinations'] | null,
  );
  // Asked again as the block is about to be drawn, for focus that landed after it was decided.
  const block = rearming && !containsFocusedDescendant();
  // A guide that sends focus on is told in full that it may: going from `false` back to unset leaves
  // it blocked in Volta, and every control in it. One that only traps focus is left unset, because
  // `true` would make the view itself something to stop on.
  const redirects = props.autoFocus === true || props.destinations !== undefined;
  return (
    <RearmScopeContext.Provider value={rearmScope}>
      <ScopeContext.Provider value={managing ? scope : parent}>
        <Vega.TVFocusGuideView
          ref={setGuideRef}
          {...props}
          focusable={block ? false : props.focusable ?? (redirects || undefined)}
          destinations={block ? undefined : effectiveDestinations}
        />
      </ScopeContext.Provider>
    </RearmScopeContext.Provider>
  );
});

const Guide = forwardRef<GuideNode, GuideProps>(function TVFocusGuideView(props, ref) {
  const unreachable = useContext(Unreachable) || props.focusable === false;
  // The caller may own the destinations instead: the shared focus region hands them over through
  // `ref.setDestinations`. Preserve that imperative array across re-renders because Kepler's
  // `TVFocusGuideView` maps `destinations={undefined}` to `destinations={[]}` on every render,
  // which would otherwise wipe out `setDestinations([handle])` immediately.
  const [imperative, setImperative] = useState<readonly Destination[] | null>(null);
  // The host whose method was wrapped, and the method it had before: leaving it - or leaving for
  // another host - puts that method back, so a caller never holds a wrapper of a wrapper and a
  // genuinely new host starts with the guide deciding for itself again.
  const wrapped = useRef<{node: GuideNode; own: GuideNode['setDestinations']} | undefined>(undefined);
  const unwrap = useCallback(() => {
    const previous = wrapped.current;
    if (!previous) return;
    previous.node.setDestinations = previous.own;
    wrapped.current = undefined;
  }, []);
  const attach = useCallback((node: GuideNode | null) => {
    if (wrapped.current && wrapped.current.node !== node) {
      unwrap();
      setImperative(null);
    }
    if (node && !wrapped.current) {
      const own = node.setDestinations;
      if (typeof own === 'function') {
        wrapped.current = {node, own};
        node.setDestinations = destinations => {
          const next = Array.isArray(destinations) ? [...destinations] : [];
          // Drive Kepler's `TVFocusGuideView` exclusively through its reconciled `destinations`
          // prop instead of firing synchronous `Commands.setDestinations` during mount before the
          // Fabric host view is committed (which triggers `[UIManager::tryGetViewFromTag]` noise).
          setImperative(current => (sameDestinations(current, next) ? current : next));
        };
      }
    }
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as {current: GuideNode | null}).current = node;
  }, [ref, unwrap]);
  useEffect(() => unwrap, [unwrap]);
  useEffect(() => {
    if (unreachable) setImperative(current => (current === null ? current : null));
  }, [unreachable]);
  // A guide given its destinations decides for itself; one the caller drives does not.
  const managing = props.autoFocus === true && props.destinations === undefined && imperative === null;
  return (
    <Unreachable.Provider value={unreachable}>
      <Remembering ref={attach} reachable={!unreachable} managing={managing} imperativeDestinations={imperative} {...props} />
    </Unreachable.Provider>
  );
});
// The SDK implementation maps every destination through findNodeHandle, which
// accepts existing numeric handles as well as host refs. Its declaration omits numbers.
type Destination = Parameters<Vega.FocusGuideMethods['setDestinations']>[0][number] | number;
type GuideHandle = Omit<GuideNode, 'setDestinations'> & {setDestinations(destinations: Destination[]): void};
export const TVFocusGuideView = Guide as unknown as React.ForwardRefExoticComponent<GuideProps & React.RefAttributes<GuideHandle>>;
