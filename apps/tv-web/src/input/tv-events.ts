/**
 * Where the remote's events meet React Native's TV APIs (`shims/react-native.ts`):
 *
 * - `useTVEventHandler` / `TVEventHandler.addListener` listeners hear every event the remote
 *   dispatcher reports (`remote.ts`).
 * - `BackHandler.addEventListener('hardwareBackPress')` handlers are asked about Back, newest
 *   first, as React Native asks them; the first that answers `true` has taken it.
 */
import type {RemoteEvent} from './remote';

export type TVRemoteEvent = RemoteEvent & {tag?: number};
type Listener = (event: TVRemoteEvent) => void;
type BackHandler = () => boolean | null | undefined;

const listeners = new Set<Listener>();
const backHandlers: BackHandler[] = [];

export function addTVListener(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitTVEvent(event: TVRemoteEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (error) {
      // One screen's failure must not keep the key from the others.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

export function addBackHandler(handler: BackHandler): {remove(): void} {
  backHandlers.push(handler);
  return {
    remove() {
      const index = backHandlers.lastIndexOf(handler);
      if (index >= 0) backHandlers.splice(index, 1);
    },
  };
}

/** Asks the Back handlers, newest first. Answers whether one took Back. */
export function runBackHandlers(): boolean {
  for (const handler of [...backHandlers].reverse()) {
    if (handler() === true) return true;
  }
  return false;
}
