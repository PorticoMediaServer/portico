import {useSyncExternalStore} from 'react';
import {sizeClassForWidth, type SizeClass} from '@core/index.ts';

const resizeListeners = new Set<() => void>();
let resizeWindow: Window | undefined;
const dispatchResize = () => { for (const listener of [...resizeListeners]) listener(); };

const subscribeWidth = (listener: () => void) => {
  resizeListeners.add(listener);
  if (typeof window !== 'undefined' && resizeWindow !== window) {
    resizeWindow?.removeEventListener('resize', dispatchResize);
    resizeWindow = window;
    window.addEventListener('resize', dispatchResize);
  }
  return () => {
    resizeListeners.delete(listener);
    if (resizeListeners.size === 0 && resizeWindow) {
      resizeWindow.removeEventListener('resize', dispatchResize);
      resizeWindow = undefined;
    }
  };
};
const readWidth = () => window.innerWidth;
const startupWidth = () => 0;

/** Live layout width; independent of pointer capability and device identity. */
export function useWindowWidth(): number {
  return useSyncExternalStore(subscribeWidth, readWidth, startupWidth);
}
const readHeight = () => window.innerHeight;
/** Live layout height, for the short-side rule a turned phone needs. */
export function useWindowHeight(): number {
  return useSyncExternalStore(subscribeWidth, readHeight, startupWidth);
}
export function useSizeClass(): SizeClass {
  return sizeClassForWidth(useWindowWidth());
}

const coarseQuery = '(pointer: coarse)';
const pointerListeners = new Set<() => void>();
let pointerMedia: MediaQueryList | undefined;
const dispatchPointer = () => { for (const listener of [...pointerListeners]) listener(); };

const subscribePointer = (listener: () => void) => {
  pointerListeners.add(listener);
  if (!pointerMedia && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    pointerMedia = window.matchMedia(coarseQuery);
    pointerMedia.addEventListener('change', dispatchPointer);
  }
  return () => {
    pointerListeners.delete(listener);
    if (pointerListeners.size === 0 && pointerMedia) {
      pointerMedia.removeEventListener('change', dispatchPointer);
      pointerMedia = undefined;
    }
  };
};
const readCoarsePointer = () => window.matchMedia(coarseQuery).matches;
const startupCoarsePointer = () => false;

/** Pointer changes never alter SizeClass; they select expanded navigation chrome. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribePointer, readCoarsePointer, startupCoarsePointer);
}
