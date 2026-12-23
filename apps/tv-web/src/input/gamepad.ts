/**
 * A game controller as the remote, through the W3C Gamepad API (Xbox, and any TV or browser with
 * a controller attached). The API has no events for buttons, so connected controllers are read
 * once a frame while any is connected, and each change is handed to the remote dispatcher
 * (`remote.ts`) as a key going down or up. Directions repeat while held, as a remote's do: after
 * `repeatDelayMs`, every `repeatIntervalMs`.
 *
 * The D-pad and the left stick both give directions; the stick counts once it is pushed past
 * `stickThreshold` along its stronger axis, so a diagonal never moves focus twice.
 */
import {isDirection, type RemoteKey} from './keymap';

/** Buttons by their index in the W3C "standard" mapping. */
export type GamepadButtonMap = Readonly<Partial<Record<number, RemoteKey>>>;

export type GamepadOptions = Readonly<{
  buttons?: GamepadButtonMap;
  stickThreshold?: number;
  repeatDelayMs?: number;
  repeatIntervalMs?: number;
}>;

/**
 * The standard mapping as a TV remote: A is OK, B is Back, X play/pause, Y and Menu (≡) the
 * options key, View (⧉) info, the shoulders previous and next, the triggers rewind and
 * fast-forward, and the D-pad the arrows.
 */
export const standardGamepadButtons: GamepadButtonMap = Object.freeze({
  0: 'select', 1: 'back', 2: 'playPause', 3: 'options',
  4: 'previous', 5: 'next', 6: 'rewind', 7: 'fastForward',
  8: 'info', 9: 'options',
  12: 'up', 13: 'down', 14: 'left', 15: 'right',
});

type PadLike = Readonly<{
  index: number;
  connected?: boolean;
  buttons: ReadonlyArray<Readonly<{pressed?: boolean; value?: number}>>;
  axes: ReadonlyArray<number>;
}>;

export type GamepadSink = Readonly<{down(key: RemoteKey, repeat?: boolean): unknown; up(key: RemoteKey): unknown}>;

type Held = {since: number; repeatedAt: number};

/** Reads controllers into `sink`. `read(now)` is one frame; the browser loop is `installGamepadInput`. */
export function createGamepadReader(sink: GamepadSink, options: GamepadOptions = {}) {
  const buttons = options.buttons ?? standardGamepadButtons;
  const threshold = options.stickThreshold ?? 0.5;
  const delay = options.repeatDelayMs ?? 400, interval = options.repeatIntervalMs ?? 110;
  const held = new Map<RemoteKey, Held>();

  const active = (pads: ReadonlyArray<PadLike | null | undefined>): Set<RemoteKey> => {
    const keys = new Set<RemoteKey>();
    for (const pad of pads) {
      if (!pad || pad.connected === false) continue;
      pad.buttons.forEach((button, index) => {
        const key = buttons[index];
        if (key && (button.pressed === true || (button.value ?? 0) > 0.5)) keys.add(key);
      });
      const x = pad.axes[0] ?? 0, y = pad.axes[1] ?? 0;
      if (Math.max(Math.abs(x), Math.abs(y)) >= threshold) {
        if (Math.abs(x) >= Math.abs(y)) keys.add(x > 0 ? 'right' : 'left');
        else keys.add(y > 0 ? 'down' : 'up');
      }
    }
    return keys;
  };

  return {
    read(pads: ReadonlyArray<PadLike | null | undefined>, now: number): void {
      const keys = active(pads);
      for (const [key] of held) {
        if (keys.has(key)) continue;
        held.delete(key);
        sink.up(key);
      }
      for (const key of keys) {
        const state = held.get(key);
        if (!state) {
          held.set(key, {since: now, repeatedAt: now});
          sink.down(key);
          continue;
        }
        if (!(isDirection(key) || key === 'rewind' || key === 'fastForward')) continue;
        if (now - state.since >= delay && now - state.repeatedAt >= interval) {
          state.repeatedAt = now;
          sink.down(key, true);
        }
      }
    },
    /** Releases everything (the controller went away, the app went to the background). */
    release(): void {
      for (const key of held.keys()) sink.up(key);
      held.clear();
    },
    get holding(): number { return held.size; },
  };
}

/** Codes a host sends when it already turns the controller into key events (`keymap.ts`, Xbox). */
const KEYBOARD_GAMEPAD_CODES = {from: 195, to: 218};

/**
 * Reads connected controllers once a frame while any is connected. A host that already delivers
 * the controller as key events (195-218) is left to the keymap: the first such key stops this
 * reader, so no press arrives twice.
 */
export function installGamepadInput(sink: GamepadSink, options: GamepadOptions = {}): () => void {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return () => {};
  const reader = createGamepadReader(sink, options);
  let frame: number | undefined, stopped = false;
  const pads = (): ReadonlyArray<Gamepad | null> => {
    try { return Array.from(navigator.getGamepads()); } catch { return []; }
  };
  const tick = () => {
    frame = undefined;
    if (stopped) return;
    const connected = pads();
    reader.read(connected, performance.now());
    if (connected.some(pad => pad?.connected) || reader.holding) frame = requestAnimationFrame(tick);
  };
  const begin = () => { if (frame === undefined && !stopped) frame = requestAnimationFrame(tick); };
  const keyboardController = (event: KeyboardEvent) => {
    if (event.keyCode >= KEYBOARD_GAMEPAD_CODES.from && event.keyCode <= KEYBOARD_GAMEPAD_CODES.to) stop();
  };
  const away = () => { if (document.visibilityState === 'hidden') reader.release(); };
  window.addEventListener('gamepadconnected', begin);
  window.addEventListener('keydown', keyboardController, true);
  document.addEventListener('visibilitychange', away);
  // Some engines list a controller only after its first press, without the connected event.
  begin();
  function stop() {
    if (stopped) return;
    stopped = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    reader.release();
    window.removeEventListener('gamepadconnected', begin);
    window.removeEventListener('keydown', keyboardController, true);
    document.removeEventListener('visibilitychange', away);
  }
  return stop;
}
