/**
 * Key events as the remote. Every remote button reaches a TV browser as a DOM key event; one
 * capturing listener on the window reads it through the platform's keymap (`keymap.ts`) and hands
 * it to the remote dispatcher (`remote.ts`). A key the dispatcher uses goes no further, so the
 * browser never scrolls on an arrow and react-native-web never presses a control a second time
 * on Enter.
 *
 * A text field keeps its own keys while someone types into it. On a TV the shared field
 * (`kit/controls/TVTextField.tsx`) is a button; OK on it mounts a real input that takes focus, which
 * is what opens the set's on-screen keyboard. While that input has focus, Left, Right, Backspace,
 * Delete and Space edit the text and Enter submits it. Back, Up and Down end typing instead of
 * leaving the screen: the field is sent `STOP_TYPING_EVENT` (`shims/components.tsx` blurs it) and the
 * shared field returns focus to itself. A read-only or disabled field is an ordinary control,
 * except that OK on it is still the field's own.
 */
import {remoteKeyOf, TEXT_EDITING_CODES, type RemoteKey, type TvKeymap} from './keymap';
import type {Remote} from './remote';

/** Sent to a field to end typing (Back while its keyboard is up). */
export const STOP_TYPING_EVENT = 'portico-stop-typing';

const isField = (target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
const isTyping = (target: EventTarget | null): boolean => isField(target) && !target.readOnly && !target.disabled;

/** What a field does with `key` itself, or undefined when the remote should have it. */
function fieldOwns(target: EventTarget | null, key: RemoteKey, code: number): 'field' | 'stop-typing' | undefined {
  if (!isField(target)) return undefined;
  if (key === 'select') return 'field';
  if (!isTyping(target)) return undefined;
  if (TEXT_EDITING_CODES.has(code)) return 'field';
  if (key === 'back' || key === 'up' || key === 'down') return 'stop-typing';
  return undefined;
}

export function installKeyboardInput(keymap: TvKeymap, remote: Remote): () => void {
  const swallow = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const keydown = (event: KeyboardEvent) => {
    const key = remoteKeyOf(keymap, event);
    if (!key) return;
    const owner = fieldOwns(event.target, key, event.keyCode);
    if (owner === 'field') return;
    if (owner === 'stop-typing') {
      swallow(event);
      if (!event.repeat) event.target?.dispatchEvent(new CustomEvent(STOP_TYPING_EVENT));
      return;
    }
    if (remote.down(key, event.repeat)) swallow(event);
  };
  const keyup = (event: KeyboardEvent) => {
    const key = remoteKeyOf(keymap, event);
    if (!key) return;
    const owner = fieldOwns(event.target, key, event.keyCode);
    if (owner === 'field') return;
    if (owner === 'stop-typing') {swallow(event); return;}
    if (remote.up(key)) swallow(event);
  };
  // A key held while the app loses the window never sends its release.
  const blur = () => remote.reset();
  window.addEventListener('keydown', keydown, true);
  window.addEventListener('keyup', keyup, true);
  window.addEventListener('blur', blur);
  return () => {
    window.removeEventListener('keydown', keydown, true);
    window.removeEventListener('keyup', keyup, true);
    window.removeEventListener('blur', blur);
  };
}

/**
 * A pointing remote (LG's Magic Remote): the control under the pointer takes focus, so the
 * buttons and the pointer agree on what OK presses. Clicks press controls through
 * react-native-web's own handlers.
 */
export function installPointerFocus(focus: (element: HTMLElement) => boolean): () => void {
  let last: Element | null = null;
  const over = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target.closest('[tabindex="0"], input, textarea') : null;
    if (!(target instanceof HTMLElement) || target === last || target === document.activeElement) return;
    last = target;
    focus(target);
  };
  document.addEventListener('mouseover', over, true);
  return () => document.removeEventListener('mouseover', over, true);
}
