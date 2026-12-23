import {useEffect, useRef} from 'react';
import {Keyboard, Platform} from 'react-native';
import {useTVKeyEvent} from '../../platform/tv-keys';
import type {FocusAddress} from './registry';
import {useOptionalFocusRegistry} from './FocusRegion';

/** How long focus must have rested on a control for a press to count as made there: a press can be reported after the move
 * it caused, so the one that brought focus here may still be to come. */
const restedMs = 300;
/** How long a move may take to be reported before the press counts as refused. */
const refusedMs = 150;

/**
 * Fire TV takes a control's next-focus link at the moment it is sent, and drops it without a word when the control it
 * names can't take focus yet (a button enabled as an address is typed, a server row drawn as its list arrives). The link
 * reads as sent, so it is not sent again while focus stays where it is, and the press goes nowhere every time. When a
 * press in `key`'s direction leaves focus on `from`, `move` asks for the target itself: that request waits until the
 * target can take focus. While the system keyboard is up the keys are its own. The other TVs read the link as the key is pressed and need none.
 */
export function useRefusedMove(key: 'up' | 'down' | 'left' | 'right', from: FocusAddress | undefined, move: () => boolean): void {
  const registry = useOptionalFocusRegistry(), latest = useRef({from, move});
  latest.current = {from, move};
  const applies = (Platform.OS as string) === 'kepler' && !!registry && from !== undefined;
  const arrived = useRef(0), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!applies || !registry) return;
    let epoch = registry.focusEpoch();
    const off = registry.subscribe(() => {if (registry.focusEpoch() !== epoch) {epoch = registry.focusEpoch(); arrived.current = Date.now();}});
    return () => {off(); clearTimeout(timer.current);};
  }, [applies, registry]);
  useTVKeyEvent(event => {
    if (!applies || !registry || Keyboard.isVisible() || event.key !== key || event.phase !== 'press') return;
    const epoch = registry.focusEpoch(), here = () => {
      const at = registry.capture(), want = latest.current.from;
      return !!at && !!want && at.regionId === want.regionId && at.childId === want.childId && registry.focusEpoch() === epoch;
    };
    if (!here() || Date.now() - arrived.current < restedMs) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {if (here()) latest.current.move();}, refusedMs);
  });
}
