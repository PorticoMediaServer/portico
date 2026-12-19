import type {OverlayReason} from './types';

type Entry = {id: object; dismiss: (reason: OverlayReason) => void; active: () => boolean};
/** Native Back and hardware Escape go to one topmost active surface; closing a lower surface cannot restore focus over it. */
export function createOverlayStack() {
  const entries: Entry[] = [], listeners = new Set<() => void>();
  const changed = () => {for (const listener of [...listeners]) listener();};
  const topActive = (): Entry | undefined => {
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index]!.active()) return entries[index];
    }
    return undefined;
  };
  return {
    register(id: object, dismiss: Entry['dismiss'], active: () => boolean = () => true) {
      const entry = {id, dismiss, active};
      entries.push(entry);
      changed();
      return () => {
        const wasTop = topActive() === entry || entries[entries.length - 1] === entry;
        const index = entries.indexOf(entry);
        if (index >= 0) entries.splice(index, 1);
        if (index >= 0) changed();
        return index >= 0 && wasTop;
      };
    },
    /** Whether any surface is open: what sits under one (a rotating hero) holds still while it is. */
    isOpen: () => entries.length > 0,
    subscribe(listener: () => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
    isTop(id: object) {return topActive()?.id === id;},
    /** The topmost active open surface's id, or undefined when none is active. */
    top: (): object | undefined => topActive()?.id,
    dismiss(reason: OverlayReason) {
      const top = topActive();
      if (!top) return false;
      top.dismiss(reason);
      return true;
    },
  };
}

