import * as Vega from '@amazon-devices/react-native-kepler';
import React, {forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef} from 'react';
import {
  blurHostIfFocused,
  clearKeplerNextFocus,
  clearRawRequestTVFocus,
  focusHost,
  markRawRequestTVFocus,
  resolveKeplerTag,
  syncKeplerNextFocus,
  Unreachable,
  useGuides,
  type Member,
  type NextFocusMap,
} from './focus';
import {wrapCanvasMeasure} from './canvas';
import {useSnap} from './snap';
import {isTyping, preferAfterTyping} from './typing';

type SdkProps = React.ComponentProps<typeof Vega.Pressable>;
// Shared Apple TV callers can supply this prop; Vega has no parallax API.
// Accept it at the shim boundary and consume it before forwarding SDK props.
type Props = SdkProps & {tvParallaxProperties?: unknown};
type FocusNode = {requestTVFocus?: () => void};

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
 * preference turns on.
 *
 * Taking focus also brings the row and page around the control to rest (see `snap.tsx`), and is
 * told to the focus guides around it, which decide where focus returns to (see `focus.tsx`).
 */
export const Pressable = forwardRef<React.ComponentRef<typeof Vega.Pressable>, Props>(function Pressable(
  {hasTVPreferredFocus, tvParallaxProperties: _parallax, onFocus, onBlur, ...props},
  forwarded,
) {
  const node = useRef<React.ComponentRef<typeof Vega.Pressable> | null>(null);
  const snap = useSnap();
  // Inside a guide that cannot be reached, neither can this (see `focus.tsx`).
  const unreachable = useContext(Unreachable);
  const available = !unreachable && props.focusable !== false && props.disabled !== true;
  const guides = useGuides();
  const guidesRef = useRef(guides);
  guidesRef.current = guides;
  const member = useRef<Member>({node: () => node.current, open: false, live: false, prefers: false}).current;
  const wrappedFocus = useRef<{node: FocusNode; own: FocusNode['requestTVFocus']} | undefined>(undefined);
  const appliedNextFocus = useRef<NextFocusMap>({});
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
      clearKeplerNextFocus(previousNode, appliedNextFocus.current);
      if (target === null) blurHostIfFocused(previousNode);
    }
    if (wrappedFocus.current && wrappedFocus.current.node !== (target as FocusNode | null)) {
      unwrapFocus();
      appliedNextFocus.current = {};
    }
    if (target && !wrappedFocus.current) {
      const focusNode = target as FocusNode;
      const own = focusNode.requestTVFocus;
      wrappedFocus.current = {node: focusNode, own};
      markRawRequestTVFocus(target, own);
      focusNode.requestTVFocus = () => focusHost(target, own);
    }
    node.current = target;
    if (previousNode && target === null) guidesRef.current.detached(member);
    if (typeof forwarded === 'function') forwarded(target);
    else if (forwarded) forwarded.current = target;
  }, [forwarded, member, unwrapFocus]);
  useEffect(() => unwrapFocus, [unwrapFocus]);
  useLayoutEffect(() => {
    const currentNode = node.current;
    if (!currentNode) return;
    if (!available) blurHostIfFocused(currentNode);
    syncKeplerNextFocus(
      currentNode,
      unreachable || !available
        ? {up: undefined, down: undefined, left: undefined, right: undefined}
        : {
          up: resolveKeplerTag(props.nextFocusUp) ?? undefined,
          down: resolveKeplerTag(props.nextFocusDown) ?? undefined,
          left: resolveKeplerTag(props.nextFocusLeft) ?? undefined,
          right: resolveKeplerTag(props.nextFocusRight) ?? undefined,
        },
      appliedNextFocus.current,
    );
  }, [available, unreachable, props.nextFocusUp, props.nextFocusDown, props.nextFocusLeft, props.nextFocusRight]);
  const wants = hasTVPreferredFocus === true;
  member.prefers = wants;
  member.open = available;
  member.label = props.accessibilityLabel;
  useEffect(() => {
    if (!wants) return;
    // Under the keyboard the request waits (see `typing.ts`).
    if (isTyping()) { preferAfterTyping(member); return; }
    // The next frame lets a control that has just appeared finish layout first.
    const frame = requestAnimationFrame(() => (node.current as FocusNode | null)?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [wants, member]);
  useEffect(() => (available ? guides.join(member) : undefined), [available, guides, member]);
  const focused = useCallback<NonNullable<SdkProps['onFocus']>>(event => {
    guides.focused(member);
    snap?.();
    onFocus?.(event);
  }, [guides, member, snap, onFocus]);
  const blurred = useCallback<NonNullable<SdkProps['onBlur']>>(event => {
    guides.blurred(member);
    onBlur?.(event);
  }, [guides, member, onBlur]);
  return <Vega.Pressable ref={attach} onFocus={focused} onBlur={blurred} {...props} focusable={unreachable ? false : props.focusable} />;
});
