import {releaseQuietly} from '../../../packages/client-core/src/cleanup.ts';
import type {DesktopMpvOptions, Invoke} from './mpv-player.ts';

/** Explicit allowlist of HDMI/S/PDIF bitstream passthrough codecs supported by mpv. */
export const ALLOWED_PASSTHROUGH_CODECS = ['ac3', 'eac3', 'dts', 'dts-hd', 'truehd'] as const;
export type PassthroughCodec = (typeof ALLOWED_PASSTHROUGH_CODECS)[number];

const ALLOWED_CODEC_SET: ReadonlySet<string> = new Set(ALLOWED_PASSTHROUGH_CODECS);

export type HtpcPrefs = Readonly<{
  htpcMode: boolean;
  startFullscreen: boolean;
  audioPassthrough: boolean;
  passthroughCodecs: readonly PassthroughCodec[];
  audioExclusive: boolean;
}>;

export type HtpcPrefsPatch = Readonly<{
  htpcMode?: boolean;
  startFullscreen?: boolean;
  audioPassthrough?: boolean;
  passthroughCodecs?: readonly string[];
  audioExclusive?: boolean;
}>;

export type HtpcSnapshot = Readonly<{
  prefs: HtpcPrefs;
  fullscreen: boolean;
  gamepadConnected: boolean;
  menuOpen: boolean;
  ready: boolean;
}>;

export type DesktopHtpcOptions = Readonly<{
  doc?: Document;
  onAudioOptionsChange?: (options: DesktopMpvOptions) => void;
}>;

export type DesktopHtpcController = Readonly<{
  getSnapshot: () => HtpcSnapshot;
  subscribe: (listener: () => void) => () => void;
  start: () => Promise<HtpcPrefs>;
  setPrefs: (patch: HtpcPrefsPatch) => Promise<HtpcPrefs>;
  toggleHtpcMode: () => Promise<HtpcPrefs>;
  setFullscreen: (fullscreen: boolean) => Promise<boolean>;
  toggleFullscreen: () => Promise<boolean>;
  togglePassthroughCodec: (codec: PassthroughCodec) => Promise<HtpcPrefs>;
  setMenuOpen: (open: boolean) => void;
  toggleMenu: () => void;
  setGamepadConnected: (connected: boolean) => void;
  quit: () => Promise<void>;
}>;

export const DEFAULT_HTPC_PREFS: HtpcPrefs = Object.freeze({
  htpcMode: false,
  startFullscreen: true,
  audioPassthrough: false,
  passthroughCodecs: Object.freeze([...ALLOWED_PASSTHROUGH_CODECS]),
  audioExclusive: false,
});

/** Sanitizes and deduplicates bitstream codec names against the explicit allowlist. */
export function sanitizePassthroughCodecs(raw: readonly string[]): PassthroughCodec[] {
  const out: PassthroughCodec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const token = item.trim().toLowerCase();
    if (ALLOWED_CODEC_SET.has(token) && !seen.has(token)) {
      seen.add(token);
      out.push(token as PassthroughCodec);
    }
  }
  return out;
}

/** Normalizes raw IPC payloads into a clean, immutable `HtpcPrefs` object. */
export function normalizeHtpcPrefs(raw: Partial<Record<keyof HtpcPrefs, unknown>> | null | undefined): HtpcPrefs {
  if (!raw || typeof raw !== 'object') return DEFAULT_HTPC_PREFS;
  const codecs = Array.isArray(raw.passthroughCodecs)
    ? sanitizePassthroughCodecs(raw.passthroughCodecs as string[])
    : [...ALLOWED_PASSTHROUGH_CODECS];
  return Object.freeze({
    htpcMode: typeof raw.htpcMode === 'boolean' ? raw.htpcMode : DEFAULT_HTPC_PREFS.htpcMode,
    startFullscreen: typeof raw.startFullscreen === 'boolean' ? raw.startFullscreen : DEFAULT_HTPC_PREFS.startFullscreen,
    audioPassthrough: typeof raw.audioPassthrough === 'boolean' ? raw.audioPassthrough : DEFAULT_HTPC_PREFS.audioPassthrough,
    passthroughCodecs: Object.freeze(codecs),
    audioExclusive: typeof raw.audioExclusive === 'boolean' ? raw.audioExclusive : DEFAULT_HTPC_PREFS.audioExclusive,
  });
}

/** Converts HTPC preferences into the `DesktopMpvOptions` shape expected by capability negotiation and `MpvPlayer`. */
export function toDesktopMpvOptions(prefs: HtpcPrefs): DesktopMpvOptions {
  const codecs = sanitizePassthroughCodecs(prefs.passthroughCodecs);
  return Object.freeze({
    passthrough: prefs.audioPassthrough && codecs.length > 0,
    passthroughCodecs: prefs.audioPassthrough ? codecs : [],
    audioExclusive: prefs.audioExclusive,
  });
}

/** Reflects active HTPC mode on `document.body` (`body[data-portico-htpc="1"]`) without touching desktop defaults when off. */
export function applyHtpcBodyAttribute(doc: Document | undefined, htpcMode: boolean): void {
  const body = doc?.body;
  if (!body) return;
  if (htpcMode) {
    body.setAttribute('data-portico-htpc', '1');
  } else {
    body.removeAttribute('data-portico-htpc');
    body.removeAttribute('data-portico-htpc-cursor-hidden');
  }
}

/**
 * Bridges persisted Rust HTPC/audio passthrough preferences and native Tauri window fullscreen
 * controls to the desktop frontend, keeping `body[data-portico-htpc="1"]` and mpv audio options
 * synchronized in real time.
 */
export function createDesktopHtpcController(
  invoke: Invoke,
  options: DesktopHtpcOptions = {},
): DesktopHtpcController {
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const listeners = new Set<() => void>();

  let snapshot: HtpcSnapshot = Object.freeze({
    prefs: DEFAULT_HTPC_PREFS,
    fullscreen: false,
    gamepadConnected: false,
    menuOpen: false,
    ready: false,
  });

  const publish = (next: HtpcSnapshot) => {
    snapshot = Object.freeze(next);
    applyHtpcBodyAttribute(doc, snapshot.prefs.htpcMode);
    for (const listener of [...listeners]) {
      releaseQuietly('desktopHtpc.listener', listener);
    }
  };

  const syncAudio = (prefs: HtpcPrefs) => {
    if (!options.onAudioOptionsChange) return;
    releaseQuietly('desktopHtpc.audioChange', () => options.onAudioOptionsChange?.(toDesktopMpvOptions(prefs)));
  };

  const start = async (): Promise<HtpcPrefs> => {
    const [rawPrefs, fullscreen] = await Promise.all([
      invoke<Partial<HtpcPrefs>>('desktop_htpc_get_prefs').catch(() => DEFAULT_HTPC_PREFS),
      invoke<boolean>('desktop_window_get_fullscreen').catch(() => false),
    ]);
    const prefs = normalizeHtpcPrefs(rawPrefs);
    syncAudio(prefs);
    publish({
      ...snapshot,
      prefs,
      fullscreen: Boolean(fullscreen),
      ready: true,
    });
    return prefs;
  };

  const setPrefs = async (patch: HtpcPrefsPatch): Promise<HtpcPrefs> => {
    const cleanPatch: HtpcPrefsPatch = {
      ...(patch.htpcMode !== undefined ? {htpcMode: patch.htpcMode} : {}),
      ...(patch.startFullscreen !== undefined ? {startFullscreen: patch.startFullscreen} : {}),
      ...(patch.audioPassthrough !== undefined ? {audioPassthrough: patch.audioPassthrough} : {}),
      ...(patch.passthroughCodecs !== undefined
        ? {passthroughCodecs: sanitizePassthroughCodecs(patch.passthroughCodecs)}
        : {}),
      ...(patch.audioExclusive !== undefined ? {audioExclusive: patch.audioExclusive} : {}),
    };
    const raw = await invoke<Partial<HtpcPrefs>>('desktop_htpc_set_prefs', {patch: cleanPatch});
    const prefs = normalizeHtpcPrefs(raw);
    const fullscreen = await invoke<boolean>('desktop_window_get_fullscreen').catch(() => snapshot.fullscreen);
    syncAudio(prefs);
    publish({
      ...snapshot,
      prefs,
      fullscreen: Boolean(fullscreen),
      ready: true,
    });
    return prefs;
  };

  const toggleHtpcMode = () => setPrefs({htpcMode: !snapshot.prefs.htpcMode});

  const setFullscreen = async (fullscreen: boolean): Promise<boolean> => {
    const actual = await invoke<boolean>('desktop_window_set_fullscreen', {fullscreen}).catch(() => fullscreen);
    const nextFs = Boolean(actual);
    if (nextFs !== snapshot.fullscreen) {
      publish({...snapshot, fullscreen: nextFs});
    }
    return nextFs;
  };

  const toggleFullscreen = () => setFullscreen(!snapshot.fullscreen);

  const togglePassthroughCodec = (codec: PassthroughCodec): Promise<HtpcPrefs> => {
    const current = new Set(snapshot.prefs.passthroughCodecs);
    if (current.has(codec)) {
      current.delete(codec);
    } else {
      current.add(codec);
    }
    const ordered = ALLOWED_PASSTHROUGH_CODECS.filter(c => current.has(c));
    return setPrefs({passthroughCodecs: ordered});
  };

  const setMenuOpen = (open: boolean) => {
    if (snapshot.menuOpen === open) return;
    publish({...snapshot, menuOpen: open});
  };

  const toggleMenu = () => setMenuOpen(!snapshot.menuOpen);

  const setGamepadConnected = (connected: boolean) => {
    if (snapshot.gamepadConnected === connected) return;
    publish({...snapshot, gamepadConnected: connected});
  };

  const quit = async () => {
    await invoke<void>('desktop_app_quit').catch(() => {});
  };

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    setPrefs,
    toggleHtpcMode,
    setFullscreen,
    toggleFullscreen,
    togglePassthroughCodec,
    setMenuOpen,
    toggleMenu,
    setGamepadConnected,
    quit,
  });
}
