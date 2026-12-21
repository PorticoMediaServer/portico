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
 *   So a hover reaches the core only while the cursor is shown and only at a new position: Chromium
 *   reports entering a control (`mouseover`) before the move that carried the pointer there
 *   (`mousemove`), so a real entry is somewhere the last move was not. A hover never shows the
 *   cursor (only webOS's word, or a move to a new position, does), and the first position seen is
 *   a starting point, not a move.
 * - **OK presses once.** In pointer mode OK is the pointer's click, which presses the control under
 *   the cursor (the focused one). An Enter key event at the same time would press it a second
 *   time, so Enter is left to the click while the cursor is shown, except in a text field, where
 *   it is the on-screen keyboard's own key. A press the app kept, whose release never came (the
 *   app lost focus), is forgotten, so a later release is never held back.
 * - **The pointer reaches the controls.** A focus guide (`TVFocusGuideView`) is a region focus
 *   moves through, never something to point at: Apple TV's guides take no touches. The shared TV
 *   shell lays full-screen guides over the page (the route layer above Home), which would
 *   otherwise catch every hover and click meant for the controls beneath. Open guides let the
 *   pointer through to what lies under them, and what they hold still takes it. A closed guide (a
 *   page covered by another, `focusable={false}`) holds nothing the pointer can reach, nested open
 *   guides included. A view's own `pointerEvents` still wins: react-native-web writes those as
 *   `!important` rules, which this style sheet never outranks.
 *
 * Its listeners sit on the window in the capture phase, registered before the core's input starts
 * (`start()`), so they decide before the core's key and pointer listeners see an event.
 */
import {CLOSED_ATTRIBUTE, GUIDE_ATTRIBUTE} from '../../tv-web/src/focus/engine';

const GUIDE = `[${GUIDE_ATTRIBUTE}]`;
const CLOSED = `[${CLOSED_ATTRIBUTE}]`;

/**
 * Focus guides pass the pointer through, and the contents of an open one (other than nested
 * guides) take it. Everything inside a closed guide inherits its `none`, and the last rule (as
 * specific as the second, so later wins) keeps open guides nested in a closed one from reopening
 * it. Selectors stay within what Chromium 79 reads: one simple selector in each `:not()`.
 */
export const GUIDES_PASS_POINTER = [
  `${GUIDE}{pointer-events:none}`,
  `${GUIDE}:not(${CLOSED})>:not(${GUIDE}){pointer-events:auto}`,
  `${CLOSED} ${GUIDE}>:not(${GUIDE}){pointer-events:none}`,
].join('');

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
  /** Where the pointer was last seen to rest: each move, and the first hover when no move is known. */
  let last: Point | undefined;
  let enterTaken = false;

  const show = (next: boolean) => {
    if (next === pointing) return;
    pointing = next;
    if (root) root.dataset.webosPointer = next ? 'on' : 'off';
  };
  const positionOf = (event: MouseEvent): Point => ({x: event.clientX, y: event.clientY});
  /** Whether `point` is somewhere new: never true before a first position is known. */
  const isNew = (point: Point): boolean => last !== undefined && (last.x !== point.x || last.y !== point.y);
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const keydown = (event: KeyboardEvent) => {
    const code = event.keyCode || event.which;
    if (code === CURSOR_SHOWN || code === CURSOR_HIDDEN) { show(code === CURSOR_SHOWN); swallow(event); return; }
    if (code === ENTER) {
      enterTaken = pointing && !isTextField(event.target);
      if (enterTaken) swallow(event);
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
  const mousemove = (event: MouseEvent) => {
    const point = positionOf(event);
    const moved = isNew(point);
    last = point;
    if (moved) show(true);
  };
  const mouseover = (event: MouseEvent) => {
    const point = positionOf(event);
    const entered = pointing && isNew(point);
    if (!last) last = point;
    if (!entered) event.stopImmediatePropagation();
  };
  const blur = () => { enterTaken = false; };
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
  target.addEventListener('blur', blur);
  target.document?.addEventListener('cursorStateChange', cursor);
  return Object.freeze({
    pointing: () => pointing,
    stop: () => {
      target.removeEventListener('keydown', keydown, capture);
      target.removeEventListener('keyup', keyup, capture);
      target.removeEventListener('mousemove', mousemove, capture);
      target.removeEventListener('mouseover', mouseover, capture);
      target.removeEventListener('blur', blur);
      target.document?.removeEventListener('cursorStateChange', cursor);
      style?.remove();
    },
  });
}
