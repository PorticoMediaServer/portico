/**
 * Connects every input source to the one remote dispatcher (`input/remote.ts`): the family's key
 * codes, a game controller, a pointing remote, a platform's own key and media APIs. Every key passes
 * the text-field gate (`input/fields.ts`) on the way, so a field being typed in keeps its keys
 * whichever source they came from.
 */
import {focusElement, move} from '../focus/engine';
import {pressHandlers} from '../focus/press-registry';
import {createFieldGate} from '../input/fields';
import {installGamepadInput} from '../input/gamepad';
import {installKeyboardInput, installPointerFocus} from '../input/keyboard';
import {createRemote, type Remote} from '../input/remote';
import {emitTVEvent, runBackHandlers} from '../input/tv-events';
import {platform} from '../platform/active';
import {dispatchTransportKey} from '../sdk/w3cmedia';
import {dispatchMenuKey} from '../../../vega/src/overrides/native-next/platform/menu-key';

export function createAppRemote(): Remote {
  return createRemote({
    move,
    focused: () => {
      const element = document.activeElement;
      if (!(element instanceof HTMLElement) || element === document.body) return undefined;
      return {element, handlers: pressHandlers(element)};
    },
    stillFocused: element => document.activeElement === element,
    back: runBackHandlers,
    exit: () => platform.exitApp(),
    options: () => { dispatchMenuKey({eventType: 'context_menu', eventKeyAction: 1}); },
    transport: dispatchTransportKey,
    emit: emitTVEvent,
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}

/** Starts every input source the platform has. Answers a function that stops them. */
export function startInput(remote: Remote = createAppRemote()): () => void {
  const gate = createFieldGate(remote, () => document.activeElement);
  const stops: (() => void)[] = [installKeyboardInput(platform.keymap, gate)];
  if (platform.gamepad) stops.push(installGamepadInput(gate.remote, platform.gamepad));
  if (platform.pointer) stops.push(installPointerFocus(focusElement));
  const keys = platform.subscribePlatformKeys?.((key, phase) => { if (phase === 'down') gate.remote.down(key); else gate.remote.up(key); });
  if (keys) stops.push(keys);
  const media = platform.subscribeSystemMedia?.(command => {
    if (!dispatchTransportKey(command)) emitTVEvent({eventType: command, eventKeyAction: 1});
  });
  if (media) stops.push(media);
  const hidden = () => { if (document.visibilityState === 'hidden') gate.reset(); };
  document.addEventListener('visibilitychange', hidden);
  stops.push(() => document.removeEventListener('visibilitychange', hidden));
  return () => { for (const stop of stops.splice(0)) stop(); };
}
