import React, {forwardRef, useCallback, useLayoutEffect, useRef} from 'react';
import * as Web from 'react-native-web';
import {applyDestinationsProp, markGuide, setDestinations} from './engine';

/**
 * `TVFocusGuideView` as the Apple TV build means it (see the top of `engine.ts`): a region of the
 * screen with its own entry, memory and edges. Its element carries the rules as data attributes;
 * `setDestinations` is the imperative form the kit uses (`kit/focus/FocusRegion.tsx`).
 */
export type TVFocusGuideViewProps = Web.ViewProps & {
  autoFocus?: boolean;
  focusable?: boolean;
  destinations?: unknown[];
  trapFocusUp?: boolean;
  trapFocusDown?: boolean;
  trapFocusLeft?: boolean;
  trapFocusRight?: boolean;
};

export const TVFocusGuideView = forwardRef<unknown, TVFocusGuideViewProps>(function TVFocusGuideView({
  autoFocus, focusable = true, destinations: given, trapFocusUp, trapFocusDown, trapFocusLeft, trapFocusRight, ...view
}, ref) {
  const host = useRef<HTMLElement | null>(null);
  /** Whether the last commit set destinations through the prop: dropping the prop then clears them. */
  const fromProp = useRef(false);
  const attach = useCallback((element: HTMLElement | null) => {
    host.current = element;
    if (element) {
      (element as unknown as {setDestinations: (targets: unknown[]) => void}).setDestinations = (targets: unknown[]) => setDestinations(element, targets);
    }
    if (typeof ref === 'function') ref(element);
    else if (ref) (ref as React.MutableRefObject<unknown>).current = element;
  }, [ref]);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    markGuide(element, {closed: !focusable, autoFocus: autoFocus === true, traps: {up: trapFocusUp, down: trapFocusDown, left: trapFocusLeft, right: trapFocusRight}});
    fromProp.current = applyDestinationsProp(element, given, fromProp.current);
  });
  // `focusable` here is the region's switch, never the view's own tab stop.
  return <Web.View {...view} ref={attach as never}/>;
});
