/**
 * React Native's `View`, `Pressable` and `TextInput` with the TV properties react-native-web drops,
 * given meaning by the focus engine (`focus/engine.ts`):
 *
 * - `nextFocusUp/Down/Left/Right` (a control or a region, by `findNodeHandle`): where that key goes.
 * - `hasTVPreferredFocus` (and the kit's `preferredFocus`): as on Apple TV, a preference read when
 *   the control appears and each time the preference turns on, never a standing order (the Fire TV
 *   app found a standing order fights the viewer; see `apps/vega/src/shims/pressable.tsx`).
 * - On a `Pressable`, the press handlers the remote's OK runs (`input/remote.ts`), so a held OK is
 *   the control's long press, as on every other TV.
 * - On a `Pressable`, `focusable={false}`: out of the focus order (react-native-web would keep it in).
 *
 * `TextInput` is react-native-web's, with the two things a TV needs: a field whose `focusable` is
 * false is never reached by the remote, and a field mounted with `autoFocus` (the shared TV field's
 * keyboard input, `kit/controls/TVTextField.tsx`) takes focus without scrolling anything. Back, Up
 * and Down while typing end typing (`input/keyboard.ts` sends `STOP_TYPING_EVENT`), which blurs the
 * field; the shared field then returns focus to itself.
 */
import React, {forwardRef, useCallback, useEffect, useLayoutEffect, useRef} from 'react';
import * as Web from 'react-native-web';
import {requestFocus, setNextFocus, setPreferred} from '../focus/engine';
import {setPressHandlers} from '../focus/press-registry';
import {STOP_TYPING_EVENT} from '../input/keyboard';

type TVProps = {
  nextFocusUp?: unknown; nextFocusDown?: unknown; nextFocusLeft?: unknown; nextFocusRight?: unknown; nextFocusForward?: unknown;
  hasTVPreferredFocus?: boolean; preferredFocus?: boolean; tvParallaxProperties?: unknown; isTVSelectable?: boolean;
};

function assign<T>(ref: React.ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

/** The element behind a react-native-web host, with the TV properties applied to it. */
function useTVHost<T>(ref: React.ForwardedRef<T>, props: TVProps, available: boolean) {
  const host = useRef<HTMLElement | null>(null);
  const attach = useCallback((value: T | null) => {
    host.current = value instanceof HTMLElement ? value : null;
    assign(ref, value);
  }, [ref]);
  const {nextFocusUp, nextFocusDown, nextFocusLeft, nextFocusRight} = props;
  useLayoutEffect(() => {
    const element = host.current;
    if (element) setNextFocus(element, {up: nextFocusUp, down: nextFocusDown, left: nextFocusLeft, right: nextFocusRight});
  });
  const wants = props.hasTVPreferredFocus === true || props.preferredFocus === true;
  useLayoutEffect(() => {
    const element = host.current;
    if (!element || !wants || !available) return;
    setPreferred(element, true);
    return () => setPreferred(element, false);
  }, [wants, available]);
  useEffect(() => {
    const element = host.current;
    if (!element || !wants || !available) return;
    // The next frame lets a control that has just appeared finish its layout first.
    const frame = requestAnimationFrame(() => requestFocus(element));
    return () => cancelAnimationFrame(frame);
  }, [wants, available]);
  return {host, attach};
}

/** Props React Native understands on a TV and react-native-web would pass to the DOM. */
function web<P extends TVProps>({nextFocusUp: _u, nextFocusDown: _d, nextFocusLeft: _l, nextFocusRight: _r, nextFocusForward: _f,
  hasTVPreferredFocus: _h, preferredFocus: _p, tvParallaxProperties: _t, isTVSelectable: _s, ...rest}: P): Omit<P, keyof TVProps> {
  return rest;
}

export const View = forwardRef<unknown, Web.ViewProps & TVProps>(function View(props, ref) {
  const {attach} = useTVHost(ref, props, props.focusable !== false);
  return <Web.View {...web(props)} ref={attach as never}/>;
});

type PressableProps = Web.PressableProps & TVProps;
const synthetic = {nativeEvent: {}} as never;

export const Pressable = forwardRef<unknown, PressableProps>(function Pressable(props, ref) {
  const available = !props.disabled && props.focusable !== false;
  const {host, attach} = useTVHost(ref, props, available);
  const latest = useRef(props);
  latest.current = props;
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const live = () => !latest.current.disabled;
    setPressHandlers(element, {
      press: () => { if (live()) latest.current.onPress?.(synthetic); },
      pressIn: () => { if (live()) latest.current.onPressIn?.(synthetic); },
      pressOut: () => { if (live()) latest.current.onPressOut?.(synthetic); },
      longPress: () => {
        const {onLongPress} = latest.current;
        if (!live() || !onLongPress) return false;
        onLongPress(synthetic);
        return true;
      },
    });
    return () => setPressHandlers(element, undefined);
  }, [host]);
  // react-native-web's Pressable sets `tabIndex` 0 on every enabled control and ignores `focusable`, so a control the
  // shared UI takes out of the focus order (a closed rail's other items, a covered layer) would stay reachable.
  return <Web.Pressable {...web(props)} {...(props.focusable === false && !props.disabled ? {tabIndex: -1} : {})} ref={attach as never}/>;
});

export const TextInput = forwardRef<unknown, Web.TextInputProps & TVProps>(function TextInput(props, ref) {
  const {autoFocus, focusable} = props;
  const {host, attach} = useTVHost(ref, props, focusable !== false);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const stop = () => element.blur();
    element.addEventListener(STOP_TYPING_EVENT, stop);
    return () => element.removeEventListener(STOP_TYPING_EVENT, stop);
  }, [host]);
  useLayoutEffect(() => {
    if (autoFocus && focusable !== false) host.current?.focus({preventScroll: true});
    // Only on mount, as React Native's `autoFocus`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const rest = web(props);
  return <Web.TextInput {...rest} autoFocus={false} {...(focusable === false ? {tabIndex: -1} : {})} ref={attach as never}/>;
});
(TextInput as unknown as {State: unknown}).State = (Web.TextInput as unknown as {State: unknown}).State;
