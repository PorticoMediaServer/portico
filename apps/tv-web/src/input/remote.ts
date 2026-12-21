/**
 * The remote, whatever it arrives as (key events under a family's keymap, a game controller, a
 * platform's own key API): one dispatcher, so every input source behaves the same.
 *
 * - The arrows move focus (`focus/engine.ts`) and are reported to `useTVEventHandler` listeners
 *   (the seek bar, the guide, rows that glide differently while a key is held).
 * - OK presses the focused control; held for half a second it is the control's long press (Hold OK
 *   opens a card's menu), reported as `longSelect` only when the control took it. A control with no
 *   long press, or one that lost focus while OK was held, gets no long press; the first still gets
 *   its press on release.
 * - Back runs React Native's `hardwareBackPress` handlers (`kit/navigation/back.ts` walks the app's
 *   Back ladder: overlays, the player, pages, the rail, Home). When nothing takes it, the platform
 *   adapter closes the app.
 * - Options (≡) opens the focused control's menu, as on Android TV and Fire TV.
 * - Play, Pause, Stop, Fast-forward and Rewind go to the playing video's transport handler when
 *   there is one, as on Fire TV (held, Fast-forward and Rewind keep skipping), else to the
 *   listeners, where Fast-forward and Rewind are reported like the arrows.
 *
 * Listeners get the events in the shape the Fire TV app reports them (`apps/vega/src/shims/
 * tv-events.ts`), which is what `tv-key-source` names: a direction on every down while it is held
 * (`eventKeyAction` 0) and once on release (1); any other key once on release, or as a `long…`
 * pair when held. Back is reported as `menu`, the Apple TV vocabulary the shared screens use.
 *
 * Everything outside the browser is given (`RemoteHost`), so this file is tested without one.
 */
import {isDirection, type Direction, type RemoteKey} from './keymap';
import type {PressHandlers} from '../focus/press-registry';

export type RemoteEvent = Readonly<{eventType: string; eventKeyAction?: 0 | 1}>;
export type TransportKey = 'play' | 'pause' | 'playPause' | 'stop' | 'fastForward' | 'rewind' | 'next' | 'previous';

export type RemoteHost = Readonly<{
  /** Moves focus one step; answers whether it moved. */
  move(direction: Direction): boolean;
  /** The focused control's press handlers, and an identity for it. */
  focused(): Readonly<{element: object; handlers?: PressHandlers}> | undefined;
  /** Whether `element` still has focus. */
  stillFocused(element: object): boolean;
  /** Runs the Back ladder; answers whether a screen took it. */
  back(): boolean;
  /** Closes the app (the platform adapter's `exitApp`). */
  exit(): void;
  /** The options key: the focused control's menu. */
  options(): void;
  /** Hands a media key to the playing video; answers whether it took it. */
  transport(key: TransportKey): boolean;
  /** Reports an event to the shared screens' TV listeners. */
  emit(event: RemoteEvent): void;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

export type Remote = Readonly<{
  /** A key went down (`repeat` for the repeats a held key sends). Answers whether it was used. */
  down(key: RemoteKey, repeat?: boolean): boolean;
  /** A key came up. Answers whether it was used. */
  up(key: RemoteKey): boolean;
  /** Forgets held keys (the app went to the background, a field took the keyboard). */
  reset(): void;
}>;

export const LONG_PRESS_MS = 500;

const eventName: Partial<Record<RemoteKey, string>> = {
  select: 'select', back: 'menu',
  playPause: 'playPause', play: 'play', pause: 'pause', stop: 'stop',
  fastForward: 'fastForward', rewind: 'rewind', next: 'next', previous: 'previous',
  channelUp: 'channelUp', channelDown: 'channelDown',
};
const transportKeys: ReadonlySet<RemoteKey> = new Set(['play', 'pause', 'playPause', 'stop', 'fastForward', 'rewind', 'next', 'previous']);
/** Keys that move along the picture: reported on every down while held, like the arrows. */
const scrubKeys: ReadonlySet<RemoteKey> = new Set(['fastForward', 'rewind']);
const longName = (name: string) => 'long' + name.charAt(0).toUpperCase() + name.slice(1);

type Held = {key: RemoteKey; long: boolean; timer: unknown; element?: object; handlers?: PressHandlers};

export function createRemote(host: RemoteHost, longPressMs = LONG_PRESS_MS): Remote {
  const held = new Map<RemoteKey, Held>();
  /** Keys the playing video took on their way down: their release is the video's too. */
  const taken = new Set<RemoteKey>();
  /** Fast-forward and Rewind held while no video takes them: reported like directions. */
  const scrubbing = new Set<RemoteKey>();

  const hold = (key: RemoteKey, onLong?: () => boolean): Held => {
    const name = eventName[key];
    const entry: Held = {key, long: false, timer: undefined};
    entry.timer = host.setTimeout(() => {
      // A control with no long press keeps an ordinary press for the release, and reports no hold:
      // listeners hear a `long…` pair or nothing.
      if (onLong && !onLong()) return;
      entry.long = true;
      if (name) host.emit({eventType: longName(name), eventKeyAction: 0});
    }, longPressMs);
    held.set(key, entry);
    return entry;
  };

  const release = (key: RemoteKey): Held | undefined => {
    const entry = held.get(key);
    held.delete(key);
    if (!entry) return undefined;
    host.clearTimeout(entry.timer);
    const name = eventName[key];
    if (name) host.emit(entry.long ? {eventType: longName(name), eventKeyAction: 1} : {eventType: name});
    return entry;
  };

  return {
    down(key, repeat = false) {
      if (isDirection(key)) {
        host.emit({eventType: key, eventKeyAction: 0});
        host.move(key);
        return true;
      }
      // The playing video takes its keys as they go down; a held Fast-forward or Rewind keeps
      // skipping, a held Play does not toggle again.
      if (transportKeys.has(key)) {
        if (taken.has(key) && repeat && !scrubKeys.has(key)) return true;
        if (host.transport(key as TransportKey)) {taken.add(key); return true;}
      }
      if (scrubKeys.has(key)) {
        scrubbing.add(key);
        host.emit({eventType: key, eventKeyAction: 0});
        return true;
      }
      // A held key repeats its down; only the first one starts the hold.
      if (held.has(key)) return true;
      if (key === 'select') {
        const focused = host.focused();
        focused?.handlers?.pressIn();
        // The long press belongs to the control OK went down on, and only while it keeps focus.
        const entry = hold(key, () => !!focused && host.stillFocused(focused.element) && focused.handlers?.longPress() === true);
        entry.element = focused?.element;
        entry.handlers = focused?.handlers;
        return true;
      }
      if (key === 'back' || key === 'options' || eventName[key]) {hold(key); return true;}
      return false;
    },
    up(key) {
      if (isDirection(key)) {
        host.emit({eventType: key, eventKeyAction: 1});
        return true;
      }
      if (taken.delete(key)) return true;
      if (scrubbing.delete(key)) {
        host.emit({eventType: key, eventKeyAction: 1});
        return true;
      }
      if (!held.has(key)) return false;
      if (key === 'select') {
        const entry = release(key)!;
        entry.handlers?.pressOut();
        if (!entry.long && entry.element && host.stillFocused(entry.element)) entry.handlers?.press();
        return true;
      }
      const entry = release(key);
      if (!entry || entry.long) return true;
      if (key === 'back' && !host.back()) host.exit();
      else if (key === 'options') host.options();
      return true;
    },
    reset() {
      for (const entry of held.values()) {
        host.clearTimeout(entry.timer);
        // A control pressed in when the keys were lost comes back out.
        entry.handlers?.pressOut();
      }
      held.clear();
      taken.clear();
      scrubbing.clear();
    },
  };
}
