import * as Vega from '@amazon-devices/react-native-kepler';

/**
 * What the rest of the app needs to know while a field is being typed into.
 *
 * The system keyboard is a window of its own, kept up by the focus of the field's input. Two
 * things in the app would take that focus away, and with it the keyboard:
 *
 * - A control that asks for focus as it appears (search results arriving under the keyboard).
 *   Such a request is held here until typing ends, and the last one made is where focus then
 *   goes; with none, focus goes back to the field. (On tvOS the keyboard is presented over the
 *   app, and requests beneath it wait in the same way.)
 * - Back, which closes the keyboard. The system also sends that press to the app (as a remote
 *   event and as a hardware Back), sometimes after the keyboard has reported itself closed. It
 *   was the keyboard's press, not the screen's: both are kept from the screen while a field is
 *   being typed into and for a moment after.
 */
type Control = {node(): unknown; live: boolean};

const BACK_GUARD_MS = 500;
let typing = 0, until = 0, guard: {remove(): void} | undefined, guardTimer: ReturnType<typeof setTimeout> | undefined;
let preferred: Control | null = null;
const afterwards = new Set<() => void>();

export const isTyping = (): boolean => typing > 0;
export const keyboardHasBack = (): boolean => typing > 0 || Date.now() < until;

export function typingStarted(): void {
  if (guardTimer) { clearTimeout(guardTimer); guardTimer = undefined; }
  if (typing === 0) preferred = null;
  typing++;
  // Registered last, so asked first; registered again each time to stay that way.
  guard?.remove();
  guard = Vega.BackHandler.addEventListener('hardwareBackPress', keyboardHasBack);
}

export function typingEnded(): void {
  typing = Math.max(0, typing - 1);
  until = Date.now() + BACK_GUARD_MS;
  if (typing === 0) {
    if (guardTimer) clearTimeout(guardTimer);
    guardTimer = setTimeout(() => {
      guardTimer = undefined;
      if (typing === 0 && Date.now() >= until) {
        guard?.remove();
        guard = undefined;
        preferred = null;
        const waiting = [...afterwards];
        afterwards.clear();
        for (const run of waiting) run();
      }
    }, BACK_GUARD_MS + 10);
  }
}

/** Runs once when the keyboard has neither focus nor Back any more. For a decision that was put off
 * while `keyboardHasBack()`: nothing else happens at that moment to have it made again. */
export function afterTyping(run: () => void): void {
  afterwards.add(run);
}

/** A control asked for focus while the keyboard was up. */
export function preferAfterTyping(control: Control): void {
  preferred = control;
}

/** The control that last asked, if it is still there. Asked once. */
export function takePreferred<C extends Control>(): C | null {
  const control = preferred;
  preferred = null;
  return control?.live ? (control as C) : null;
}
