/**
 * The Samsung remote. The arrows, OK and Back (10009) always reach a Tizen app; every other key
 * the app uses reaches it only once registered with `tizen.tvinputdevice`, which `registerRemoteKeys`
 * does at start for each key the set says it has.
 *
 * Two kinds of key are the platform's, not the remote dispatcher's, and are handled here:
 *
 * - **Exit (10182)** belongs to the set, which closes the app itself; it is never registered. Should
 *   a set deliver it anyway, the app closes as the set would.
 * - **The on-screen keyboard's Done (65376) and Cancel (65385)** end typing: the field is blurred
 *   as Back does (`STOP_TYPING_EVENT`), keeping what was typed. Samsung's guidance is to let the
 *   event through, so it is not cancelled.
 */
import {mergeKeymaps, standardKeymap, tizenKeymap, type TvKeymap} from '../../tv-web/src/input/keymap';
import {STOP_TYPING_EVENT} from '../../tv-web/src/input/keyboard';
import type {TvInputDevice} from './tizen-api';

/** The key codes a Samsung remote sends, by Tizen key name. */
export const TIZEN_KEY_CODES = Object.freeze({
  Back: 10009,
  Exit: 10182,
  MediaPlayPause: 10252,
  MediaPlay: 415,
  MediaPause: 19,
  MediaStop: 413,
  MediaFastForward: 417,
  MediaRewind: 412,
  MediaTrackNext: 10233,
  MediaTrackPrevious: 10232,
  ColorF0Red: 403,
  ColorF1Green: 404,
  ColorF2Yellow: 405,
  ColorF3Blue: 406,
  ChannelUp: 427,
  ChannelDown: 428,
  Info: 457,
  Tools: 10135,
} as const);

/** The on-screen keyboard's own keys. */
export const IME_DONE = 65376;
export const IME_CANCEL = 65385;

/** Keys the app asks the set for: everything it uses beyond the arrows, OK and Back. Never Exit. */
export const REGISTERED_KEYS: readonly (keyof typeof TIZEN_KEY_CODES)[] = Object.freeze([
  'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'MediaTrackNext', 'MediaTrackPrevious',
  'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
  'ChannelUp', 'ChannelDown', 'Info', 'Tools',
]);

/** The keymap: the remote's arrows and OK arrive as a keyboard's, then Samsung's own codes. */
export const tizenRemoteKeymap: TvKeymap = mergeKeymaps(standardKeymap, tizenKeymap);

/**
 * Registers the app's keys with the set, keeping to those it has (`getSupportedKeys`). Never waits
 * for the set's answer, so a set that does not answer cannot hold up the app's start; a refused batch
 * is retried key by key, and a key the set refuses is left to the set. Answers the names asked for.
 */
export function registerRemoteKeys(input: TvInputDevice | undefined, wanted: readonly string[] = REGISTERED_KEYS): string[] {
  if (!input) return [];
  let names = [...wanted];
  try {
    const supported = input.getSupportedKeys?.();
    if (Array.isArray(supported) && supported.length) {
      const offered = new Set(supported.map(key => key?.name));
      names = names.filter(name => offered.has(name));
    }
  } catch { /* the set did not say: ask for every key */ }
  const oneByOne = () => {
    for (const name of names) {
      try { input.registerKey?.(name); } catch { /* the set keeps this key */ }
    }
  };
  if (!names.length) return names;
  if (typeof input.registerKeyBatch === 'function') {
    try {
      input.registerKeyBatch(names, () => {}, oneByOne);
    } catch {
      oneByOne();
    }
  } else {
    oneByOne();
  }
  return names;
}

const isTyping = (target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement =>
  (typeof HTMLInputElement !== 'undefined' && target instanceof HTMLInputElement) || (typeof HTMLTextAreaElement !== 'undefined' && target instanceof HTMLTextAreaElement);

/** Listens for the platform's own keys (Exit, the keyboard's Done and Cancel). Answers a function that stops. */
export function installPlatformKeys(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, exit: () => void): () => void {
  const keydown = (event: KeyboardEvent) => {
    const code = event.keyCode || event.which;
    if (code === TIZEN_KEY_CODES.Exit) {
      event.preventDefault();
      exit();
    } else if ((code === IME_DONE || code === IME_CANCEL) && isTyping(event.target)) {
      event.target.dispatchEvent(new CustomEvent(STOP_TYPING_EVENT));
    }
  };
  target.addEventListener('keydown', keydown as EventListener, true);
  return () => target.removeEventListener('keydown', keydown as EventListener, true);
}
