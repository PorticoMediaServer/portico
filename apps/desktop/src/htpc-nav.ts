import {releaseQuietly} from '../../../packages/client-core/src/cleanup.ts';
import {systemScheduler, wait, type Scheduler} from '../../../packages/client-core/src/timer.ts';
import {
  ALLOWED_PASSTHROUGH_CODECS,
  type DesktopHtpcController,
  type HtpcSnapshot,
  type PassthroughCodec,
} from './htpc.ts';
import {isDomPlaybackActive} from './updater.ts';

export type SpatialDirection = 'up' | 'down' | 'left' | 'right';

export type SpatialRect = Readonly<{
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}>;

export type SpatialCandidate<T = HTMLElement> = Readonly<{
  element: T;
  rect: SpatialRect;
}>;

export type GamepadAction =
  | SpatialDirection
  | 'activate'
  | 'back'
  | 'play-pause'
  | 'seek-backward'
  | 'seek-forward'
  | 'toggle-menu';

export type GamepadButtonLike = Readonly<{
  pressed: boolean;
  value?: number;
}>;

export type GamepadLike = Readonly<{
  connected?: boolean;
  axes: readonly number[];
  buttons: readonly GamepadButtonLike[];
}>;

export type PlaybackActions = Readonly<{
  isPlaybackActive?: () => boolean;
  togglePlayPause?: () => boolean;
  seekByMs?: (deltaMs: number) => boolean;
}>;

export type HtpcRuntimeOptions = Readonly<{
  doc?: Document;
  win?: Window;
  scheduler?: Scheduler;
  cursorIdleMs?: number;
  playback?: PlaybackActions;
  onBack?: () => void;
  subscribeNavigation?: (listener: () => void) => () => void;
}>;

export const GAMEPAD_DEADZONE = 0.5;
export const GAMEPAD_INITIAL_REPEAT_MS = 400;
export const GAMEPAD_REPEAT_RATE_MS = 140;
export const DEFAULT_CURSOR_IDLE_MS = 3000;
export const GAMEPAD_SEEK_STEP_MS = 10_000;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]:not([aria-disabled="true"])',
  '[role="tab"]:not([aria-disabled="true"])',
  '[role="menuitem"]:not([aria-disabled="true"])',
  '[role="option"]:not([aria-disabled="true"])',
  'summary',
].join(', ');

const NON_TEXT_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'checkbox', 'radio']);

const CODEC_LABELS: Readonly<Record<PassthroughCodec, string>> = Object.freeze({
  ac3: 'AC3',
  eac3: 'E-AC3',
  dts: 'DTS',
  'dts-hd': 'DTS-HD',
  truehd: 'TrueHD',
});

/**
 * Returns true when `el` is a text/value input control where Arrow keys, Enter, or Backspace belong
 * to text editing and must never be intercepted by 10-foot navigation.
 */
export function isTextInputElement(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false;
  const node = el as {
    tagName?: unknown;
    type?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  if (node.isContentEditable === true) return true;
  const editableAttr = typeof node.getAttribute === 'function' ? node.getAttribute('contenteditable') : null;
  if (editableAttr !== null && editableAttr.toLowerCase() !== 'false') return true;
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const rawType = typeof node.type === 'string' ? node.type : node.getAttribute?.('type') ?? 'text';
    return !NON_TEXT_INPUT_TYPES.has(rawType.trim().toLowerCase());
  }
  return false;
}

/**
 * Selects the nearest visible focusable candidate in `direction` from `current` using overlap-aware
 * geometric scoring. Candidates aligned along the perpendicular band win over off-axis diagonals.
 */
export function findNextSpatialTarget<T>(
  current: SpatialRect,
  candidates: readonly SpatialCandidate<T>[],
  direction: SpatialDirection,
  currentElement?: T,
): T | null {
  const curCx = (current.left + current.right) / 2;
  const curCy = (current.top + current.bottom) / 2;

  let bestAligned: {element: T; score: number} | null = null;
  let bestFallback: {element: T; score: number} | null = null;

  for (const candidate of candidates) {
    if (currentElement !== undefined && candidate.element === currentElement) continue;
    const rect = candidate.rect;
    if (rect.width <= 0 || rect.height <= 0) continue;

    const cx = (rect.left + rect.right) / 2;
    const cy = (rect.top + rect.bottom) / 2;

    let primaryDist: number;
    let primaryGap: number;
    let overlap: number;
    let perpGap: number;
    let perpCenter: number;

    switch (direction) {
      case 'up':
        if (cy >= curCy - 1 || rect.top >= current.top - 1) continue;
        primaryDist = curCy - cy;
        primaryGap = Math.max(0, current.top - rect.bottom);
        overlap = Math.min(current.right, rect.right) - Math.max(current.left, rect.left);
        perpGap = overlap > 0 ? 0 : Math.max(0, rect.left - current.right, current.left - rect.right);
        perpCenter = Math.abs(cx - curCx);
        break;
      case 'down':
        if (cy <= curCy + 1 || rect.bottom <= current.bottom + 1) continue;
        primaryDist = cy - curCy;
        primaryGap = Math.max(0, rect.top - current.bottom);
        overlap = Math.min(current.right, rect.right) - Math.max(current.left, rect.left);
        perpGap = overlap > 0 ? 0 : Math.max(0, rect.left - current.right, current.left - rect.right);
        perpCenter = Math.abs(cx - curCx);
        break;
      case 'left':
        if (cx >= curCx - 1 || rect.left >= current.left - 1) continue;
        primaryDist = curCx - cx;
        primaryGap = Math.max(0, current.left - rect.right);
        overlap = Math.min(current.bottom, rect.bottom) - Math.max(current.top, rect.top);
        perpGap = overlap > 0 ? 0 : Math.max(0, rect.top - current.bottom, current.top - rect.bottom);
        perpCenter = Math.abs(cy - curCy);
        break;
      case 'right':
        if (cx <= curCx + 1 || rect.right <= current.right + 1) continue;
        primaryDist = cx - curCx;
        primaryGap = Math.max(0, rect.left - current.right);
        overlap = Math.min(current.bottom, rect.bottom) - Math.max(current.top, rect.top);
        perpGap = overlap > 0 ? 0 : Math.max(0, rect.top - current.bottom, current.top - rect.bottom);
        perpCenter = Math.abs(cy - curCy);
        break;
    }

    if (overlap > 0) {
      const score = primaryGap + primaryDist * 0.15 + perpCenter * 0.25;
      if (!bestAligned || score < bestAligned.score) {
        bestAligned = {element: candidate.element, score};
      }
    } else {
      const score = Math.hypot(primaryDist, perpGap * 2.5) + perpCenter * 0.25;
      if (!bestFallback || score < bestFallback.score) {
        bestFallback = {element: candidate.element, score};
      }
    }
  }

  return bestAligned?.element ?? bestFallback?.element ?? null;
}

/** Reads the dominant directional intent from a standard W3C gamepad (D-pad or Left Stick). */
export function readGamepadDirection(pad: GamepadLike, deadzone = GAMEPAD_DEADZONE): SpatialDirection | null {
  const pressed = (idx: number) => Boolean(pad.buttons[idx]?.pressed);
  if (pressed(12)) return 'up';
  if (pressed(13)) return 'down';
  if (pressed(14)) return 'left';
  if (pressed(15)) return 'right';

  const ax = typeof pad.axes[0] === 'number' && Number.isFinite(pad.axes[0]) ? pad.axes[0] : 0;
  const ay = typeof pad.axes[1] === 'number' && Number.isFinite(pad.axes[1]) ? pad.axes[1] : 0;
  const absX = Math.abs(ax);
  const absY = Math.abs(ay);
  if (absX < deadzone && absY < deadzone) return null;
  if (absX >= absY) {
    return ax < 0 ? 'left' : 'right';
  }
  return ay < 0 ? 'up' : 'down';
}

export type GamepadProcessor = Readonly<{
  step: (pads: readonly (GamepadLike | null | undefined)[], nowMs: number) => GamepadAction[];
  reset: () => void;
}>;

const BUTTON_ACTION_MAP: ReadonlyArray<readonly [number, GamepadAction]> = [
  [0, 'activate'],
  [1, 'back'],
  [2, 'play-pause'],
  [4, 'seek-backward'],
  [5, 'seek-forward'],
  [9, 'toggle-menu'],
];

/**
 * Stateful standard-gamepad frame processor with configurable analog deadzone, directional repeat
 * delay/rate, and edge-triggered face/shoulder/menu buttons.
 */
export function createGamepadProcessor(
  options: Readonly<{deadzone?: number; initialRepeatMs?: number; repeatRateMs?: number}> = {},
): GamepadProcessor {
  const deadzone = options.deadzone ?? GAMEPAD_DEADZONE;
  const initialRepeatMs = options.initialRepeatMs ?? GAMEPAD_INITIAL_REPEAT_MS;
  const repeatRateMs = options.repeatRateMs ?? GAMEPAD_REPEAT_RATE_MS;

  let heldDirection: SpatialDirection | null = null;
  let nextRepeatAt = 0;
  const prevButtons = new Map<number, boolean>();

  const reset = () => {
    heldDirection = null;
    nextRepeatAt = 0;
    prevButtons.clear();
  };

  const step = (pads: readonly (GamepadLike | null | undefined)[], nowMs: number): GamepadAction[] => {
    const actions: GamepadAction[] = [];
    const active = pads.filter((pad): pad is GamepadLike => Boolean(pad && pad.connected !== false));
    if (active.length === 0) {
      reset();
      return actions;
    }

    let direction: SpatialDirection | null = null;
    for (const pad of active) {
      const d = readGamepadDirection(pad, deadzone);
      if (d) {
        direction = d;
        break;
      }
    }

    if (direction === null) {
      heldDirection = null;
      nextRepeatAt = 0;
    } else if (direction !== heldDirection) {
      heldDirection = direction;
      nextRepeatAt = nowMs + initialRepeatMs;
      actions.push(direction);
    } else if (nowMs >= nextRepeatAt) {
      nextRepeatAt = nowMs + repeatRateMs;
      actions.push(direction);
    }

    for (const [buttonIndex, action] of BUTTON_ACTION_MAP) {
      const isPressed = active.some(pad => Boolean(pad.buttons[buttonIndex]?.pressed));
      const wasPressed = prevButtons.get(buttonIndex) ?? false;
      prevButtons.set(buttonIndex, isPressed);
      if (isPressed && !wasPressed) {
        actions.push(action);
      }
    }

    return actions;
  };

  return Object.freeze({step, reset});
}

function toSpatialRect(rect: DOMRect | SpatialRect): SpatialRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function isElementVisible(el: HTMLElement, win: Window | undefined): boolean {
  if (el.hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
      return false;
    }
  }
  if (typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function resolveFocusScope(doc: Document, menuDialog: HTMLElement | null): ParentNode {
  if (menuDialog) return menuDialog;
  if (typeof doc.querySelectorAll === 'function') {
    const modals = [...doc.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')];
    for (let i = modals.length - 1; i >= 0; i -= 1) {
      const modal = modals[i];
      if (modal && !modal.hidden) return modal;
    }
  }
  return doc.body;
}

function collectFocusableCandidates(scope: ParentNode, win: Window | undefined): SpatialCandidate<HTMLElement>[] {
  if (typeof scope.querySelectorAll !== 'function') return [];
  const nodes = scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const candidates: SpatialCandidate<HTMLElement>[] = [];
  for (const el of nodes) {
    if (!isElementVisible(el, win)) continue;
    candidates.push({element: el, rect: toSpatialRect(el.getBoundingClientRect())});
  }
  return candidates;
}

function focusElement(el: HTMLElement, doc: Document): void {
  const prev = doc.querySelector?.('[data-portico-htpc-focus="1"]');
  if (prev && prev !== el) prev.removeAttribute('data-portico-htpc-focus');
  el.setAttribute('data-portico-htpc-focus', '1');
  if (typeof el.focus === 'function') {
    try {
      el.focus({preventScroll: true});
    } catch {
      el.focus();
    }
  }
  if (typeof el.scrollIntoView === 'function') {
    try {
      el.scrollIntoView({behavior: 'smooth', block: 'nearest', inline: 'nearest'});
    } catch {
      el.scrollIntoView();
    }
  }
}

function activeDomMedia(doc: Document): HTMLMediaElement | null {
  if (typeof doc.querySelectorAll !== 'function') return null;
  const elements = [...doc.querySelectorAll<HTMLMediaElement>('video, audio')];
  return elements.find(el => !el.ended && el.readyState > 0) ?? elements[0] ?? null;
}

function switchTab(doc: Document, delta: -1 | 1): boolean {
  if (typeof doc.querySelectorAll !== 'function') return false;
  const tabs = [...doc.querySelectorAll<HTMLElement>('[role="tab"]:not([aria-disabled="true"])')];
  if (tabs.length < 2) return false;
  const activeIdx = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true');
  const start = activeIdx >= 0 ? activeIdx : 0;
  const next = tabs[(start + delta + tabs.length) % tabs.length];
  if (!next) return false;
  next.click();
  focusElement(next, doc);
  return true;
}

/**
 * Installs the full HTPC runtime:
 * - Geometric spatial focus navigation for 10-foot keyboard & W3C Gamepad API
 * - Event-driven `requestAnimationFrame` gamepad loop (active ONLY while a controller is connected)
 * - Auto-hiding mouse cursor after idle in HTPC mode (using `wait()` from `client-core/timer.ts`)
 * - Compact Aperture HTPC/Passthrough toolbar pill and quick menu overlay (`F10` / Start button)
 *
 * Leaves normal desktop mouse/keyboard UX untouched while `htpcMode` is `false`.
 */
export function mountDesktopHtpcRuntime(
  controller: DesktopHtpcController,
  options: HtpcRuntimeOptions = {},
): () => void {
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!doc?.body) return () => {};

  const scheduler = options.scheduler ?? systemScheduler;
  const cursorIdleMs = options.cursorIdleMs ?? DEFAULT_CURSOR_IDLE_MS;
  const isPlaybackActive = options.playback?.isPlaybackActive ?? (() => isDomPlaybackActive(doc));

  const host = doc.createElement('aside');
  host.className = 'portico-htpc-host';
  host.setAttribute('aria-label', 'HTPC and Audio Controls');
  host.hidden = true;
  doc.body.appendChild(host);

  let menuDialog: HTMLElement | null = null;
  let focusBeforeMenu: HTMLElement | null = null;
  let lastMenuOpen = false;
  let cursorTimer: AbortController | undefined;
  let rafId: number | null = null;
  let disposed = false;

  const gamepadProcessor = createGamepadProcessor();

  const clearCursorHide = () => {
    cursorTimer?.abort();
    cursorTimer = undefined;
    doc.body.removeAttribute('data-portico-htpc-cursor-hidden');
  };

  const scheduleCursorHide = () => {
    clearCursorHide();
    if (disposed || !controller.getSnapshot().prefs.htpcMode) return;
    const ac = (cursorTimer = new AbortController());
    void wait(cursorIdleMs, {signal: ac.signal, scheduler})
      .then(() => {
        if (ac.signal.aborted || disposed) return;
        if (controller.getSnapshot().prefs.htpcMode) {
          doc.body.setAttribute('data-portico-htpc-cursor-hidden', '1');
        }
      })
      .catch(() => {});
  };

  const moveFocus = (direction: SpatialDirection): boolean => {
    const scope = resolveFocusScope(doc, controller.getSnapshot().menuOpen ? menuDialog : null);
    const candidates = collectFocusableCandidates(scope, win);
    if (candidates.length === 0) return false;

    const active = doc.activeElement as HTMLElement | null;
    const inScope =
      active &&
      active !== doc.body &&
      (scope === doc.body || (typeof (scope as HTMLElement).contains === 'function' && (scope as HTMLElement).contains(active)));

    if (!inScope || !active || !isElementVisible(active, win)) {
      focusElement(candidates[0]!.element, doc);
      return true;
    }

    const next = findNextSpatialTarget(toSpatialRect(active.getBoundingClientRect()), candidates, direction, active);
    if (!next) return false;
    focusElement(next, doc);
    return true;
  };

  const activateFocused = () => {
    const scope = resolveFocusScope(doc, controller.getSnapshot().menuOpen ? menuDialog : null);
    const active = doc.activeElement as HTMLElement | null;
    if (active && active !== doc.body && typeof active.click === 'function') {
      active.click();
      return;
    }
    const candidates = collectFocusableCandidates(scope, win);
    if (candidates[0]) {
      focusElement(candidates[0].element, doc);
    }
  };

  const triggerBack = () => {
    if (controller.getSnapshot().menuOpen) {
      controller.setMenuOpen(false);
      return;
    }
    const active = doc.activeElement as HTMLElement | null;
    if (active && isTextInputElement(active) && typeof active.blur === 'function') {
      active.blur();
      return;
    }
    if (typeof KeyboardEvent !== 'undefined') {
      const esc = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
      const handled = !doc.dispatchEvent(esc);
      if (handled) return;
    }
    if (options.onBack) {
      options.onBack();
    } else if (win?.history && typeof win.history.back === 'function') {
      win.history.back();
    }
  };

  const togglePlayPause = () => {
    if (options.playback?.togglePlayPause?.()) return;
    const media = activeDomMedia(doc);
    if (!media) return;
    if (media.paused) {
      void media.play?.();
    } else {
      media.pause?.();
    }
  };

  const seekOrSwitchTab = (delta: -1 | 1) => {
    if (isPlaybackActive()) {
      const deltaMs = delta * GAMEPAD_SEEK_STEP_MS;
      if (options.playback?.seekByMs?.(deltaMs)) return;
      const media = activeDomMedia(doc);
      if (media && Number.isFinite(media.currentTime)) {
        const target = Math.max(0, media.currentTime + deltaMs / 1000);
        media.currentTime = Number.isFinite(media.duration) ? Math.min(media.duration, target) : target;
        return;
      }
    }
    if (!controller.getSnapshot().menuOpen) {
      switchTab(doc, delta);
    }
  };

  const handleGamepadAction = (action: GamepadAction) => {
    switch (action) {
      case 'up':
      case 'down':
      case 'left':
      case 'right':
        moveFocus(action);
        break;
      case 'activate':
        activateFocused();
        break;
      case 'back':
        triggerBack();
        break;
      case 'play-pause':
        togglePlayPause();
        break;
      case 'seek-backward':
        seekOrSwitchTab(-1);
        break;
      case 'seek-forward':
        seekOrSwitchTab(1);
        break;
      case 'toggle-menu':
        controller.toggleMenu();
        break;
    }
  };

  const readConnectedGamepads = (): GamepadLike[] => {
    const nav = win?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    if (!nav || typeof nav.getGamepads !== 'function') return [];
    const list = nav.getGamepads();
    const out: GamepadLike[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const pad = list[i];
      if (pad && pad.connected !== false) out.push(pad);
    }
    return out;
  };

  const stopGamepadLoop = () => {
    if (rafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
    }
    rafId = null;
    gamepadProcessor.reset();
  };

  const tickGamepad = (nowMs: number) => {
    rafId = null;
    if (disposed) return;
    const pads = readConnectedGamepads();
    if (pads.length === 0) {
      controller.setGamepadConnected(false);
      gamepadProcessor.reset();
      return;
    }
    controller.setGamepadConnected(true);
    const actions = gamepadProcessor.step(pads, nowMs);
    for (const action of actions) {
      handleGamepadAction(action);
    }
    if (!disposed && win && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(tickGamepad);
    }
  };

  const ensureGamepadLoop = () => {
    const pads = readConnectedGamepads();
    const connected = pads.length > 0;
    controller.setGamepadConnected(connected);
    if (!connected) {
      stopGamepadLoop();
      return;
    }
    if (rafId === null && !disposed && win && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(tickGamepad);
    }
  };

  const onGamepadConnected = () => ensureGamepadLoop();
  const onGamepadDisconnected = () => ensureGamepadLoop();

  const onMouseActivity = () => {
    if (controller.getSnapshot().prefs.htpcMode) {
      scheduleCursorHide();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const snap = controller.getSnapshot();
    const target = event.target ?? doc.activeElement;
    const inTextInput = isTextInputElement(target);

    // Global desktop shortcuts: F11 / Alt+Enter for fullscreen, F10 for HTPC Quick Menu.
    if (event.key === 'F11' || (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey)) {
      if (!inTextInput) {
        event.preventDefault();
        void controller.toggleFullscreen();
      }
      return;
    }
    if (event.key === 'F10' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      controller.toggleMenu();
      return;
    }

    if (event.key === 'Escape' && snap.menuOpen) {
      event.preventDefault();
      controller.setMenuOpen(false);
      return;
    }

    // Leave normal desktop mouse/keyboard UX 100% untouched when HTPC mode is off and menu is closed.
    if (!snap.prefs.htpcMode && !snap.menuOpen) return;
    if (inTextInput) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    // During active video playback (with quick menu closed), let the player own Arrow keys and Space.
    const playbackOwnsKeys = isPlaybackActive() && !snap.menuOpen;

    switch (event.key) {
      case 'ArrowUp':
        if (!playbackOwnsKeys) {
          event.preventDefault();
          moveFocus('up');
        }
        break;
      case 'ArrowDown':
        if (!playbackOwnsKeys) {
          event.preventDefault();
          moveFocus('down');
        }
        break;
      case 'ArrowLeft':
        if (!playbackOwnsKeys) {
          event.preventDefault();
          moveFocus('left');
        }
        break;
      case 'ArrowRight':
        if (!playbackOwnsKeys) {
          event.preventDefault();
          moveFocus('right');
        }
        break;
      case 'Enter': {
        const active = doc.activeElement as HTMLElement | null;
        if (active && active !== doc.body) {
          const tag = active.tagName?.toUpperCase();
          if (tag !== 'BUTTON' && tag !== 'A' && tag !== 'SUMMARY' && tag !== 'INPUT') {
            event.preventDefault();
            active.click();
          }
        }
        break;
      }
      case 'Backspace':
        if (!playbackOwnsKeys) {
          event.preventDefault();
          triggerBack();
        }
        break;
      default:
        break;
    }
  };

  const makeButton = (
    label: string,
    className: string,
    onClick: () => void,
    pressed?: boolean,
  ): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    if (pressed !== undefined) {
      btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    }
    btn.addEventListener('click', onClick);
    return btn;
  };

  const makeToggleRow = (
    titleText: string,
    detailText: string,
    enabled: boolean,
    onClick: () => void,
  ): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = enabled ? 'portico-htpc-row is-on' : 'portico-htpc-row';
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.addEventListener('click', onClick);

    const copy = doc.createElement('span');
    copy.className = 'portico-htpc-row-copy';
    const title = doc.createElement('span');
    title.className = 'portico-htpc-row-title';
    title.textContent = titleText;
    const detail = doc.createElement('span');
    detail.className = 'portico-htpc-row-detail';
    detail.textContent = detailText;
    copy.append(title, detail);

    const pill = doc.createElement('span');
    pill.className = enabled ? 'portico-htpc-state is-on' : 'portico-htpc-state';
    pill.textContent = enabled ? 'On' : 'Off';

    btn.append(copy, pill);
    return btn;
  };

  const renderOverlay = (snap: HtpcSnapshot) => {
    const booting = Boolean(doc.getElementById('boot'));
    const playing = isPlaybackActive();

    host.replaceChildren();
    menuDialog = null;

    if (booting || (playing && !snap.menuOpen)) {
      host.hidden = true;
      return;
    }

    host.hidden = false;

    if (!snap.menuOpen) {
      const pillWrap = doc.createElement('div');
      pillWrap.className = 'portico-htpc-pill-bar';

      const pillLabel = snap.prefs.htpcMode
        ? snap.prefs.audioPassthrough
          ? 'HTPC · Passthrough'
          : 'HTPC Mode'
        : snap.prefs.audioPassthrough
          ? 'TV / HTPC · Passthrough'
          : 'TV / HTPC';

      const openBtn = makeButton(
        pillLabel,
        snap.prefs.htpcMode ? 'portico-htpc-pill-btn is-active' : 'portico-htpc-pill-btn',
        () => controller.setMenuOpen(true),
      );
      openBtn.setAttribute('aria-haspopup', 'dialog');
      openBtn.setAttribute('aria-expanded', 'false');
      pillWrap.appendChild(openBtn);
      host.appendChild(pillWrap);
      return;
    }

    const backdrop = doc.createElement('div');
    backdrop.className = 'portico-htpc-backdrop';
    backdrop.addEventListener('click', evt => {
      if (evt.target === backdrop) controller.setMenuOpen(false);
    });

    const dialog = doc.createElement('div');
    dialog.className = 'portico-htpc-menu';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'HTPC and Audio Controls');
    menuDialog = dialog;

    const header = doc.createElement('div');
    header.className = 'portico-htpc-header';
    const titleWrap = doc.createElement('div');
    titleWrap.className = 'portico-htpc-title-wrap';
    const heading = doc.createElement('strong');
    heading.className = 'portico-htpc-title';
    heading.textContent = 'HTPC & Audio';
    titleWrap.appendChild(heading);

    if (snap.gamepadConnected) {
      const badge = doc.createElement('span');
      badge.className = 'portico-htpc-badge';
      badge.textContent = 'Controller';
      titleWrap.appendChild(badge);
    }

    const closeBtn = makeButton('×', 'portico-htpc-close', () => controller.setMenuOpen(false));
    closeBtn.setAttribute('aria-label', 'Close HTPC menu');
    header.append(titleWrap, closeBtn);
    dialog.appendChild(header);

    const rows = doc.createElement('div');
    rows.className = 'portico-htpc-rows';
    rows.appendChild(
      makeToggleRow(
        'TV / HTPC Mode',
        '10-foot layout, high-contrast focus ring, keyboard & controller navigation',
        snap.prefs.htpcMode,
        () => {
          void controller.toggleHtpcMode();
        },
      ),
    );
    rows.appendChild(
      makeToggleRow(
        'Fullscreen',
        'Toggle full-screen window (F11 or Alt+Enter)',
        snap.fullscreen,
        () => {
          void controller.toggleFullscreen();
        },
      ),
    );
    rows.appendChild(
      makeToggleRow(
        'Start Fullscreen in HTPC Mode',
        'Automatically enter fullscreen when HTPC mode or --htpc is active',
        snap.prefs.startFullscreen,
        () => {
          void controller.setPrefs({startFullscreen: !snap.prefs.startFullscreen});
        },
      ),
    );
    rows.appendChild(
      makeToggleRow(
        'HDMI Audio Passthrough',
        'Bitstream TrueHD, DTS-HD, Atmos, and surround directly to your AVR via mpv',
        snap.prefs.audioPassthrough,
        () => {
          void controller.setPrefs({audioPassthrough: !snap.prefs.audioPassthrough});
        },
      ),
    );
    rows.appendChild(
      makeToggleRow(
        'Exclusive Audio Output',
        'Enable mpv audio-exclusive mode for bit-perfect WASAPI / ALSA / CoreAudio output',
        snap.prefs.audioExclusive,
        () => {
          void controller.setPrefs({audioExclusive: !snap.prefs.audioExclusive});
        },
      ),
    );
    dialog.appendChild(rows);

    const codecSection = doc.createElement('div');
    codecSection.className = 'portico-htpc-codecs-section';
    const codecLabel = doc.createElement('div');
    codecLabel.className = 'portico-htpc-section-label';
    codecLabel.textContent = 'Bitstream Codecs';
    const codecList = doc.createElement('div');
    codecList.className = 'portico-htpc-codecs';
    codecList.setAttribute('role', 'group');
    codecList.setAttribute('aria-label', 'HDMI bitstream passthrough codecs');

    for (const codec of ALLOWED_PASSTHROUGH_CODECS) {
      const enabled = snap.prefs.passthroughCodecs.includes(codec);
      const chip = makeButton(
        CODEC_LABELS[codec],
        enabled ? 'portico-htpc-codec is-active' : 'portico-htpc-codec',
        () => {
          void controller.togglePassthroughCodec(codec);
        },
        enabled,
      );
      codecList.appendChild(chip);
    }
    codecSection.append(codecLabel, codecList);
    dialog.appendChild(codecSection);

    const hint = doc.createElement('p');
    hint.className = 'portico-htpc-hint';
    hint.textContent = 'Shortcuts: F10 or Start menu · F11 / Alt+Enter fullscreen · D-pad/Arrows navigate · A/Enter select · B/Esc back';
    dialog.appendChild(hint);

    const footer = doc.createElement('div');
    footer.className = 'portico-htpc-footer';
    if (snap.prefs.htpcMode) {
      footer.appendChild(
        makeButton('Exit HTPC', 'portico-htpc-secondary', () => {
          controller.setMenuOpen(false);
          void controller.setPrefs({htpcMode: false});
        }),
      );
    }
    footer.appendChild(
      makeButton('Close', 'portico-htpc-secondary', () => {
        controller.setMenuOpen(false);
      }),
    );
    footer.appendChild(
      makeButton('Quit', 'portico-htpc-danger', () => {
        void controller.quit();
      }),
    );
    dialog.appendChild(footer);

    backdrop.appendChild(dialog);
    host.appendChild(backdrop);
  };

  const sync = () => {
    const snap = controller.getSnapshot();
    const openingMenu = snap.menuOpen && !lastMenuOpen;
    const closingMenu = !snap.menuOpen && lastMenuOpen;
    if (openingMenu) {
      const active = doc.activeElement as HTMLElement | null;
      focusBeforeMenu = active && active !== doc.body ? active : null;
    }
    lastMenuOpen = snap.menuOpen;

    renderOverlay(snap);

    if (snap.prefs.htpcMode) {
      if (!cursorTimer) scheduleCursorHide();
    } else {
      clearCursorHide();
    }

    if (openingMenu && menuDialog) {
      const first = collectFocusableCandidates(menuDialog, win)[0]?.element;
      if (first) focusElement(first, doc);
    } else if (closingMenu && focusBeforeMenu) {
      const target = focusBeforeMenu;
      focusBeforeMenu = null;
      if (target.isConnected !== false) {
        focusElement(target, doc);
      }
    }
  };

  const cleanupFns: Array<() => void> = [controller.subscribe(sync)];

  if (options.subscribeNavigation) {
    cleanupFns.push(options.subscribeNavigation(sync));
  }

  if (win?.addEventListener) {
    win.addEventListener('keydown', onKeyDown, true);
    win.addEventListener('mousemove', onMouseActivity, {passive: true});
    win.addEventListener('mousedown', onMouseActivity, {passive: true});
    win.addEventListener('gamepadconnected', onGamepadConnected);
    win.addEventListener('gamepaddisconnected', onGamepadDisconnected);
    win.addEventListener('popstate', sync);
    cleanupFns.push(() => {
      win.removeEventListener('keydown', onKeyDown, true);
      win.removeEventListener('mousemove', onMouseActivity);
      win.removeEventListener('mousedown', onMouseActivity);
      win.removeEventListener('gamepadconnected', onGamepadConnected);
      win.removeEventListener('gamepaddisconnected', onGamepadDisconnected);
      win.removeEventListener('popstate', sync);
    });
  }

  if (doc.addEventListener) {
    for (const evt of ['play', 'pause', 'ended', 'fullscreenchange'] as const) {
      doc.addEventListener(evt, sync, true);
    }
    cleanupFns.push(() => {
      for (const evt of ['play', 'pause', 'ended', 'fullscreenchange'] as const) {
        doc.removeEventListener(evt, sync, true);
      }
    });
  }

  let observer: MutationObserver | undefined;
  if (typeof MutationObserver !== 'undefined' && doc.body) {
    observer = new MutationObserver(() => sync());
    observer.observe(doc.body, {childList: true});
    cleanupFns.push(() => observer?.disconnect());
  }

  ensureGamepadLoop();
  sync();

  return () => {
    disposed = true;
    clearCursorHide();
    stopGamepadLoop();
    for (const fn of cleanupFns) {
      releaseQuietly('desktopHtpcRuntime.cleanup', fn);
    }
    releaseQuietly('desktopHtpcRuntime.removeHost', () => host.remove());
  };
}
