/**
 * One thing plays at a time. The app's player and the sound this computer makes outside it (a
 * downloaded song or film the desktop app plays itself) each hold a seat; whoever starts pauses
 * the others, and nothing resumes by itself.
 */
const seats = new Set<() => void>();

export type PlaybackTurns = Readonly<{take(): void; leave(): void}>;

/** `pause` is called when something else starts. */
export function joinPlaybackTurns(pause: () => void): PlaybackTurns {
  seats.add(pause);
  return Object.freeze({
    take() {
      for (const other of [...seats]) {
        if (other === pause) continue;
        try { other(); } catch { /* A seat that is being retired has nothing left to pause. */ }
      }
    },
    leave() { seats.delete(pause); },
  });
}
