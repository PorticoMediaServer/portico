/**
 * LG's Magic Remote is two remotes in one hand: a pointer (pointer mode) and a five-way remote
 * (5-way mode). Pressing an arrow switches to 5-way mode and hides the cursor; moving or shaking
 * the remote shows it again (`cursorStateChange`, and key codes 1536 and 1537 on the oldest sets).
 *
 * The core moves focus to the control under the pointer (`pointer: true`), so the pointer and OK
 * agree on what is pressed. This module keeps that from fighting the arrows:
 *
 * - **Focus follows the pointer's movement, never the page's.** When focus moves, the shared
 *   screens scroll the focused row into place, and Chromium then reports whatever control now lies
 *   under the resting cursor (a `mouseover` at the same position), hidden or shown. Taking focus
 *   from that would undo the arrows' move, or chase the page as it scrolls under a still pointer.
 *   Hover is honoured only when the pointer has really moved.
 * - **OK presses once.** In pointer mode OK is the pointer's click, which presses the control under
 *   the cursor (the focused one). An Enter key event at the same time would press it a second
 *   time, so Enter is left to the click while the cursor is shown, except in a text field, where
 *   it is the on-screen keyboard's own key.
 *
 * - **The pointer reaches the controls.** A focus guide (`TVFocusGuideView`) is a region focus
 *   moves through, never something to point at: Apple TV's guides take no touches. The shared TV
 *   shell lays full-screen guides over the page (the route layer above Home), which would
 *   otherwise catch every hover and click meant for the controls beneath. Guides let the pointer
 *   through to what lies under them; what is inside them still takes it.
 *
 * Its listeners sit on the window in the capture phase, registered before the core's input starts
 * (`start()`), so they decide before the core's key and pointer listeners see an event.
 */
import {GUIDE_ATTRIBUTE} from '../../tv-web/src/focus/engine';

/** Focus guides pass the pointer through; their contents, other than nested guides, take it. */
export const GUIDES_PASS_POINTER = `[${GUIDE_ATTRIBUTE}]{pointer-events:none}[${GUIDE_ATTRIBUTE}]>:not([${GUIDE_ATTRIBUTE}]){pointer-events:auto}`;

/** The oldest sets' key codes for the cursor appearing and disappearing. */
export const CURSOR_SHOWN = 1536;
export const CURSOR_HIDDEN = 1537;
const ENTER = 13;

export type MagicRemote = Readonly<{
  /** Whether the cursor is shown (pointer mode). */
  pointing(): boolean;
  stop(): void;
}>;

type Point = Readonly<{x: number; y: number}>;

const isTextField = (target: EventTarget | null): boolean =>
  typeof HTMLElement !== 'undefined' && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);

/**
 * Starts following the cursor. `target` is the window and `root` the element that carries the
 * state for inspection (`data-webos-pointer`, "on" or "off").
 */
export function installMagicRemote(target: Window = window, root: HTMLElement | undefined = target.document?.documentElement): MagicRemote {
  let pointing = false;
  let last: Point | undefined;
  let enterTaken = false;

  const show = (next: boolean) => {
    if (next === pointing) return;
    pointing = next;
    if (root) root.dataset.webosPointer = next ? 'on' : 'off';
  };
  /** Whether this event is the pointer at a new position, not Chromium re-reporting a resting one. */
  const moved = (event: MouseEvent): boolean => {
    const at = {x: event.clientX, y: event.clientY};
    const changed = !last || last.x !== at.x || last.y !== at.y;
    last = at;
    return changed;
  };
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const keydown = (event: KeyboardEvent) => {
    const code = event.keyCode || event.which;
    if (code === CURSOR_SHOWN || code === CURSOR_HIDDEN) { show(code === CURSOR_SHOWN); swallow(event); return; }
    if (code === ENTER) {
      if (pointing && !isTextField(event.target)) { enterTaken = true; swallow(event); }
      return;
    }
    // Any other key is 5-way mode: webOS hides the cursor.
    show(false);
  };
  const keyup = (event: KeyboardEvent) => {
    const code = event.keyCode || event.which;
    if (code === CURSOR_SHOWN || code === CURSOR_HIDDEN) { swallow(event); return; }
    if (code === ENTER && enterTaken) { enterTaken = false; swallow(event); }
  };
  const mousemove = (event: MouseEvent) => { if (moved(event)) show(true); };
  const mouseover = (event: MouseEvent) => {
    if (moved(event)) show(true);
    else event.stopImmediatePropagation();
  };
  const cursor = (event: Event) => {
    const visibility = (event as CustomEvent<{visibility?: unknown}>).detail?.visibility;
    if (typeof visibility === 'boolean') show(visibility);
  };

  const capture = {capture: true} as const;
  const page = target.document;
  const style = typeof page?.createElement === 'function' && page.head ? page.createElement('style') : undefined;
  if (style) {
    style.textContent = GUIDES_PASS_POINTER;
    page.head.append(style);
  }
  if (root) root.dataset.webosPointer = 'off';
  target.addEventListener('keydown', keydown, capture);
  target.addEventListener('keyup', keyup, capture);
  target.addEventListener('mousemove', mousemove, capture);
  target.addEventListener('mouseover', mouseover, capture);
  target.document?.addEventListener('cursorStateChange', cursor);
  return Object.freeze({
    pointing: () => pointing,
    stop: () => {
      target.removeEventListener('keydown', keydown, capture);
      target.removeEventListener('keyup', keyup, capture);
      target.removeEventListener('mousemove', mousemove, capture);
      target.removeEventListener('mouseover', mouseover, capture);
      target.document?.removeEventListener('cursorStateChange', cursor);
      style?.remove();
    },
  });
}
