import assert from 'node:assert/strict';
import test from 'node:test';
import {createManualScheduler} from '../../../packages/client-core/src/timer.ts';
import {
  ALLOWED_PASSTHROUGH_CODECS,
  DEFAULT_HTPC_PREFS,
  createDesktopHtpcController,
  sanitizePassthroughCodecs,
  toDesktopMpvOptions,
  type HtpcPrefs,
  type HtpcPrefsPatch,
} from '../src/htpc.ts';
import {
  GAMEPAD_INITIAL_REPEAT_MS,
  GAMEPAD_REPEAT_RATE_MS,
  createGamepadProcessor,
  findNextSpatialTarget,
  isTextInputElement,
  mountDesktopHtpcRuntime,
  readGamepadDirection,
  type GamepadLike,
  type SpatialCandidate,
  type SpatialRect,
} from '../src/htpc-nav.ts';

function rect(left: number, top: number, width: number, height: number): SpatialRect {
  return {left, top, right: left + width, bottom: top + height, width, height};
}

function makePad(options: Readonly<{
  axes?: number[];
  pressed?: number[];
  connected?: boolean;
}> = {}): GamepadLike {
  const pressedSet = new Set(options.pressed ?? []);
  const buttons = Array.from({length: 16}, (_, idx) => ({
    pressed: pressedSet.has(idx),
    value: pressedSet.has(idx) ? 1 : 0,
  }));
  return {
    connected: options.connected ?? true,
    axes: options.axes ?? [0, 0, 0, 0],
    buttons,
  };
}

type FakeNode = {
  tagName: string;
  className: string;
  textContent: string;
  hidden: boolean;
  type: string;
  disabled: boolean;
  isConnected: boolean;
  rectValue: SpatialRect;
  attributes: Map<string, string>;
  children: FakeNode[];
  parentElement: FakeNode | null;
  listeners: Map<string, Array<(evt: unknown) => void>>;
  focusCalls: number;
  scrollCalls: Array<unknown>;
  clickCalls: number;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  appendChild(child: FakeNode): FakeNode;
  append(...children: FakeNode[]): void;
  replaceChildren(...children: FakeNode[]): void;
  addEventListener(event: string, cb: (evt: unknown) => void): void;
  remove(): void;
  click(): void;
  focus(opts?: unknown): void;
  blur(): void;
  scrollIntoView(opts?: unknown): void;
  getBoundingClientRect(): SpatialRect;
  closest(selector: string): FakeNode | null;
  contains(node: FakeNode | null): boolean;
  querySelectorAll(selector: string): FakeNode[];
  querySelector(selector: string): FakeNode | null;
};

function createFakeEnvironment(bootPresent = false) {
  let activeElement: FakeNode | null = null;
  let hasBoot = bootPresent;
  const winListeners = new Map<string, Array<(evt: unknown) => void>>();
  const docListeners = new Map<string, Array<(evt: unknown) => void>>();
  let rafSeq = 0;
  const rafQueue = new Map<number, (nowMs: number) => void>();
  let gamepads: Array<GamepadLike | null> = [];
  let historyBackCount = 0;

  const matchesSimple = (node: FakeNode, selector: string): boolean => {
    const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
    return parts.some(part => {
      if (part === '[hidden]') return node.hidden;
      if (part === '[aria-hidden="true"]') return node.getAttribute('aria-hidden') === 'true';
      if (part === '[inert]') return node.getAttribute('inert') !== null;
      if (part === '[data-portico-htpc-focus="1"]') return node.getAttribute('data-portico-htpc-focus') === '1';
      if (part === '[role="dialog"][aria-modal="true"]') {
        return node.getAttribute('role') === 'dialog' && node.getAttribute('aria-modal') === 'true';
      }
      if (part.startsWith('[role="tab"]')) {
        return node.getAttribute('role') === 'tab' && node.getAttribute('aria-disabled') !== 'true';
      }
      if (part.startsWith('button')) return node.tagName === 'BUTTON' && !node.disabled;
      if (part.startsWith('a[href]')) return node.tagName === 'A' && node.getAttribute('href') !== null;
      if (part.startsWith('input')) return node.tagName === 'INPUT' && !node.disabled;
      if (part.startsWith('textarea')) return node.tagName === 'TEXTAREA' && !node.disabled;
      if (part.startsWith('select')) return node.tagName === 'SELECT' && !node.disabled;
      if (part.startsWith('[tabindex]')) {
        const ti = node.getAttribute('tabindex');
        return ti !== null && ti !== '-1';
      }
      if (part.startsWith('[role="button"]')) {
        return node.getAttribute('role') === 'button' && node.getAttribute('aria-disabled') !== 'true';
      }
      return false;
    });
  };

  const walk = (root: FakeNode, out: FakeNode[] = []): FakeNode[] => {
    for (const child of root.children) {
      out.push(child);
      walk(child, out);
    }
    return out;
  };

  const makeEl = (tag: string, bounds: SpatialRect = rect(10, 10, 120, 40)): FakeNode => {
    const el: FakeNode = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      hidden: false,
      type: '',
      disabled: false,
      isConnected: true,
      rectValue: bounds,
      attributes: new Map(),
      children: [],
      parentElement: null,
      listeners: new Map(),
      focusCalls: 0,
      scrollCalls: [],
      clickCalls: 0,
      setAttribute(name, value) { this.attributes.set(name, value); },
      getAttribute(name) { return this.attributes.get(name) ?? null; },
      removeAttribute(name) { this.attributes.delete(name); },
      appendChild(child) {
        child.parentElement = this;
        child.isConnected = true;
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      },
      replaceChildren(...nodes) {
        for (const prev of this.children) prev.isConnected = false;
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      },
      addEventListener(event, cb) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      },
      remove() {
        this.isConnected = false;
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
      },
      click() {
        if (this.disabled) return;
        this.clickCalls += 1;
        for (const cb of this.listeners.get('click') ?? []) cb({target: this});
      },
      focus() {
        this.focusCalls += 1;
        activeElement = this;
      },
      blur() {
        if (activeElement === this) activeElement = body;
      },
      scrollIntoView(opts?: unknown) {
        this.scrollCalls.push(opts);
      },
      getBoundingClientRect() {
        return this.rectValue;
      },
      closest(selector) {
        let cur: FakeNode | null = this;
        while (cur) {
          if (matchesSimple(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelectorAll(selector) {
        return walk(this).filter(node => matchesSimple(node, selector));
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
      },
    };
    return el;
  };

  const body = makeEl('body', rect(0, 0, 1920, 1080));
  activeElement = body;

  const doc = {
    body,
    fullscreenElement: null,
    get activeElement() { return activeElement; },
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => (id === 'boot' && hasBoot ? ({id: 'boot'} as unknown as HTMLElement) : null),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
    querySelector: (selector: string) => body.querySelector(selector),
    addEventListener: (event: string, cb: (evt: unknown) => void) => {
      const list = docListeners.get(event) ?? [];
      list.push(cb);
      docListeners.set(event, list);
    },
    removeEventListener: (event: string, cb: (evt: unknown) => void) => {
      const list = docListeners.get(event) ?? [];
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: () => true,
  } as unknown as Document;

  const win = {
    navigator: {
      getGamepads: () => gamepads,
    },
    history: {
      back: () => { historyBackCount += 1; },
    },
    getComputedStyle: () => ({display: 'block', visibility: 'visible', pointerEvents: 'auto'}),
    requestAnimationFrame: (cb: (nowMs: number) => void) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    addEventListener: (event: string, cb: (evt: unknown) => void) => {
      const list = winListeners.get(event) ?? [];
      list.push(cb);
      winListeners.set(event, list);
    },
    removeEventListener: (event: string, cb: (evt: unknown) => void) => {
      const list = winListeners.get(event) ?? [];
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
  } as unknown as Window;

  const emitWin = (event: string, payload: unknown = {}) => {
    for (const cb of [...(winListeners.get(event) ?? [])]) cb(payload);
  };

  const dispatchKey = (key: string, extra: Record<string, unknown> = {}) => {
    let defaultPrevented = false;
    const evt = {
      key,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: activeElement,
      preventDefault: () => { defaultPrevented = true; },
      ...extra,
    };
    emitWin('keydown', evt);
    return {defaultPrevented};
  };

  const stepRaf = (nowMs: number) => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(nowMs);
  };

  return {
    doc,
    win,
    body,
    makeEl,
    emitWin,
    dispatchKey,
    stepRaf,
    pendingRafCount: () => rafQueue.size,
    setGamepads: (next: Array<GamepadLike | null>) => { gamepads = next; },
    setBoot: (next: boolean) => { hasBoot = next; },
    getActiveElement: () => activeElement,
    setActiveElement: (el: FakeNode) => { activeElement = el; },
    getHistoryBackCount: () => historyBackCount,
    findAll: (pred: (el: FakeNode) => boolean) => walk(body).filter(pred),
  };
}

test('sanitizePassthroughCodecs enforces explicit allowlist and toDesktopMpvOptions aligns passthrough state', () => {
  assert.deepEqual(
    sanitizePassthroughCodecs(['AC3', ' eac3 ', 'ac3', 'dts;rm -rf /', 'truehd', 'DTS-HD', 'unknown']),
    ['ac3', 'eac3', 'truehd', 'dts-hd'],
  );
  assert.deepEqual(sanitizePassthroughCodecs([]), []);
  assert.deepEqual([...ALLOWED_PASSTHROUGH_CODECS], ['ac3', 'eac3', 'dts', 'dts-hd', 'truehd']);

  assert.deepEqual(toDesktopMpvOptions(DEFAULT_HTPC_PREFS), {
    passthrough: false,
    passthroughCodecs: [],
    audioExclusive: false,
  });

  assert.deepEqual(
    toDesktopMpvOptions({
      ...DEFAULT_HTPC_PREFS,
      audioPassthrough: true,
      passthroughCodecs: ['ac3', 'truehd'],
      audioExclusive: true,
    }),
    {
      passthrough: true,
      passthroughCodecs: ['ac3', 'truehd'],
      audioExclusive: true,
    },
  );

  // Passthrough enabled with zero selected codecs produces passthrough: false so mpv gets empty audio-spdif.
  assert.deepEqual(
    toDesktopMpvOptions({
      ...DEFAULT_HTPC_PREFS,
      audioPassthrough: true,
      passthroughCodecs: [],
    }),
    {
      passthrough: false,
      passthroughCodecs: [],
      audioExclusive: false,
    },
  );
});

test('createDesktopHtpcController persists prefs over IPC, syncs body attribute, and propagates audio options', async () => {
  const env = createFakeEnvironment();
  let stored: HtpcPrefs = {...DEFAULT_HTPC_PREFS};
  let fullscreen = false;
  let quitCalled = false;
  const audioUpdates: Array<ReturnType<typeof toDesktopMpvOptions>> = [];

  const invoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === 'desktop_htpc_get_prefs') return stored as T;
    if (cmd === 'desktop_window_get_fullscreen') return fullscreen as T;
    if (cmd === 'desktop_window_set_fullscreen') {
      fullscreen = Boolean(args?.fullscreen);
      return fullscreen as T;
    }
    if (cmd === 'desktop_htpc_set_prefs') {
      const patch = (args?.patch ?? {}) as HtpcPrefsPatch;
      const prevMode = stored.htpcMode;
      stored = {
        htpcMode: patch.htpcMode ?? stored.htpcMode,
        startFullscreen: patch.startFullscreen ?? stored.startFullscreen,
        audioPassthrough: patch.audioPassthrough ?? stored.audioPassthrough,
        passthroughCodecs: patch.passthroughCodecs
          ? sanitizePassthroughCodecs(patch.passthroughCodecs)
          : stored.passthroughCodecs,
        audioExclusive: patch.audioExclusive ?? stored.audioExclusive,
      };
      if (prevMode !== stored.htpcMode) {
        fullscreen = stored.htpcMode && stored.startFullscreen;
      }
      return stored as T;
    }
    if (cmd === 'desktop_app_quit') {
      quitCalled = true;
      return undefined as T;
    }
    return undefined as T;
  };

  const controller = createDesktopHtpcController(invoke, {
    doc: env.doc,
    onAudioOptionsChange: opts => audioUpdates.push(opts),
  });

  await controller.start();
  assert.equal(env.body.getAttribute('data-portico-htpc'), null);
  assert.equal(controller.getSnapshot().fullscreen, false);

  await controller.toggleHtpcMode();
  assert.equal(controller.getSnapshot().prefs.htpcMode, true);
  assert.equal(controller.getSnapshot().fullscreen, true);
  assert.equal(env.body.getAttribute('data-portico-htpc'), '1');

  await controller.setPrefs({
    audioPassthrough: true,
    passthroughCodecs: ['AC3', 'bad-injection', 'truehd'],
    audioExclusive: true,
  });
  assert.deepEqual(controller.getSnapshot().prefs.passthroughCodecs, ['ac3', 'truehd']);
  assert.deepEqual(audioUpdates.at(-1), {
    passthrough: true,
    passthroughCodecs: ['ac3', 'truehd'],
    audioExclusive: true,
  });

  await controller.togglePassthroughCodec('dts-hd');
  assert.deepEqual(controller.getSnapshot().prefs.passthroughCodecs, ['ac3', 'dts-hd', 'truehd']);

  await controller.toggleHtpcMode();
  assert.equal(controller.getSnapshot().prefs.htpcMode, false);
  assert.equal(controller.getSnapshot().fullscreen, false);
  assert.equal(env.body.getAttribute('data-portico-htpc'), null);

  await controller.quit();
  assert.equal(quitCalled, true);
});

test('findNextSpatialTarget navigates grids, prefers aligned targets, and handles boundaries cleanly', () => {
  const candidates: SpatialCandidate<string>[] = [
    // Top nav bar
    {element: 'nav-home', rect: rect(20, 10, 120, 40)},
    {element: 'nav-movies', rect: rect(160, 10, 120, 40)},
    // 2x3 poster grid
    {element: 'card-0-0', rect: rect(20, 100, 160, 220)},
    {element: 'card-0-1', rect: rect(200, 100, 160, 220)},
    {element: 'card-0-2', rect: rect(380, 100, 160, 220)},
    {element: 'card-1-0', rect: rect(20, 340, 160, 220)},
    {element: 'card-1-1', rect: rect(200, 340, 160, 220)},
    {element: 'card-1-2', rect: rect(380, 340, 160, 220)},
    // Zero-size hidden element that must be ignored
    {element: 'hidden', rect: rect(190, 100, 0, 0)},
  ];

  const byId = (id: string) => candidates.find(c => c.element === id)!.rect;

  assert.equal(findNextSpatialTarget(byId('card-0-0'), candidates, 'right', 'card-0-0'), 'card-0-1');
  assert.equal(findNextSpatialTarget(byId('card-0-1'), candidates, 'right', 'card-0-1'), 'card-0-2');
  assert.equal(findNextSpatialTarget(byId('card-0-2'), candidates, 'right', 'card-0-2'), null);
  assert.equal(findNextSpatialTarget(byId('card-0-1'), candidates, 'left', 'card-0-1'), 'card-0-0');
  assert.equal(findNextSpatialTarget(byId('card-0-1'), candidates, 'down', 'card-0-1'), 'card-1-1');
  assert.equal(findNextSpatialTarget(byId('card-1-1'), candidates, 'up', 'card-1-1'), 'card-0-1');
  assert.equal(findNextSpatialTarget(byId('nav-home'), candidates, 'down', 'nav-home'), 'card-0-0');
  // Non-aligned upward fallback from rightmost card reaches the closest nav button.
  assert.equal(findNextSpatialTarget(byId('card-0-2'), candidates, 'up', 'card-0-2'), 'nav-movies');
});

test('isTextInputElement guards editable fields while allowing buttons and checkboxes', () => {
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'text'}), true);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'search'}), true);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'password'}), true);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'range'}), true);
  assert.equal(isTextInputElement({tagName: 'TEXTAREA'}), true);
  assert.equal(isTextInputElement({tagName: 'SELECT'}), true);
  assert.equal(isTextInputElement({tagName: 'DIV', isContentEditable: true}), true);
  assert.equal(isTextInputElement({tagName: 'DIV', getAttribute: (n: string) => (n === 'contenteditable' ? 'true' : null)}), true);

  assert.equal(isTextInputElement({tagName: 'BUTTON'}), false);
  assert.equal(isTextInputElement({tagName: 'A'}), false);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'checkbox'}), false);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'radio'}), false);
  assert.equal(isTextInputElement({tagName: 'INPUT', type: 'button'}), false);
  assert.equal(isTextInputElement(null), false);
});

test('gamepad processor enforces 0.5 deadzone, repeat timing, and edge-triggered action buttons', () => {
  // Deadzone ignores slight analog drift below 0.5.
  assert.equal(readGamepadDirection(makePad({axes: [0.49, -0.49]})), null);
  assert.equal(readGamepadDirection(makePad({axes: [0.51, 0.2]})), 'right');
  assert.equal(readGamepadDirection(makePad({axes: [-0.8, 0.55]})), 'left');
  assert.equal(readGamepadDirection(makePad({axes: [0.2, -0.75]})), 'up');
  assert.equal(readGamepadDirection(makePad({axes: [0.2, 0.85]})), 'down');
  // D-pad takes precedence over analog stick.
  assert.equal(readGamepadDirection(makePad({axes: [0.9, 0], pressed: [12]})), 'up');

  const proc = createGamepadProcessor();
  // Initial hold emits immediately.
  assert.deepEqual(proc.step([makePad({pressed: [15]})], 0), ['right']);
  // Silent before initial repeat delay.
  assert.deepEqual(proc.step([makePad({pressed: [15]})], GAMEPAD_INITIAL_REPEAT_MS - 1), []);
  // First repeat fires at initialRepeatMs.
  assert.deepEqual(proc.step([makePad({pressed: [15]})], GAMEPAD_INITIAL_REPEAT_MS), ['right']);
  // Steady repeat fires at repeatRateMs intervals.
  assert.deepEqual(
    proc.step([makePad({pressed: [15]})], GAMEPAD_INITIAL_REPEAT_MS + GAMEPAD_REPEAT_RATE_MS - 1),
    [],
  );
  assert.deepEqual(
    proc.step([makePad({pressed: [15]})], GAMEPAD_INITIAL_REPEAT_MS + GAMEPAD_REPEAT_RATE_MS),
    ['right'],
  );
  // Direction change fires immediately without waiting for old repeat timer.
  assert.deepEqual(proc.step([makePad({pressed: [13]})], 600), ['down']);
  // Neutral resets hold state.
  assert.deepEqual(proc.step([makePad()], 650), []);

  // Face/shoulder/menu buttons fire once per press edge, not repeatedly while held.
  assert.deepEqual(proc.step([makePad({pressed: [0, 1, 2, 4, 5, 9]})], 700), [
    'activate',
    'back',
    'play-pause',
    'seek-backward',
    'seek-forward',
    'toggle-menu',
  ]);
  assert.deepEqual(proc.step([makePad({pressed: [0, 1, 2, 4, 5, 9]})], 750), []);
  assert.deepEqual(proc.step([makePad()], 800), []);
  assert.deepEqual(proc.step([makePad({pressed: [0]})], 850), ['activate']);
});

test('mountDesktopHtpcRuntime leaves desktop untouched when off, handles 10-foot nav, cursor hide, and event-driven gamepad polling', async () => {
  const env = createFakeEnvironment();
  const scheduler = createManualScheduler(0);
  let stored: HtpcPrefs = {...DEFAULT_HTPC_PREFS};
  let fullscreen = false;
  let playing = false;
  let playPauseCount = 0;
  const seeks: number[] = [];
  let backCount = 0;

  const invoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === 'desktop_htpc_get_prefs') return stored as T;
    if (cmd === 'desktop_window_get_fullscreen') return fullscreen as T;
    if (cmd === 'desktop_window_set_fullscreen') {
      fullscreen = Boolean(args?.fullscreen);
      return fullscreen as T;
    }
    if (cmd === 'desktop_htpc_set_prefs') {
      const patch = (args?.patch ?? {}) as HtpcPrefsPatch;
      stored = {
        ...stored,
        ...patch,
        passthroughCodecs: patch.passthroughCodecs
          ? sanitizePassthroughCodecs(patch.passthroughCodecs)
          : stored.passthroughCodecs,
      };
      return stored as T;
    }
    return undefined as T;
  };

  const card1 = env.makeEl('button', rect(20, 100, 160, 80));
  const card2 = env.makeEl('button', rect(220, 100, 160, 80));
  const searchInput = env.makeEl('input', rect(20, 20, 200, 36));
  searchInput.type = 'text';
  env.body.append(searchInput, card1, card2);

  const controller = createDesktopHtpcController(invoke, {doc: env.doc});
  await controller.start();

  const unmount = mountDesktopHtpcRuntime(controller, {
    doc: env.doc,
    win: env.win,
    scheduler,
    cursorIdleMs: 1000,
    playback: {
      isPlaybackActive: () => playing,
      togglePlayPause: () => { playPauseCount += 1; return true; },
      seekByMs: delta => { seeks.push(delta); return true; },
    },
    onBack: () => { backCount += 1; },
  });

  // Zero gamepad polling when no controller is connected.
  assert.equal(env.pendingRafCount(), 0);

  // With htpcMode off, ArrowRight & Backspace are NOT intercepted.
  env.setActiveElement(card1);
  assert.equal(env.dispatchKey('ArrowRight').defaultPrevented, false);
  assert.equal(env.dispatchKey('Backspace').defaultPrevented, false);

  // F11 toggles native fullscreen even when htpcMode is off.
  assert.equal(env.dispatchKey('F11').defaultPrevented, true);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(fullscreen, true);

  // Turn on HTPC mode: ArrowRight moves focus spatially and scrolls target into view.
  await controller.setPrefs({htpcMode: true});
  env.setActiveElement(card1);
  assert.equal(env.dispatchKey('ArrowRight').defaultPrevented, true);
  assert.equal(env.getActiveElement(), card2);
  assert.deepEqual(card2.scrollCalls.at(-1), {behavior: 'smooth', block: 'nearest', inline: 'nearest'});

  // Typing inside a text input is never hijacked by HTPC keyboard navigation.
  env.setActiveElement(searchInput);
  assert.equal(env.dispatchKey('ArrowRight', {target: searchInput}).defaultPrevented, false);
  assert.equal(env.dispatchKey('Backspace', {target: searchInput}).defaultPrevented, false);

  // Backspace outside text input triggers back navigation.
  env.setActiveElement(card2);
  assert.equal(env.dispatchKey('Backspace', {target: card2}).defaultPrevented, true);
  assert.equal(backCount, 1);

  // Cursor auto-hides after idle timeout in HTPC mode and reappears immediately on mousemove.
  await scheduler.advance(1000);
  assert.equal(env.body.getAttribute('data-portico-htpc-cursor-hidden'), '1');
  env.emitWin('mousemove');
  assert.equal(env.body.getAttribute('data-portico-htpc-cursor-hidden'), null);

  // Gamepad connects -> RAF loop starts only while connected.
  env.setGamepads([makePad({pressed: [14]})]); // D-pad left
  env.emitWin('gamepadconnected');
  assert.equal(env.pendingRafCount(), 1);
  env.stepRaf(100);
  assert.equal(env.getActiveElement(), card1);

  // During playback, X toggles play/pause and LB/RB seek -10s / +10s.
  playing = true;
  env.setGamepads([makePad({pressed: [2, 4]})]);
  env.stepRaf(200);
  assert.equal(playPauseCount, 1);
  assert.deepEqual(seeks, [-10_000]);

  env.setGamepads([makePad({pressed: [5]})]);
  env.stepRaf(300);
  assert.deepEqual(seeks, [-10_000, 10_000]);

  // Start button opens HTPC Quick Menu, B closes it cleanly.
  playing = false;
  env.setGamepads([makePad({pressed: [9]})]);
  env.stepRaf(400);
  assert.equal(controller.getSnapshot().menuOpen, true);
  const dialog = env.findAll(el => el.getAttribute('role') === 'dialog')[0];
  assert.ok(dialog);

  env.setGamepads([makePad({pressed: [1]})]);
  env.stepRaf(500);
  assert.equal(controller.getSnapshot().menuOpen, false);

  // Disconnecting gamepad cancels RAF loop immediately (zero idle polling).
  env.setGamepads([]);
  env.emitWin('gamepaddisconnected');
  assert.equal(env.pendingRafCount(), 0);

  unmount();
});
