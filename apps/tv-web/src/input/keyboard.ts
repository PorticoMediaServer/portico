/**
 * Key events as the remote. Every remote button reaches a TV browser as a DOM key event; one
 * capturing listener on the window reads it through the platform's keymap (`keymap.ts`) and hands
 * it, through the text-field gate (`fields.ts`), to the remote dispatcher (`remote.ts`). A key used
 * here goes no further, so the browser never scrolls on an arrow and react-native-web never presses
 * a control a second time on Enter; a key the focused text field edits or submits with is left to it.
 */
import type {FieldGate} from './fields';
import {remoteKeyOf, type TvKeymap} from './keymap';

export function installKeyboardInput(keymap: TvKeymap, gate: FieldGate): () => void {
  const swallow = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const keydown = (event: KeyboardEvent) => {
    const key = remoteKeyOf(keymap, event);
    if (key && gate.down(key, event.repeat, event) === 'used') swallow(event);
  };
  const keyup = (event: KeyboardEvent) => {
    const key = remoteKeyOf(keymap, event);
    if (key && gate.up(key, event) === 'used') swallow(event);
  };
  // A key held while the app loses the window never sends its release.
  const blur = () => gate.reset();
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
 * react-native-web's own handlers. The pointer focuses a control again when it comes back to it
 * after the buttons moved focus away, or after it rested where no control is.
 */
export function installPointerFocus(focus: (element: HTMLElement) => boolean): () => void {
  /** The control the pointer last gave focus to, while it still has it. */
  let last: Element | null = null;
  const over = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target.closest('[tabindex="0"], input, textarea') : null;
    if (!(target instanceof HTMLElement)) { last = null; return; }
    if (target === last || target === document.activeElement) return;
    last = focus(target) ? target : null;
  };
  // Focus the buttons moved elsewhere is no longer the pointer's.
  const moved = (event: FocusEvent) => { if (event.target !== last) last = null; };
  document.addEventListener('mouseover', over, true);
  document.addEventListener('focusin', moved, true);
  return () => {
    document.removeEventListener('mouseover', over, true);
    document.removeEventListener('focusin', moved, true);
  };
}
