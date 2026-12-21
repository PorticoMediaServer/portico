/**
 * The Xbox controller as Portico's remote, read through the W3C Gamepad API.
 *
 * The shared core's reader (`apps/tv-web/src/input/gamepad.ts`) turns a controller into remote key
 * presses with a held direction repeating as a remote's does. This module puts three things in
 * front of it that a console needs and a generic browser can do without:
 *
 * - **One controller at a time.** A console often has several controllers connected (a second
 *   player's, one left on the sofa). The first controller with a button or the stick in use is the
 *   remote; the others are ignored until it is idle, so two controllers never fight over focus.
 * - **A stick that feels like a D-pad.** The left stick has a round dead zone (a resting stick
 *   drifts), presses one direction only once it is pushed well along one axis, and keeps that
 *   direction until it comes most of the way back. Without that hysteresis a stick held near a
 *   diagonal, or near the press point, flickers between directions and focus jumps about.
 * - **Typing stays the keyboard's.** When a text field has focus, the console's on-screen keyboard
 *   is up and is driven by the same controller: A types the highlighted letter and the D-pad moves
 *   across the keys. Those presses must not also move focus or press controls behind the keyboard,
 *   so only B is used, to end typing (the same `STOP_TYPING_EVENT` a remote's Back sends,
 *   `apps/tv-web/src/input/keyboard.ts`); the shared field then takes focus back, and the next B
 *   goes back as usual. A key that went down while typing stays out of the remote until released.
 *
 * Every remote key the controller sends is delivered through `emit` as a down and an up, which is
 * the adapter's `subscribePlatformKeys` contract.
 */
import {createGamepadReader, type GamepadButtonMap, type GamepadSink} from '../../tv-web/src/input/gamepad';
import {STOP_TYPING_EVENT} from '../../tv-web/src/input/keyboard';
import type {Direction, RemoteKey} from '../../tv-web/src/input/keymap';

/**
 * The Xbox controller's buttons (W3C "standard" mapping indices) as remote keys:
 *
 * | Button | Index | Key | What it does |
 * | --- | --- | --- | --- |
 * | A | 0 | `select` | OK; held, the focused control's long press (a card's menu) |
 * | B | 1 | `back` | Back, ending typing first |
 * | X | 2 | `options` | The focused control's menu |
 * | Y | 3 | `info` | Information (reserved for the screens' info and search actions) |
 * | LB, RB | 4, 5 | `previous`, `next` | Previous and next chapter or episode in the player |
 * | LT, RT | 6, 7 | `rewind`, `fastForward` | Skip back and forward; held, keeps skipping |
 * | View | 8 | `options` | The menu, as X |
 * | Menu | 9 | `playPause` | Play and pause |
 * | D-pad | 12-15 | arrows | Move focus |
 */
export const xboxGamepadButtons: GamepadButtonMap = Object.freeze({
  0: 'select', 1: 'back', 2: 'options', 3: 'info',
  4: 'previous', 5: 'next', 6: 'rewind', 7: 'fastForward',
  8: 'options', 9: 'playPause',
  12: 'up', 13: 'down', 14: 'left', 15: 'right',
});

export type StickOptions = Readonly<{
  /** Below this distance from the centre the stick is at rest. */
  deadzone: number;
  /** How far along its stronger axis the stick must go to press a direction. */
  engage: number;
  /** How far back along that axis it must come before the direction is let go. */
  release: number;
}>;

export const DEFAULT_STICK: StickOptions = Object.freeze({deadzone: 0.25, engage: 0.6, release: 0.35});

export type XboxGamepadOptions = Readonly<{
  buttons?: GamepadButtonMap;
  stick?: Partial<StickOptions>;
  /** A held direction, or a held trigger, first repeats after this long… */
  repeatDelayMs?: number;
  /** …and then this often. */
  repeatIntervalMs?: number;
}>;

/** The stick's engaged direction: the axis it was pushed along and which way. */
export type StickState = {axis: 'x' | 'y' | undefined; sign: 1 | -1};

const finite = (value: number | undefined): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0);
const directionOf = (state: StickState): Direction | undefined =>
  state.axis === 'x' ? (state.sign > 0 ? 'right' : 'left') : state.axis === 'y' ? (state.sign > 0 ? 'down' : 'up') : undefined;

/**
 * The left stick as at most one direction. Updates `state` (the engaged direction) and answers the
 * direction pressed now, or undefined at rest. Up is negative y, as the Gamepad API reports it.
 */
export function stickDirection(x: number, y: number, state: StickState, options: StickOptions = DEFAULT_STICK): Direction | undefined {
  const dx = finite(x), dy = finite(y);
  if (Math.hypot(dx, dy) < options.deadzone) {
    state.axis = undefined;
    return undefined;
  }
  if (state.axis) {
    const along = state.axis === 'x' ? dx : dy;
    if (along * state.sign >= options.release) return directionOf(state);
    state.axis = undefined;
  }
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const value = horizontal ? dx : dy;
  if (Math.abs(value) < options.engage) return undefined;
  state.axis = horizontal ? 'x' : 'y';
  state.sign = value > 0 ? 1 : -1;
  return directionOf(state);
}

/** A controller as `navigator.getGamepads()` lists it (only what is read here). */
export type PadLike = Readonly<{
  index: number;
  connected?: boolean;
  buttons: ReadonlyArray<Readonly<{pressed?: boolean; value?: number}> | undefined>;
  axes: ReadonlyArray<number>;
}>;

const stickAxes: Readonly<Record<Direction, readonly [number, number]>> = {left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1]};

/**
 * Reads controllers into `sink`, one frame per `read(pads, now)`. The installed loop is
 * `installXboxGamepad`; this part is pure, for the tests.
 */
export function createXboxGamepadReader(sink: GamepadSink, options: XboxGamepadOptions = {}) {
  const buttons = options.buttons ?? xboxGamepadButtons;
  const stick: StickOptions = {...DEFAULT_STICK, ...options.stick};
  const state: StickState = {axis: undefined, sign: 1};
  // The core reader does the presses, releases and repeats; it is handed one controller, with its
  // stick already reduced to a single full deflection or none.
  const keys = createGamepadReader(sink, {buttons, stickThreshold: 0.5, repeatDelayMs: options.repeatDelayMs, repeatIntervalMs: options.repeatIntervalMs});
  let active: number | undefined;
  // After a release (the page lost focus or was hidden), buttons still held are not pressed again:
  // reading resumes once no controller is in use.
  let waitForIdle = false;

  // A stick counts only once it is far enough along an axis to press a direction. A worn stick
  // that rests off centre, inside that point, must not keep its controller the remote and lock
  // out the others.
  const inUse = (pad: PadLike): boolean =>
    pad.buttons.some((button, index) => buttons[index] !== undefined && (button?.pressed === true || (button?.value ?? 0) > 0.5))
    || Math.max(Math.abs(finite(pad.axes[0])), Math.abs(finite(pad.axes[1]))) >= stick.engage;

  /** The controller that is the remote this frame, if any. */
  const choose = (pads: ReadonlyArray<PadLike | null | undefined>): PadLike | undefined => {
    const connected = pads.filter((pad): pad is PadLike => !!pad && pad.connected !== false);
    const current = connected.find(pad => pad.index === active);
    if (current && (keys.holding > 0 || inUse(current))) return current;
    const next = connected.find(inUse);
    if (next) {
      if (next.index !== active) state.axis = undefined;
      active = next.index;
      return next;
    }
    if (current) return current;
    active = undefined;
    return undefined;
  };

  return {
    read(pads: ReadonlyArray<PadLike | null | undefined>, now: number): void {
      if (waitForIdle) {
        if (pads.some(pad => !!pad && pad.connected !== false && inUse(pad))) return;
        waitForIdle = false;
      }
      const pad = choose(pads);
      if (!pad) {
        state.axis = undefined;
        keys.read([], now);
        return;
      }
      const direction = stickDirection(pad.axes[0] ?? 0, pad.axes[1] ?? 0, state, stick);
      const axes = direction ? stickAxes[direction] : [0, 0];
      const buttonsNow = pad.buttons.map(button => ({pressed: button?.pressed === true, value: button?.value ?? 0}));
      keys.read([{index: pad.index, connected: true, buttons: buttonsNow, axes}], now);
    },
    /**
     * Lets go of everything (the page lost focus or was hidden). Buttons still held then are
     * ignored until every controller is idle, so nothing is pressed a second time on return.
     */
    release(): void {
      state.axis = undefined;
      active = undefined;
      keys.release();
      waitForIdle = true;
    },
    get holding(): number { return keys.holding; },
    /** The index of the controller that is the remote, if one is. */
    get activeIndex(): number | undefined { return active; },
  };
}

/** Where a text field is being typed into, and how typing in it ends. */
export type TypingHost = Readonly<{
  /** The text field being typed into, if any. */
  field(): EventTarget | undefined;
  /** Ends typing in `field`; the shared field takes focus back. */
  stopTyping(field: EventTarget): void;
}>;

/**
 * The remote's keys, except while someone types: then only B is used, to end typing, and every
 * press that began while typing is kept from the remote until it is released.
 */
export function guardTyping(emit: (key: RemoteKey, phase: 'down' | 'up') => void, host: TypingHost): GamepadSink {
  const kept = new Set<RemoteKey>();
  return {
    down(key, repeat = false) {
      const field = host.field();
      if (field) {
        kept.add(key);
        if (key === 'back' && !repeat) host.stopTyping(field);
        return;
      }
      if (kept.has(key)) return;
      emit(key, 'down');
    },
    up(key) {
      if (kept.delete(key)) return;
      emit(key, 'up');
    },
  };
}

/** The page's text field being typed into, as `keyboard.ts` decides it, and its way out of typing. */
export function browserTypingHost(): TypingHost {
  return {
    field() {
      const element = document.activeElement;
      const field = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element : undefined;
      return field && !field.readOnly && !field.disabled ? field : undefined;
    },
    stopTyping(field) {
      field.dispatchEvent(new CustomEvent(STOP_TYPING_EVENT));
    },
  };
}

/**
 * Whether a key event is the controller arriving as keys (a host that keeps the engine's
 * gamepad-as-keyboard mode on: codes 195-218, `Gamepad…` key names).
 */
export function isControllerKeyEvent(event: Readonly<{keyCode?: number; key?: string}>): boolean {
  const code = event.keyCode ?? 0;
  return (code >= 195 && code <= 218) || (event.key ?? '').startsWith('Gamepad');
}

/**
 * Reads the controllers once a frame while any is connected or a key is held, and starts again
 * when one connects. If the controller also arrives as key events, the keymap already has it and
 * this reader stops, so no press is delivered twice. Answers a function that stops reading.
 */
export function installXboxGamepad(emit: (key: RemoteKey, phase: 'down' | 'up') => void, options: XboxGamepadOptions = {}, typing: TypingHost = browserTypingHost()): () => void {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return () => {};
  const reader = createXboxGamepadReader(guardTyping(emit, typing), options);
  let frame: number | undefined, stopped = false;
  const pads = (): ReadonlyArray<PadLike | null> => {
    try { return Array.from(navigator.getGamepads()); } catch { return []; }
  };
  const tick = () => {
    frame = undefined;
    if (stopped) return;
    const listed = pads();
    reader.read(listed, performance.now());
    if (listed.some(pad => pad?.connected) || reader.holding) frame = requestAnimationFrame(tick);
  };
  const begin = () => { if (frame === undefined && !stopped) frame = requestAnimationFrame(tick); };
  const asKeys = (event: KeyboardEvent) => { if (isControllerKeyEvent(event)) stop(); };
  // The Guide and other system overlays take focus from the page without hiding it: a button held
  // as one opens must not stay pressed, or repeat, behind it. Only the window's own blur counts.
  const away = (event: Event) => {
    if (event.type === 'blur' ? event.target === window : document.visibilityState === 'hidden') reader.release();
  };
  window.addEventListener('gamepadconnected', begin);
  window.addEventListener('keydown', asKeys, true);
  window.addEventListener('blur', away);
  document.addEventListener('visibilitychange', away);
  // A controller the engine lists already (connected before the page loaded) may raise no
  // connected event, so read once now; reading goes on only while one is listed or a key is held.
  begin();
  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    reader.release();
    window.removeEventListener('gamepadconnected', begin);
    window.removeEventListener('keydown', asKeys, true);
    window.removeEventListener('blur', away);
    document.removeEventListener('visibilitychange', away);
  }
  return stop;
}
