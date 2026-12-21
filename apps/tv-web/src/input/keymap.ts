/**
 * The remote's keys, and how each television family's key events name them.
 *
 * A TV browser delivers every remote button as a DOM key event, but the families disagree on the
 * codes: Back is 461 on LG webOS and 10009 on Samsung Tizen, Xbox's legacy web runtime sends its
 * controller as codes 195-218, and a desktop keyboard sends Escape. A keymap turns one family's
 * codes into one vocabulary (`RemoteKey`); everything after that (`remote.ts`) is shared.
 *
 * Keymaps are matched on `KeyboardEvent.keyCode` first, because TV remotes send codes their
 * engines give no `key` name, then on `KeyboardEvent.key`.
 */
export type Direction = 'up' | 'down' | 'left' | 'right';

export type RemoteKey =
  | Direction
  | 'select'
  /** Back: the Back ladder (`BackHandler`), then the app closes when nothing takes it. */
  | 'back'
  /** The options key (≡ on a remote or controller): the focused control's menu. Not Back. */
  | 'options'
  | 'playPause' | 'play' | 'pause' | 'stop' | 'fastForward' | 'rewind' | 'next' | 'previous'
  | 'channelUp' | 'channelDown'
  | 'red' | 'green' | 'yellow' | 'blue' | 'info';

export type TvKeymap = Readonly<{
  /** `KeyboardEvent.keyCode` → key. */
  codes: Readonly<Record<number, RemoteKey>>;
  /** `KeyboardEvent.key` → key, for keys with no code entry. */
  keys?: Readonly<Record<string, RemoteKey>>;
}>;

export const DIRECTIONS: readonly Direction[] = ['up', 'down', 'left', 'right'];
export const isDirection = (key: RemoteKey): key is Direction => key === 'up' || key === 'down' || key === 'left' || key === 'right';

/** Key codes a text field edits with itself while someone types (`fields.ts`). */
export const TEXT_EDITING_CODES: ReadonlySet<number> = new Set([8, 32, 37, 39, 46]);

/** Any browser with a keyboard: arrows, Enter (OK), Escape or Backspace (Back), media keys. */
export const standardKeymap: TvKeymap = Object.freeze({
  codes: Object.freeze({
    37: 'left', 38: 'up', 39: 'right', 40: 'down',
    13: 'select',
    27: 'back', 8: 'back',
    32: 'playPause',
    93: 'options',
    179: 'playPause', 178: 'stop', 176: 'next', 177: 'previous',
    33: 'channelUp', 34: 'channelDown',
  } satisfies Record<number, RemoteKey>),
  keys: Object.freeze({
    ArrowLeft: 'left', ArrowUp: 'up', ArrowRight: 'right', ArrowDown: 'down',
    Enter: 'select', Escape: 'back', Backspace: 'back', GoBack: 'back', BrowserBack: 'back',
    ContextMenu: 'options',
    MediaPlayPause: 'playPause', MediaPlay: 'play', MediaPause: 'pause', MediaStop: 'stop',
    MediaFastForward: 'fastForward', MediaRewind: 'rewind', MediaTrackNext: 'next', MediaTrackPrevious: 'previous',
    ChannelUp: 'channelUp', ChannelDown: 'channelDown',
    ColorF0Red: 'red', ColorF1Green: 'green', ColorF2Yellow: 'yellow', ColorF3Blue: 'blue', Info: 'info',
  } satisfies Record<string, RemoteKey>),
});

/** LG webOS remotes (and the Magic Remote's buttons): Back 461, the W3C media codes, colours 403-406. */
export const webosKeymap: TvKeymap = Object.freeze({
  codes: Object.freeze({
    461: 'back',
    415: 'play', 19: 'pause', 413: 'stop', 417: 'fastForward', 412: 'rewind',
    403: 'red', 404: 'green', 405: 'yellow', 406: 'blue', 457: 'info',
  } satisfies Record<number, RemoteKey>),
});

/**
 * Samsung Tizen remotes: Back 10009, play/pause 10252, Tools (the options key) 10135. Media,
 * colour and channel keys reach an app only after `tizen.tvinputdevice.registerKeyBatch`, which
 * the Tizen adapter does in `start()`.
 */
export const tizenKeymap: TvKeymap = Object.freeze({
  codes: Object.freeze({
    10009: 'back', 10252: 'playPause', 10135: 'options',
    415: 'play', 19: 'pause', 413: 'stop', 417: 'fastForward', 412: 'rewind',
    10232: 'previous', 10233: 'next',
    427: 'channelUp', 428: 'channelDown',
    403: 'red', 404: 'green', 405: 'yellow', 406: 'blue', 457: 'info',
  } satisfies Record<number, RemoteKey>),
});

/**
 * Xbox, where the controller arrives as key codes (Edge's gamepad-as-keyboard mode, 195-218).
 * WebView2 hosts that expose the controller through the Gamepad API instead are read by
 * `gamepad.ts`; an Xbox adapter normally enables both.
 */
export const xboxKeymap: TvKeymap = Object.freeze({
  codes: Object.freeze({
    195: 'select', 196: 'back', 197: 'playPause', 198: 'options',
    199: 'next', 200: 'previous', 201: 'rewind', 202: 'fastForward',
    203: 'up', 204: 'down', 205: 'left', 206: 'right',
    207: 'options', 208: 'info',
    211: 'up', 212: 'down', 213: 'right', 214: 'left',
  } satisfies Record<number, RemoteKey>),
  keys: Object.freeze({
    GamepadA: 'select', GamepadB: 'back', GamepadX: 'playPause', GamepadY: 'options',
    GamepadDPadUp: 'up', GamepadDPadDown: 'down', GamepadDPadLeft: 'left', GamepadDPadRight: 'right',
    GamepadLeftThumbstickUp: 'up', GamepadLeftThumbstickDown: 'down', GamepadLeftThumbstickLeft: 'left', GamepadLeftThumbstickRight: 'right',
    GamepadMenu: 'options', GamepadView: 'info',
    GamepadLeftShoulder: 'previous', GamepadRightShoulder: 'next', GamepadLeftTrigger: 'rewind', GamepadRightTrigger: 'fastForward',
  } satisfies Record<string, RemoteKey>),
});

/** One keymap made of several; a later map's entry wins over an earlier one's for the same code. */
export function mergeKeymaps(...maps: readonly TvKeymap[]): TvKeymap {
  const codes: Record<number, RemoteKey> = {}, keys: Record<string, RemoteKey> = {};
  for (const map of maps) {
    Object.assign(codes, map.codes);
    if (map.keys) Object.assign(keys, map.keys);
  }
  return Object.freeze({codes: Object.freeze(codes), keys: Object.freeze(keys)});
}

/** The remote key a key event names under `keymap`, if any. */
export function remoteKeyOf(keymap: TvKeymap, event: Readonly<{keyCode?: number; which?: number; key?: string}>): RemoteKey | undefined {
  const code = event.keyCode || event.which || 0;
  return (code ? keymap.codes[code] : undefined) ?? (event.key ? keymap.keys?.[event.key] : undefined);
}
