import {useSyncExternalStore} from 'react';
export {useWindowWidth as useShellWidth} from '../kit/theme';

const scrollListeners = new Set<() => void>();
let scrollWindow: Window | undefined;
const dispatchScroll = () => { for (const listener of [...scrollListeners]) listener(); };

const subscribeScroll = (listener: () => void) => {
  scrollListeners.add(listener);
  if (typeof window !== 'undefined' && scrollWindow !== window) {
    scrollWindow?.removeEventListener('scroll', dispatchScroll);
    scrollWindow = window;
    window.addEventListener('scroll', dispatchScroll, {passive: true});
  }
  return () => {
    scrollListeners.delete(listener);
    if (scrollListeners.size === 0 && scrollWindow) {
      scrollWindow.removeEventListener('scroll', dispatchScroll);
      scrollWindow = undefined;
    }
  };
};
export function useShellScrolled(): boolean { return useSyncExternalStore(subscribeScroll, () => window.scrollY > 16, () => false); }
