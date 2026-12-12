/** A remote event as the Apple TV build reports it. */
export type TVRemoteEvent = {eventType: string; eventKeyAction?: number; tag?: number; body?: unknown};
export type RawRemoteEvent = {eventType?: string; eventKeyAction?: number; tag?: number; body?: unknown};

// The SDK names keys its own way and reports each press twice (down, then up). The Apple TV
// reports one event for a press and a `long…` pair for a key held down.
// (While something plays, the same keys arrive under other names: `play`, `forward`, `enter`.)
const appleNames: Record<string, string> = {
  playpause: 'playPause', play: 'playPause', pause: 'playPause',
  skip_backward: 'rewind', backward: 'rewind', rewind: 'rewind',
  skip_forward: 'fastForward', forward: 'fastForward', fastforward: 'fastForward',
  enter: 'select', back: 'menu',
};
const HOLD_MS = 500;
/** Keys that move along the picture: the device repeats their "down" while they are held. */
const directions = new Set(['up', 'down', 'left', 'right', 'rewind', 'fastForward']);
const longName = (name: string) => 'long' + name.charAt(0).toUpperCase() + name.slice(1);

/**
 * Translates Vega SDK hardware key events into Apple TV's vocabulary for shared screens:
 * - Physical Menu (`menu` / `context_menu`) is owned separately by `MenuKey` (`menu-key.tsx`)
 *   and must never masquerade as Apple TV's `menu` (Back).
 * - Back pressed while the keyboard owns Back suppresses both the down and its matching release,
 *   even if released after the keyboard-dismiss guard window expires.
 * - Preserves `tag` across direction and non-direction keys.
 */
export function createRemoteEventTranslator(
  emit: (event: TVRemoteEvent) => void,
  keyboardHasBack: () => boolean,
  onKey?: (label: string) => void,
) {
  const held = new Map<string, {timer: ReturnType<typeof setTimeout>; long: boolean}>();
  const suppressed = new Set<string>();

  const translate = (raw: RawRemoteEvent | null | undefined) => {
    if (!raw || typeof raw.eventType !== 'string') return;
    if (raw.eventType === 'menu' || raw.eventType === 'context_menu') return;
    const name = appleNames[raw.eventType] ?? raw.eventType;
    if (raw.eventType === 'back') {
      if (keyboardHasBack()) {
        if (raw.eventKeyAction === 0) {
          const prior = held.get(name);
          if (prior) { clearTimeout(prior.timer); held.delete(name); }
          suppressed.add(name);
        } else if (raw.eventKeyAction === 1) {
          suppressed.delete(name);
        }
        return;
      }
      // A fresh non-keyboard press clears any orphaned suppression from a dropped release,
      // preventing its own release from being swallowed while leaving a hold timer armed.
      if (raw.eventKeyAction === 0) suppressed.delete(name);
      else if (raw.eventKeyAction === 1 && suppressed.delete(name)) return;
    }
    onKey?.(`key ${name}${raw.eventKeyAction === undefined ? '' : ' ' + raw.eventKeyAction}`);
    if (directions.has(name)) {
      emit(raw.eventKeyAction === undefined ? {eventType: name, ...(raw.tag !== undefined ? {tag: raw.tag} : {})} : {...raw, eventType: name, eventKeyAction: raw.eventKeyAction});
      return;
    }
    const tag = raw.tag !== undefined ? {tag: raw.tag} : {};
    if (raw.eventKeyAction === 0) {
      // A held key repeats its "down"; only the first one starts the hold.
      if (held.has(name)) return;
      const key = {long: false, timer: setTimeout(() => { key.long = true; emit({eventType: longName(name), eventKeyAction: 0, ...tag}); }, HOLD_MS)};
      held.set(name, key);
      return;
    }
    if (raw.eventKeyAction === 1) {
      const key = held.get(name);
      held.delete(name);
      if (key) clearTimeout(key.timer);
      emit(key?.long ? {eventType: longName(name), eventKeyAction: 1, ...tag} : {eventType: name, ...tag});
      return;
    }
    emit({eventType: name, ...tag});
  };

  const reset = () => {
    for (const key of held.values()) clearTimeout(key.timer);
    held.clear();
    suppressed.clear();
  };

  return {translate, reset};
}

/**
 * Shares one native hardware-key listener and one translator across every mounted
 * `useTVEventHandler` subscriber so screen transitions and multi-listener screens do not
 * multiply native subscriptions, hold timers, or per-repeat event allocations.
 */
export function createRemoteEventMultiplexer(
  connect: (onRaw: (raw: RawRemoteEvent | null | undefined) => void) => () => void,
  keyboardHasBack: () => boolean,
  onKey?: (label: string) => void,
) {
  const listeners = new Set<(event: TVRemoteEvent) => void>();
  let disconnect: (() => void) | undefined;
  let translator: ReturnType<typeof createRemoteEventTranslator> | undefined;

  const subscribe = (listener: (event: TVRemoteEvent) => void): (() => void) => {
    listeners.add(listener);
    if (!disconnect) {
      const next = createRemoteEventTranslator(
        event => {
          for (const subscriber of [...listeners]) {
            if (listeners.has(subscriber)) subscriber(event);
          }
        },
        keyboardHasBack,
        onKey,
      );
      try {
        disconnect = connect(next.translate);
        translator = next;
      } catch (error) {
        listeners.delete(listener);
        next.reset();
        throw error;
      }
    }
    return () => {
      if (!listeners.delete(listener)) return;
      if (listeners.size === 0 && disconnect) {
        const stop = disconnect;
        const active = translator;
        disconnect = undefined;
        translator = undefined;
        active?.reset();
        stop();
      }
    };
  };

  return {subscribe, listenerCount: () => listeners.size};
}
