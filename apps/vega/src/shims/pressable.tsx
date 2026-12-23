import * as Vega from '@amazon-devices/react-native-kepler';
import React, {forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {
  beginRearmWave,
  blurHostIfFocused,
  clearKeplerNextFocus,
  clearRawRequestTVFocus,
  endRearmWave,
  focusHostWithRetry,
  getCachedFocusedTag,
  invalidateFocusedTagCache,
  isBackSettling,
  isFocusSpokenFor,
  markRawRequestTVFocus,
  noteFocusableTagCommitted,
  noteFocusableTagDetached,
  noteFocusableTagLive,
  noteFocusableTagRearmed,
  noteFocusableTagStale,
  resetFocusableTagTracking,
  resolveKeplerTag,
  scheduleAfterCommit,
  syncKeplerNextFocus,
  Unreachable,
  useGuides,
  useRearmScope,
  type Member,
  type NextFocusMap,
} from './focus';
import {wrapCanvasMeasure} from './canvas';
import {useSnap} from './snap';
import {isTyping, preferAfterTyping} from './typing';

type SdkProps = React.ComponentProps<typeof Vega.Pressable>;
// Shared Apple TV callers can supply tvParallaxProperties (Vega has no parallax API),
// and LiteFocusable forwards preferredFocus so start-focus intent reaches Vega without
// touching React Native's disallowed hasTVPreferredFocus prop.
type Props = SdkProps & {tvParallaxProperties?: unknown; preferredFocus?: boolean};
type FocusNode = {requestTVFocus?: () => void};

const MAX_DETACHED_TAGS = 512;
const detachedPressableTags = new Set<number>();
const committedPressableTags = new Set<number>();
const pendingToTagResync = new Map<number, Set<() => void>>();
const linkedToTag = new Map<number, Set<() => void>>();

/** Records a newly attached Kepler Pressable tag so recycled tags are immediately valid again. */
export function notePressableTagAttached(tag: number | null): void {
  if (tag !== null && Number.isInteger(tag) && tag > 0) detachedPressableTags.delete(tag);
}

/**
 * Records that Fabric has committed layout for `tag` in Volta and flushes any sibling
 * Pressables whose earlier `setNextFocus(..., tag, ...)` may have been dropped pre-commit.
 */
export function notePressableTagCommitted(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0 || detachedPressableTags.has(tag)) return;
  noteFocusableTagCommitted(tag);
  const firstCommit = !committedPressableTags.has(tag);
  committedPressableTags.add(tag);
  if (firstCommit) {
    const waiters = pendingToTagResync.get(tag);
    if (waiters) {
      pendingToTagResync.delete(tag);
      for (const retry of [...waiters]) retry();
    }
  }
}

/** Returns true when Fabric has committed layout for `tag` in Volta (`onLayout` fired). */
export function isPressableTagCommitted(tag: number | null | undefined): boolean {
  return typeof tag === 'number' && Number.isInteger(tag) && tag > 0 && committedPressableTags.has(tag) && !detachedPressableTags.has(tag);
}

/** Subscribes a source Pressable to re-apply its `setNextFocus` once `toTag` finishes native layout. */
export function awaitPressableTagCommit(toTag: number, onCommit: () => void): () => void {
  if (!Number.isInteger(toTag) || toTag <= 0 || committedPressableTags.has(toTag) || detachedPressableTags.has(toTag)) {
    return () => {};
  }
  let waiters = pendingToTagResync.get(toTag);
  if (!waiters) {
    waiters = new Set();
    pendingToTagResync.set(toTag, waiters);
  }
  waiters.add(onCommit);
  return () => {
    const current = pendingToTagResync.get(toTag);
    if (!current) return;
    current.delete(onCommit);
    if (current.size === 0) pendingToTagResync.delete(toTag);
  };
}

/** Subscribes the source of a directional link to its target having been re-armed (see the re-arm effect below). */
function awaitPressableTagRearm(toTag: number, onRearmed: () => void): () => void {
  const linked = linkedToTag.get(toTag) ?? new Set();
  linkedToTag.set(toTag, linked.add(onRearmed));
  return () => {
    linked.delete(onRearmed);
    if (linked.size === 0 && linkedToTag.get(toTag) === linked) linkedToTag.delete(toTag);
  };
}

/** Records a detached/unmounted Kepler Pressable tag so stale `setNextFocus` writes are dropped. */
export function notePressableTagDetached(tag: number | null): void {
  if (tag === null || !Number.isInteger(tag) || tag <= 0) return;
  noteFocusableTagDetached(tag);
  committedPressableTags.delete(tag);
  pendingToTagResync.delete(tag);
  detachedPressableTags.delete(tag);
  detachedPressableTags.add(tag);
  if (detachedPressableTags.size > MAX_DETACHED_TAGS) {
    const oldest = detachedPressableTags.values().next().value;
    if (oldest !== undefined) detachedPressableTags.delete(oldest);
  }
}

/** Resets detached/committed tag tracking (for deterministic unit tests). */
export function resetPressableTagTracking(): void {
  resetFocusableTagTracking();
  detachedPressableTags.clear();
  committedPressableTags.clear();
  pendingToTagResync.clear();
  linkedToTag.clear();
}

/** Sanitizes a directional next-focus tag, rejecting non-positive, self, or already-unmounted Pressable tags. */
export function sanitizeKeplerNextFocusTag(raw: unknown, fromTag?: number | null): number | undefined {
  const tag = resolveKeplerTag(raw);
  if (tag === null || detachedPressableTags.has(tag)) return undefined;
  if (fromTag !== undefined && fromTag !== null && tag === fromTag) return undefined;
  return tag;
}

/** Returns true when two directional next-focus maps hold the exact same four tag values. */
export function sameNextFocusMap(a: NextFocusMap, b: NextFocusMap): boolean {
  return a.up === b.up && a.down === b.down && a.left === b.left && a.right === b.right;
}

function hasAppliedNextFocus(map: NextFocusMap): boolean {
  return map.up !== undefined || map.down !== undefined || map.left !== undefined || map.right !== undefined;
}

/**
 * Guarded, deduplicated synchronization of Kepler `FocusManager.setNextFocus`/`clearNextFocus`.
 * Skips unmounted/detached `fromTag` and `toTag` values and short-circuits unchanged tag writes
 * so Volta never logs `invalid fromTag` / `invalid toTag` errors or repeats redundant C++ calls.
 * When `requireCommitted` is true (runtime Pressable sync), defers writing any edge whose
 * `fromTag` or `toTag` has not yet committed layout in Volta (`onLayout`) so top-to-bottom layout
 * waves (e.g. TVRail items) never emit `invalid toTag; cleared the requested override` and cache
 * a rejected edge.
 */
export function guardedSyncKeplerNextFocus(
  node: unknown,
  desired: NextFocusMap,
  applied: NextFocusMap,
  appliedFromTag: {current: number | null},
  available: boolean,
  manager?: Parameters<typeof syncKeplerNextFocus>[3],
  force = false,
  requireCommitted = false,
): boolean {
  const fromTag = resolveKeplerTag(node);
  if (fromTag === null || detachedPressableTags.has(fromTag)) return false;
  if (requireCommitted && !committedPressableTags.has(fromTag)) return false;
  const sanitizeTarget = (raw: unknown): number | undefined => {
    const tag = sanitizeKeplerNextFocusTag(raw, fromTag);
    if (tag === undefined) return undefined;
    if (requireCommitted && !committedPressableTags.has(tag)) return undefined;
    return tag;
  };
  const sanitized: NextFocusMap = available
    ? {
      up: sanitizeTarget(desired.up),
      down: sanitizeTarget(desired.down),
      left: sanitizeTarget(desired.left),
      right: sanitizeTarget(desired.right),
    }
    : {up: undefined, down: undefined, left: undefined, right: undefined};
  if (!force && appliedFromTag.current === fromTag && sameNextFocusMap(applied, sanitized)) return false;
  appliedFromTag.current = fromTag;
  syncKeplerNextFocus(node, sanitized, applied, manager, force);
  return true;
}

/** A long press reported this much after it was due says the app was busy, not that the key is held. */
const LONG_PRESS_LATE_MS = 100;
/** How long the release of the key is then waited for: it is already in the queue if there is one. */
const RELEASE_ARRIVES_MS = 80;
const LONG_PRESS_MS = 500;
type PressProps = Pick<SdkProps, 'onPress' | 'onPressIn' | 'onPressOut' | 'onLongPress' | 'delayLongPress'>;

/**
 * Select, as the control's own press handlers are told of it.
 *
 * - One that went down while the screen was still changing after Back is dropped whole, with its
 *   release and its long press (see `isBackSettling`).
 * - The SDK tells a long press by a timer it starts as the key goes down. When the app is busy for
 *   that long (a panel closing, a page being drawn), the timer runs before the release that has been
 *   waiting behind it, and a short press opens the control's menu. A late timer is therefore only
 *   believed once the release has had its turn, and the press is a short one if it was there.
 * - The release goes to the control that has focus by then. One that lost focus with the key down
 *   never hears of it, and its timer runs out as if the key were held: `left` ends that press.
 */
function usePress(props: PressProps): {handlers: PressProps; left(): void} {
  const latest = useRef(props);
  latest.current = props;
  const down = useRef<{at: number; dropped: boolean; left?: boolean; late?: ReturnType<typeof setTimeout>}>({at: 0, dropped: false});
  useEffect(() => () => clearTimeout(down.current.late), []);
  const {left, ...handlers} = useMemo(() => {
    const left = () => {
      clearTimeout(down.current.late);
      down.current.late = undefined;
      down.current.left = true;
    };
    const onPressIn: NonNullable<SdkProps['onPressIn']> = event => {
      clearTimeout(down.current.late);
      down.current = {at: Date.now(), dropped: isBackSettling()};
      if (!down.current.dropped) latest.current.onPressIn?.(event);
    };
    const onPressOut: NonNullable<SdkProps['onPressOut']> = event => {
      const {dropped, late} = down.current;
      if (dropped) {
        // The SDK calls `onPress` right after this, in the same turn.
        queueMicrotask(() => { down.current.dropped = false; });
        return;
      }
      latest.current.onPressOut?.(event);
      if (late === undefined) return;
      clearTimeout(late);
      down.current.late = undefined;
      latest.current.onPress?.(event);
    };
    const onPress: NonNullable<SdkProps['onPress']> = event => {
      if (!down.current.dropped) latest.current.onPress?.(event);
    };
    const onLongPress: NonNullable<SdkProps['onLongPress']> = event => {
      const {at, dropped, left: gone} = down.current;
      if (dropped || gone) return;
      const due = at + (latest.current.delayLongPress ?? LONG_PRESS_MS);
      if (Date.now() - due < LONG_PRESS_LATE_MS) { latest.current.onLongPress?.(event); return; }
      down.current.late = setTimeout(() => {
        down.current.late = undefined;
        latest.current.onLongPress?.(event);
      }, RELEASE_ARRIVES_MS);
    };
    return {left, onPressIn, onPressOut, onPress, onLongPress};
  }, []);
  // The SDK reads from the presence of a handler what the control can do.
  return {
    handlers: {
      onPressIn: handlers.onPressIn,
      onPressOut: handlers.onPressOut,
      onPress: props.onPress ? handlers.onPress : props.onPress,
      onLongPress: props.onLongPress ? handlers.onLongPress : props.onLongPress,
    },
    left,
  };
}

/**
 * `Pressable` with the Apple TV's meaning of `hasTVPreferredFocus`: a preference the focus
 * engine reads when the control appears, or when the preference is first expressed.
 *
 * On Vega the native prop is a standing order instead. While it is set on any mounted view, every
 * update of the screen asks for focus again, and taking the prop away does not withdraw it. The
 * shared `Focusable` re-renders whenever its focus changes, so a preferred control took focus
 * back the moment it lost it; and once anything on the screen animated continuously (a loading
 * ring), the app stopped responding. The native view is therefore never given the prop: the
 * preference is one request for focus when the control appears, and one more each time the
 * preference turns on. The second kind gives way to a control that was asked for by name (see
 * `isFocusSpokenFor`).
 *
 * Taking focus also brings the row and page around the control to rest (see `snap.tsx`), and is
 * told to the focus guides around it, which decide where focus returns to (see `focus.tsx`).
 */
export const Pressable = forwardRef<React.ComponentRef<typeof Vega.Pressable>, Props>(function Pressable(
  {hasTVPreferredFocus, preferredFocus, tvParallaxProperties: _parallax, onFocus, onBlur, ...props},
  forwarded,
) {
  const node = useRef<React.ComponentRef<typeof Vega.Pressable> | null>(null);
  const snap = useSnap();
  // Inside a guide that cannot be reached, neither can this (see `focus.tsx`).
  const unreachable = useContext(Unreachable);
  const available = !unreachable && props.focusable !== false && props.disabled !== true;
  const rearmScope = useRearmScope();
  const rearmScopeRef = useRef(rearmScope);
  rearmScopeRef.current = rearmScope;
  const parentWave = rearmScope?.wave ?? 0;
  const [rearming, setRearming] = useState(false);
  const lastParentWave = useRef(parentWave);
  const wasWantFocusable = useRef(available);
  const wasRearming = useRef(false);
  const rearmToken = useRef({});
  const registeredTag = useRef<number | null>(null);
  const isFocusedRef = useRef(false);
  const onBlurRef = useRef(onBlur);
  onBlurRef.current = onBlur;
  const guides = useGuides();
  const guidesRef = useRef(guides);
  guidesRef.current = guides;
  const member = useRef<Member>({node: () => node.current, open: false, live: false, prefers: false}).current;
  const wrappedFocus = useRef<{node: FocusNode; own: FocusNode['requestTVFocus']} | undefined>(undefined);
  const appliedNextFocus = useRef<NextFocusMap>({});
  const appliedFromTag = useRef<number | null>(null);
  const syncedAfterLayout = useRef(false);
  /** The view Volta has laid out. It is told apart from the tag's own bookkeeping because a new
   * `ref` callback detaches and attaches the same view, and `onLayout` is not sent for it again. */
  const laidOut = useRef<unknown>(null);
  const wasAvailable = useRef(available);
  const latestEdgeState = useRef<{desired: NextFocusMap; active: boolean}>({desired: {}, active: false});
  /** This control's preference has just turned on while focus is spoken for. */
  const yielding = useRef(false);
  const {handlers: press, left: pressLeft} = usePress(props);
  const unwrapFocus = useCallback(() => {
    const previous = wrappedFocus.current;
    if (!previous) return;
    previous.node.requestTVFocus = previous.own;
    clearRawRequestTVFocus(previous.node);
    wrappedFocus.current = undefined;
  }, []);
  const attach = useCallback((value: React.ComponentRef<typeof Vega.Pressable> | null) => {
    const previousNode = node.current;
    const target = value ? wrapCanvasMeasure(value) : null;
    if (previousNode && previousNode !== target) {
      const prevTag = appliedFromTag.current ?? resolveKeplerTag(previousNode);
      if (registeredTag.current !== null) {
        rearmScopeRef.current?.removeTag(registeredTag.current);
        registeredTag.current = null;
      }
      // Only clear edges if previousNode actually committed in Volta; ref detach during unmount
      // may fire after Fabric removed the view, so mark it detached without spamming blur(deadTag).
      if (prevTag !== null && committedPressableTags.has(prevTag) && !detachedPressableTags.has(prevTag) && hasAppliedNextFocus(appliedNextFocus.current)) {
        clearKeplerNextFocus(previousNode, appliedNextFocus.current);
      } else {
        appliedNextFocus.current = {};
      }
      notePressableTagDetached(prevTag);
      appliedFromTag.current = null;
    }
    if (wrappedFocus.current && wrappedFocus.current.node !== (target as FocusNode | null)) {
      unwrapFocus();
      appliedNextFocus.current = {};
      appliedFromTag.current = null;
    }
    if (target && !wrappedFocus.current) {
      const focusNode = target as FocusNode;
      const own = focusNode.requestTVFocus;
      wrappedFocus.current = {node: focusNode, own};
      markRawRequestTVFocus(target, own);
      focusNode.requestTVFocus = () => {
        if (yielding.current) return;
        focusHostWithRetry(target, own, undefined, undefined, () => node.current === target && member.open);
      };
    }
    if (target) {
      const nextTag = resolveKeplerTag(target);
      if (nextTag !== null) {
        registeredTag.current = nextTag;
        rearmScopeRef.current?.addTag(nextTag);
      }
      notePressableTagAttached(nextTag);
      if (member.open) noteFocusableTagLive(nextTag);
      else noteFocusableTagStale(nextTag);
      appliedFromTag.current = nextTag;
      syncedAfterLayout.current = false;
    }
    node.current = target;
    // Last, because a focus request that waited for the layout goes ahead from here.
    if (target && laidOut.current === target) notePressableTagCommitted(appliedFromTag.current);
    if (previousNode && target === null) guidesRef.current.detached(member);
    if (typeof forwarded === 'function') forwarded(target);
    else if (forwarded) forwarded.current = target;
  }, [forwarded, member, unwrapFocus]);
  useEffect(() => unwrapFocus, [unwrapFocus]);
  const syncEdges = useCallback((force = false) => {
    const currentNode = node.current;
    if (!currentNode) return;
    const {desired, active} = latestEdgeState.current;
    guardedSyncKeplerNextFocus(currentNode, desired, appliedNextFocus.current, appliedFromTag, active, undefined, force, true);
  }, []);
  useLayoutEffect(() => {
    const currentNode = node.current;
    const desired: NextFocusMap = {
      up: resolveKeplerTag(props.nextFocusUp) ?? undefined,
      down: resolveKeplerTag(props.nextFocusDown) ?? undefined,
      left: resolveKeplerTag(props.nextFocusLeft) ?? undefined,
      right: resolveKeplerTag(props.nextFocusRight) ?? undefined,
    };
    const active = !unreachable && available;
    const becameAvailable = active && !wasAvailable.current;
    wasAvailable.current = active;
    latestEdgeState.current = {desired, active};
    if (!currentNode) return;
    const fromTag = resolveKeplerTag(currentNode);
    const edgesChanged = !sameNextFocusMap(appliedNextFocus.current, desired);
    if (!available) {
      // Blur while the view is still mounted in Fabric before marking stale, so Volta releases
      // the RenderObject cleanly instead of keeping a dangling pointer after unmount.
      blurHostIfFocused(currentNode);
      noteFocusableTagStale(fromTag);
      guidesRef.current.blurred(member);
      // Volta does not reliably emit a JS `onBlur` when `focusable` flips to `false` (e.g.
      // player chrome auto-hide); synthesize the blur so Focusable clears its focus ring and
      // FocusRegistry clears its active entry cleanly.
      if (isFocusedRef.current) {
        isFocusedRef.current = false;
        pressLeft();
        onBlurRef.current?.({} as never);
      }
    } else {
      noteFocusableTagLive(fromTag);
    }
    syncEdges(false);
    if (!active) return;
    const unsubs: Array<() => void> = [];
    for (const raw of [desired.up, desired.down, desired.left, desired.right]) {
      if (raw === undefined || raw === fromTag) continue;
      if (!committedPressableTags.has(raw)) unsubs.push(awaitPressableTagCommit(raw, () => syncEdges(true)));
      // Volta drops a link to a view it cannot focus yet without saying so. Taking focus sends the
      // links again, so only the control that already has focus is left with a dropped one.
      unsubs.push(awaitPressableTagRearm(raw, () => { if (isFocusedRef.current) syncEdges(true); }));
    }
    let frame: number | undefined;
    if (fromTag !== null && committedPressableTags.has(fromTag) && (becameAvailable || edgesChanged)) {
      frame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => { frame = undefined; syncEdges(true); })
        : undefined;
    }
    return () => {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      for (const unsub of unsubs) unsub();
    };
  }, [available, unreachable, member, props.nextFocusUp, props.nextFocusDown, props.nextFocusLeft, props.nextFocusRight, syncEdges, pressLeft]);
  const propOnLayout = props.onLayout;
  const handleLayout = useCallback<NonNullable<SdkProps['onLayout']>>(event => {
    propOnLayout?.(event);
    const currentNode = node.current;
    const tag = resolveKeplerTag(currentNode);
    if (tag !== null) {
      laidOut.current = currentNode;
      notePressableTagCommitted(tag);
      if (!syncedAfterLayout.current) {
        syncedAfterLayout.current = true;
        if (latestEdgeState.current.active) syncEdges(true);
      }
    }
  }, [propOnLayout, syncEdges]);
  const wants = hasTVPreferredFocus === true || preferredFocus === true;
  member.prefers = wants;
  member.open = available;
  member.label = props.accessibilityLabel;
  const appeared = useRef(false);
  // Decided in the commit that turns the preference on, ahead of the shared control around this
  // one: it makes the same request for itself, through `requestTVFocus`, on the next frame.
  useLayoutEffect(() => {
    yielding.current = appeared.current && wants && available && isFocusSpokenFor(resolveKeplerTag(node.current));
    appeared.current = true;
  }, [wants, available]);
  useEffect(() => {
    if (!wants || !available) return;
    if (yielding.current) {
      const frame = requestAnimationFrame(() => { yielding.current = false; });
      return () => { cancelAnimationFrame(frame); yielding.current = false; };
    }
    // Under the keyboard the request waits (see `typing.ts`).
    if (isTyping()) { preferAfterTyping(member); return; }
    // The next frame lets a control that has just appeared finish layout first.
    const frame = requestAnimationFrame(() => (node.current as FocusNode | null)?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [wants, available, member]);
  useEffect(() => {
    const scope = rearmScope;
    const tag = registeredTag.current ?? resolveKeplerTag(node.current);
    if (!scope || tag === null) return undefined;
    registeredTag.current = tag;
    scope.addTag(tag);
    return () => {
      scope.removeTag(tag);
      if (registeredTag.current === tag) registeredTag.current = null;
    };
  }, [rearmScope]);
  // Volta evaluates a view's focusability only when its own `focusable` prop applies against
  // current ancestor guide states, and never re-evaluates after an ancestor guide unblocks.
  // Re-arm via a single `focusable=false -> true` pulse after either (a) an ancestor guide emits
  // a post-commit re-arm wave, or (b) this Pressable's own effective focusability transitions
  // `false -> true` under an already-settled ancestor. Always skip if this view currently holds
  // native focus so Volta never clears active focus.
  useEffect(() => {
    const token = rearmToken.current;
    if (!available) {
      wasWantFocusable.current = false;
      wasRearming.current = false;
      lastParentWave.current = parentWave;
      endRearmWave(token);
      if (rearming) setRearming(false);
      return undefined;
    }
    if (rearming) {
      wasRearming.current = true;
      beginRearmWave(token);
      return scheduleAfterCommit(() => setRearming(false));
    }
    if (wasRearming.current) {
      wasRearming.current = false;
      wasWantFocusable.current = true;
      if (parentWave === lastParentWave.current) {
        const tag = resolveKeplerTag(node.current);
        if (latestEdgeState.current.active) syncEdges(true);
        beginRearmWave(token);
        // Defer the re-arm wake-up until the frame after the `focusable=true` commit applies in Volta.
        return scheduleAfterCommit(() => {
          noteFocusableTagRearmed(tag);
          if (tag !== null) for (const resend of [...linkedToTag.get(tag) ?? []]) resend();
          endRearmWave(token);
        });
      }
    }
    const waveArrived = parentWave !== lastParentWave.current;
    const becameAvailable = !wasWantFocusable.current;
    lastParentWave.current = parentWave;
    wasWantFocusable.current = true;
    if (!waveArrived && !becameAvailable) {
      endRearmWave(token);
      return undefined;
    }
    // If an ancestor guide is still mid-unblock, wait for its post-commit wave instead of pulsing
    // while the ancestor is still blocking in Volta.
    if (!waveArrived && rearmScope && !rearmScope.isSettled()) return undefined;
    const ownTag = resolveKeplerTag(node.current);
    const focusedTag = getCachedFocusedTag();
    if (ownTag !== null && focusedTag === ownTag) {
      endRearmWave(token);
      return undefined;
    }
    beginRearmWave(token);
    setRearming(true);
    return undefined;
  }, [available, rearming, parentWave, rearmScope, syncEdges]);
  useEffect(() => {
    const token = rearmToken.current;
    return () => endRearmWave(token);
  }, []);
  useEffect(() => (available ? guides.join(member) : undefined), [available, guides, member]);
  const focused = useCallback<NonNullable<SdkProps['onFocus']>>(event => {
    invalidateFocusedTagCache();
    isFocusedRef.current = true;
    if (latestEdgeState.current.active) syncEdges(true);
    guides.focused(member);
    snap?.();
    onFocus?.(event);
  }, [guides, member, snap, onFocus, syncEdges]);
  const blurred = useCallback<NonNullable<SdkProps['onBlur']>>(event => {
    invalidateFocusedTagCache();
    isFocusedRef.current = false;
    pressLeft();
    guides.blurred(member);
    onBlur?.(event);
  }, [guides, member, onBlur, pressLeft]);
  const activeEdges = !unreachable && available;
  const selfTag = appliedFromTag.current;
  const committedEdge = (raw: unknown): number | undefined => {
    if (!activeEdges || !isPressableTagCommitted(selfTag)) return undefined;
    const tag = sanitizeKeplerNextFocusTag(raw, selfTag);
    return tag !== undefined && isPressableTagCommitted(tag) ? tag : undefined;
  };
  // Re-check live focus right before emitting `focusable=false` so an in-flight focus retry
  // that landed between the passive effect and this render is never cleared by Volta.
  let suppressRearm = false;
  if (rearming) {
    const ownTagNow = resolveKeplerTag(node.current);
    const focusedNow = getCachedFocusedTag();
    suppressRearm = ownTagNow !== null && focusedNow === ownTagNow;
  }
  return (
    <Vega.Pressable
      ref={attach}
      onFocus={focused}
      onBlur={blurred}
      {...props}
      {...press}
      onLayout={handleLayout}
      nextFocusUp={committedEdge(props.nextFocusUp)}
      nextFocusDown={committedEdge(props.nextFocusDown)}
      nextFocusLeft={committedEdge(props.nextFocusLeft)}
      nextFocusRight={committedEdge(props.nextFocusRight)}
      focusable={(rearming && !suppressRearm) || unreachable ? false : props.focusable}
    />
  );
});
