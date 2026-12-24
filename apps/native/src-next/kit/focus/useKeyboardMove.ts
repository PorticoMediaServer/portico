import {useCallback, useEffect, useRef} from 'react';
import {Platform} from 'react-native';
import type {FocusAddress, FocusRegistry} from './registry';

/** Moves focus on from a TV field when its keyboard's Done or Next is pressed. `cancel` drops a move still being
 * confirmed; `arrived` does so for a control that took focus, unless it is only the field tvOS handed it back to. */
export function useKeyboardMove(registry: FocusRegistry, busy: boolean) {
  const busyRef = useRef(busy), left = useRef<string | undefined>(undefined), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  busyRef.current = busy;
  const cancel = useCallback(() => {
    if (timer.current !== undefined) {clearTimeout(timer.current); timer.current = undefined;}
  }, []);
  useEffect(() => {if (busy) cancel();}, [busy, cancel]);
  useEffect(() => cancel, [cancel]);
  const move = useCallback((target: FocusAddress, from?: string) => {
    cancel(); left.current = from;
    registry.focus(target);
    // On tvOS, the modal keyboard finishes dismissing asynchronously after onSubmitEditing, which
    // can overwrite a synchronous focus move back to the field it was typing in. Re-assert once dismissal settles if needed.
    if (Platform?.OS === 'ios') {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        const at = registry.capture?.();
        if (!busyRef.current && (at?.childId !== target.childId || at.regionId !== target.regionId)) registry.focus(target);
      }, 250);
    }
  }, [cancel, registry]);
  const arrived = useCallback((childId: string) => {if (childId !== left.current) cancel();}, [cancel]);
  return {move, cancel, arrived};
}
