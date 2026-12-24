import * as Vega from '@amazon-devices/react-native-kepler';
import React, {forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState} from 'react';
import {Unreachable, blurHostIfFocused, focusHolder, seekFocus, settleFocusAfterTyping, type Member} from './focus';
import {afterTyping, takePreferred, typingEnded, typingStarted} from './typing';

type SdkProps = React.ComponentProps<typeof Vega.TextInput> & {auxOptions?: string};
type SdkInput = React.ComponentRef<typeof Vega.TextInput>;

/**
 * The SDK's `TextInput` (0.24) adds a minimum length to its own `auxOptions` prop when
 * `enablesReturnKeyAutomatically` is set, and reads the length of `auxOptions` without checking
 * that there is one: a field with the standard prop and without the Amazon one fails to render.
 */
const Input = forwardRef<SdkInput, SdkProps>(function Input(props, ref) {
  return props.enablesReturnKeyAutomatically && props.auxOptions === undefined
    ? <Vega.TextInput ref={ref} {...({auxOptions: ''} as object)} {...props} />
    : <Vega.TextInput ref={ref} {...props} />;
});

/** An input that asked for focus as it was mounted has this long to get it. */
const FOCUS_ARRIVES_MS = 1500;
/** Stops the last hand-over of focus from a keyboard that closed: typing again ends it. */
let handingOver: (() => void) | undefined;

/**
 * An input focused where it is (the shared TV field mounts one with `autoFocus` when Select is
 * pressed on it). While it has the keyboard, the app is told that a field is being typed into
 * (see `typing.ts`): requests for focus wait, and Back is the keyboard's.
 *
 * Typing starts with the mount, not with the first focus event: the button that opened the
 * keyboard loses focus before the input reports having it, and in between focus looks lost and
 * would be put back on the button.
 */
const Typed = forwardRef<SdkInput, SdkProps>(function Typed({onFocus, onBlur, ...props}, ref) {
  const input = useRef<SdkInput | null>(null);
  const stop = useRef<(() => void) | undefined>(undefined);
  const arrived = useRef(false);
  const attach = useCallback((node: SdkInput | null) => {
    input.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  const end = useCallback(() => {
    const ended = stop.current;
    stop.current = undefined;
    ended?.();
  }, []);
  const start = useCallback(() => {
    if (stop.current) return;
    handingOver?.();
    handingOver = undefined;
    typingStarted();
    // After `typingStarted`, so asked before its guard. The system closes the keyboard with this
    // press but does not always say so: without this, typing would go on and Back be lost to it.
    const back = Vega.BackHandler.addEventListener('hardwareBackPress', () => { input.current?.blur(); end(); return true; });
    // Before this input has focus, the keyboard that hides is that of the field before it.
    // Closed with Back, the keyboard hides and leaves focus on this input, which is drawn as
    // nothing: the next press would be spent on leaving it. Blurred, the field takes focus back.
    const hidden = Vega.Keyboard.addListener('keyboardDidHide', () => {
      if (!arrived.current) return;
      end();
      blurHostIfFocused(input.current);
    });
    const never = setTimeout(() => { if (!arrived.current) end(); }, FOCUS_ARRIVES_MS);
    stop.current = () => {
      clearTimeout(never);
      back.remove();
      hidden.remove();
      typingEnded();
      afterTyping(settleFocusAfterTyping);
      // A control that asked for focus under the keyboard has it now, as for `Summoned`.
      const to = takePreferred<Member>();
      if (to) handingOver = seekFocus(() => to, () => focusHolder() === to, [0, 100, 250, 500, 800], () => { handingOver = undefined; });
    };
  }, [end]);
  const focusesOnMount = useRef(props.autoFocus === true).current;
  useLayoutEffect(() => {
    if (focusesOnMount) start();
    return end;
  }, [focusesOnMount, start, end]);
  return (
    <Input
      {...props}
      ref={attach}
      onFocus={event => { arrived.current = true; start(); onFocus?.(event); }}
      onBlur={event => { arrived.current = false; end(); onBlur?.(event); }}
    />
  );
});

let editingNow = 0;
let lastOrigin: Member | null = null;

function summon(input: SdkInput | null): void {
  const node = input as (SdkInput & {requestTVFocus?: () => void}) | null;
  if (node?.requestTVFocus) node.requestTVFocus();
  else node?.focus();
}

/**
 * A text input the remote must not reach (the shared `Field` on television: the field is a
 * button, and its real input sits in an unreachable guide, to be focused only by the button).
 *
 * On Vega an input cannot be mounted and out of reach: focus moving across the screen lands on
 * it, invisible as it is. So it is mounted only between `focus()` and the end of typing. Taking
 * focus brings the system keyboard up; when the keyboard is done (submitted, or dismissed with
 * Back, which is kept from the screen), focus goes to the control that asked for it meanwhile, or
 * back to the control that opened the keyboard, and the input goes away.
 */
const Summoned = forwardRef<SdkInput, SdkProps>(function Summoned({onBlur, onSubmitEditing, onEndEditing, ...props}, ref) {
  const [editing, setEditing] = useState(false);
  const input = useRef<SdkInput | null>(null);
  const origin = useRef<Member | null>(null);
  const turn = useRef(0);
  const live = useRef(false);
  const seeking = useRef<(() => void) | undefined>(undefined);

  const end = useCallback(() => {
    if (!live.current) return;
    live.current = false;
    typingEnded();
    // Another field took over (a "next" chain): it has the keyboard now.
    if (editingNow !== turn.current) { setEditing(false); return; }
    // Focus goes to the control that asked for it while the keyboard was up (the first result of
    // a search), or back where it came from.
    const to = takePreferred<Member>() ?? origin.current;
    if (!to?.live) { setEditing(false); return; }
    // Focus moves first, and the input goes away after: an input removed while it holds focus
    // leaves focus to wherever the system then puts it.
    seeking.current = seekFocus(() => to, () => focusHolder() === to, [0, 100, 250, 500, 800], () => {
      seeking.current = undefined;
      setEditing(false);
    });
  }, []);

  useImperativeHandle(ref, () => ({
    focus: () => {
      if (live.current) { summon(input.current); return; }
      seeking.current?.();
      seeking.current = undefined;
      // Asked for by the field's button, which has focus; or by the field before it (a "next"
      // chain), whose button is then the nearest thing to where focus was.
      origin.current = lastOrigin = focusHolder() ?? lastOrigin;
      turn.current = ++editingNow;
      live.current = true;
      typingStarted();
      setEditing(true);
      // Still mounted from the last time: nothing will render, so ask here.
      if (input.current) summon(input.current);
    },
    blur: () => end(),
    clear: () => input.current?.clear(),
    isFocused: () => live.current,
  }) as unknown as SdkInput, [end]);

  useEffect(() => {
    if (!editing) return;
    // The SDK asks for `requestTVFocus` in place of `focus` (which it warns about on every call).
    const frame = requestAnimationFrame(() => summon(input.current));
    const back = Vega.BackHandler.addEventListener('hardwareBackPress', () => { end(); return true; });
    const hidden = Vega.Keyboard.addListener('keyboardDidHide', end);
    return () => { cancelAnimationFrame(frame); back.remove(); hidden.remove(); };
  }, [editing, end]);
  useEffect(() => () => { seeking.current?.(); if (live.current) { live.current = false; typingEnded(); } }, []);

  if (!editing) return null;
  return (
    <Input
      ref={input}
      {...props}
      onBlur={event => { onBlur?.(event); end(); }}
      onSubmitEditing={event => { onSubmitEditing?.(event); end(); }}
      onEndEditing={event => { onEndEditing?.(event); end(); }}
    />
  );
});

/**
 * The shared TV field also keeps an input mounted between turns at typing: neither focusable nor
 * accessible, drawn as nothing, and replaced by another when Select is pressed. Volta lets the
 * remote's directions into it all the same, and the keyboard comes up over a press of Up. There is
 * nothing in it to see or to reach, so it is left out.
 */
const isIdle = (props: SdkProps): boolean => props.focusable === false && props.accessible === false && props.autoFocus !== true;

const TextInputShim = forwardRef<SdkInput, SdkProps>(function TextInput(props, ref) {
  const unreachable = useContext(Unreachable);
  if (!unreachable && isIdle(props)) return null;
  return unreachable ? <Summoned ref={ref} {...props} /> : <Typed ref={ref} {...props} />;
});
export const TextInput = TextInputShim as unknown as typeof Vega.TextInput;
export type TextInput = Vega.TextInput;
