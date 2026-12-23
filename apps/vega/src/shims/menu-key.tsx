import {useTVEventHandler} from '@amazon-devices/react-native-kepler';
import {useCallback, useEffect, useState} from 'react';
import {dispatchMenuKey} from '../overrides/native-next/platform/menu-key';
import {createSettledFocusRecovery} from './focus';
import {noteRemoteKey} from './remote-keys';
import {keyboardHasBack} from './typing';

type RawKey = {eventType?: string; eventKeyAction?: number};
const RECOVERY_KEYS = new Set(['up', 'down', 'left', 'right', 'select', 'enter']);

/**
 * The remote's Menu key (≡) opens what a long press of Select opens on the focused control, and
 * does nothing on a control with no such action: as on a Fire TV that runs Android.
 *
 * It is heard here, from the SDK's own key events, and not through the shared `useMenuKey`: the
 * shared screens are given the remote in the Apple TV's vocabulary (`react-native.ts`), where
 * `menu` is the name of Back. (This file is in `shims` because only files here and in `bridge`
 * are given the SDK's own package: see `metro.config.js`.)
 *
 * This is also the one listener that is there on every screen. Most screens leave the remote to
 * the focus engine and listen to nothing, so what must hold everywhere is done here: presses are
 * counted (`remote-keys.ts`), and a press that finds focus nowhere brings it back.
 */
export function MenuKey(): null {
  const [recovery] = useState(createSettledFocusRecovery);
  useEffect(() => () => recovery.cancel(), [recovery]);
  // Stable callback: avoids tearing down and re-registering the SDK HW listener on re-renders.
  useTVEventHandler(useCallback((event: RawKey | undefined) => {
    noteRemoteKey(event, keyboardHasBack());
    // Never recover focus synchronously on key-down: Volta briefly reports no focused tag while
    // moving focus natively, so synchronous recovery undoes live D-pad moves.
    if (event?.eventKeyAction === 0) recovery.onKey(RECOVERY_KEYS.has(event.eventType ?? ''));
    dispatchMenuKey(event);
  }, [recovery]));
  return null;
}
