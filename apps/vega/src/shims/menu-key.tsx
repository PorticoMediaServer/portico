import {useTVEventHandler} from '@amazon-devices/react-native-kepler';
import {dispatchMenuKey} from '../overrides/native-next/platform/menu-key';

/**
 * The remote's Menu key (≡) opens what a long press of Select opens on the focused control, and
 * does nothing on a control with no such action: as on a Fire TV that runs Android.
 *
 * It is heard here, from the SDK's own key events, and not through the shared `useMenuKey`: the
 * shared screens are given the remote in the Apple TV's vocabulary (`react-native.ts`), where
 * `menu` is the name of Back. (This file is in `shims` because only files here and in `bridge`
 * are given the SDK's own package: see `metro.config.js`.)
 */
export function MenuKey(): null {
  // Stable callback: avoids tearing down and re-registering the SDK HW listener on re-renders.
  useTVEventHandler(dispatchMenuKey);
  return null;
}
