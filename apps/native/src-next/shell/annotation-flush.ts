import {AppState} from 'react-native';
import {NATIVE_OFFLINE_ANNOTATION_AUTHORING} from '../screens/read/annotation-authoring';
import {NativeAnnotationSync} from '../screens/read/annotation-sync';
import type {NativeShellBootstrapContext} from './bootstrap';

type Reachability = Readonly<{getSnapshot: () => 'reachable' | 'unreachable'; subscribe: (listener: () => void) => () => void}>;

/**
 * Sends the highlights and notes a reader could not deliver, without waiting for a book to be opened
 * again: when this viewer's shell starts, when the server answers again, and when the app returns to
 * the front. With nothing queued this reads one record on the device and asks the server nothing.
 *
 * An open reader sends its own edits too. The merge reads the server's set before each write and
 * treats an entry that already holds the edit as sent, so the two never store an edit twice.
 */
export function bindNativeAnnotationFlush(context: NativeShellBootstrapContext, reachability: Reachability,
  sync: Pick<NativeAnnotationSync, 'flush' | 'dispose'> = new NativeAnnotationSync(context)): () => void {
  if (!NATIVE_OFFLINE_ANNOTATION_AUTHORING) return () => sync.dispose();
  const flush = () => {
    if (AppState.currentState === 'active' && reachability.getSnapshot() === 'reachable') void sync.flush().catch(() => {});
  };
  let last = reachability.getSnapshot();
  const offReachable = reachability.subscribe(() => {
    const next = reachability.getSnapshot(), returned = next === 'reachable' && last !== 'reachable';
    last = next;
    if (returned) flush();
  });
  const app = AppState.addEventListener('change', value => {if (value === 'active') flush();});
  flush();
  return () => {offReachable(); app.remove(); sync.dispose();};
}
