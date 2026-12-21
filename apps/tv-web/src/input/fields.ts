/**
 * A text field keeps its own keys while someone types into it, whatever the remote arrived as: a key
 * event, a game controller (`gamepad.ts`) or a platform's own key API. Every source reaches the
 * remote dispatcher (`remote.ts`) through this gate.
 *
 * On a TV the shared field (`kit/controls/TVTextField.tsx`) is a button; OK on it mounts a real input
 * that takes focus, which is what opens the set's on-screen keyboard. While that input has focus:
 *
 * - Left and Right move the caret, and Backspace, Delete and Space edit the text. A key event the
 *   browser edits with itself (an arrow, Backspace, by code or by name) is left to it; a controller's
 *   Left or Right (the Xbox controller's codes 205, 206, 213 and 214, or the Gamepad API) moves the
 *   caret here, since the browser does nothing with them.
 * - OK submits the field. Enter is left to the field (react-native-web submits on it); any other OK
 *   (a controller's A, code 195) is given to the field as Enter.
 * - Back, Up and Down end typing instead of leaving the screen: the field is sent `STOP_TYPING_EVENT`
 *   (`shims/components.tsx` blurs it) and the shared field returns focus to itself.
 *
 * A read-only or disabled field is an ordinary control, except that OK on it is still the field's own.
 * A key that went down to the remote also comes up there, wherever focus has gone in between, and a
 * key the field took keeps its repeats and its release, even when it ended typing and the field is
 * gone: a held Back never goes on to leave the screen.
 */
import {TEXT_EDITING_CODES, type RemoteKey} from './keymap';
import type {Remote} from './remote';

/** Sent to a field to end typing (Back while its keyboard is up). */
export const STOP_TYPING_EVENT = 'portico-stop-typing';

/** What a key event says about itself; a controller or platform key brings none. */
export type KeyFacts = Readonly<{keyCode?: number; which?: number; key?: string}>;
type Field = HTMLInputElement | HTMLTextAreaElement;

export const isField = (target: unknown): target is Field =>
  typeof HTMLInputElement !== 'undefined' && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);
const isTyping = (target: unknown): target is Field => isField(target) && !target.readOnly && !target.disabled;

/** Key names a browser edits text with itself (an engine may send a name with no code). */
const EDITING_NAMES: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'Backspace', 'Delete', ' ', 'Spacebar']);
const ENTER = 13;
const codeOf = (event: KeyFacts) => event.keyCode || event.which || 0;
const editsNatively = (event: KeyFacts) => TEXT_EDITING_CODES.has(codeOf(event)) || EDITING_NAMES.has(event.key ?? '');
const submitsNatively = (event: KeyFacts) => codeOf(event) === ENTER || event.key === 'Enter';

export type FieldAction = 'edit' | 'submit' | 'stop-typing';

/** What the focused `target` does with `key` (with the key event, when it came as one), or undefined when the remote has it. */
export function fieldAction(target: unknown, key: RemoteKey, event?: KeyFacts): FieldAction | undefined {
  if (!isField(target)) return undefined;
  if (key === 'select') return 'submit';
  if (!isTyping(target)) return undefined;
  if (key === 'left' || key === 'right' || (event && editsNatively(event))) return 'edit';
  if (key === 'back' || key === 'up' || key === 'down') return 'stop-typing';
  return undefined;
}

/** Moves the caret one character, or to the near end of a selection, as an arrow key does. */
function moveCaret(field: Field, key: 'left' | 'right'): void {
  const start = field.selectionStart ?? 0, end = field.selectionEnd ?? start;
  const at = start !== end ? (key === 'left' ? start : end) : key === 'left' ? Math.max(0, start - 1) : Math.min(field.value.length, end + 1);
  try { field.setSelectionRange(at, at); } catch { /* a field with no caret (email, number) */ }
}

/** What became of a key: left to the browser's own handling, used here or by the remote, or unused. */
export type KeyOutcome = 'native' | 'used' | 'unused';

export type FieldGate = Readonly<{
  down(key: RemoteKey, repeat?: boolean, event?: KeyFacts): KeyOutcome;
  up(key: RemoteKey, event?: KeyFacts): KeyOutcome;
  reset(): void;
  /** The gate as a remote, for sources that are not key events (a controller, a platform's key API). */
  remote: Remote;
}>;

/** Puts the focused text field (`focused()`) in front of `remote`. */
export function createFieldGate(remote: Remote, focused: () => unknown): FieldGate {
  /** Keys whose press went to the remote: their release does too. */
  const routed = new Set<RemoteKey>();
  /** Keys whose press the field took: their repeats and release stay the field's, wherever focus went. */
  const claimed = new Set<RemoteKey>();
  /** While the gate gives a field its Enter (`submit`): those events are the field's own. */
  let giving = false;
  const native = (action: FieldAction, event?: KeyFacts) =>
    !!event && (action === 'edit' ? editsNatively(event) : action === 'submit' && submitsNatively(event));

  /** Submits as Enter does: react-native-web's field submits from its key handler. */
  const submit = (field: Field) => {
    const init = {key: 'Enter', code: 'Enter', keyCode: ENTER, which: ENTER, bubbles: true, cancelable: true};
    giving = true;
    try {
      field.dispatchEvent(new KeyboardEvent('keydown', init));
      field.dispatchEvent(new KeyboardEvent('keyup', init));
    } finally {
      giving = false;
    }
  };

  const down = (key: RemoteKey, repeat = false, event?: KeyFacts): KeyOutcome => {
    if (giving) return 'native';
    const field = focused();
    const action = routed.has(key) ? undefined : fieldAction(field, key, event);
    if (!action) {
      // The field that took this key has gone (typing ended): the rest of the press is still its.
      if (claimed.has(key)) return 'used';
      if (!remote.down(key, repeat)) return 'unused';
      routed.add(key);
      return 'used';
    }
    claimed.add(key);
    if (native(action, event)) return 'native';
    const target = field as Field;
    if (action === 'edit') {
      if (key === 'left' || key === 'right') moveCaret(target, key);
    } else if (!repeat) {
      if (action === 'submit') submit(target);
      else target.dispatchEvent(new CustomEvent(STOP_TYPING_EVENT));
    }
    return 'used';
  };

  const up = (key: RemoteKey, event?: KeyFacts): KeyOutcome => {
    if (giving) return 'native';
    if (routed.delete(key)) return remote.up(key) ? 'used' : 'unused';
    const action = fieldAction(focused(), key, event);
    if (claimed.delete(key)) return action && native(action, event) ? 'native' : 'used';
    if (!action) return remote.up(key) ? 'used' : 'unused';
    return native(action, event) ? 'native' : 'used';
  };

  const reset = () => {
    routed.clear();
    claimed.clear();
    remote.reset();
  };

  return Object.freeze({down, up, reset, remote: Object.freeze({
    down: (key: RemoteKey, repeat?: boolean) => down(key, repeat) !== 'unused',
    up: (key: RemoteKey) => up(key) !== 'unused',
    reset,
  })});
}
