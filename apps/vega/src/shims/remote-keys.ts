/**
 * What the viewer last did with the remote, for the decisions that depend on it.
 *
 * Volta moves focus on its own as well as for the viewer: it picks a control when the focused one
 * goes away, and a guide sends focus on when a screen is uncovered. A focus event looks the same
 * either way, so the only thing that tells the viewer's own move apart is a press of the remote.
 *
 * `MenuKey` reports every press here, from a listener that is there for as long as the app is.
 */
type RawKey = {eventType?: string; eventKeyAction?: number};

const DIRECTIONS = new Set(['up', 'down', 'left', 'right']);
let presses = 0, moves = 0, backAt = -Infinity;

/** A press counts once, as the key goes down. An event that does not say which way it went is a whole press. */
export function noteRemoteKey(raw: RawKey | null | undefined, keyboardHasBack: boolean, now = Date.now()): void {
  if (typeof raw?.eventType !== 'string' || raw.eventKeyAction === 1) return;
  presses++;
  if (DIRECTIONS.has(raw.eventType)) moves++;
  // Back that closes the keyboard leaves the screen as it was.
  if (raw.eventType === 'back' && !keyboardHasBack) backAt = now;
}

/** How many times any key was pressed. Two equal answers: the viewer has done nothing in between. */
export const remotePresses = (): number => presses;
/** How many times a direction was pressed. */
export const remoteMoves = (): number => moves;
/** When Back was last pressed for a screen, as `Date.now()`. */
export const lastBackAt = (): number => backAt;

/** Forgets every press (for deterministic unit tests). */
export function resetRemoteKeys(): void {
  presses = 0;
  moves = 0;
  backAt = -Infinity;
}
