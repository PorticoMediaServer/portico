/**
 * `@amazon-devices/keplerscript-netmgr-lib`: the network path, as far as a browser can tell. A
 * browser says only whether it is online; the kind of link and the addresses stay unknown, so a
 * change of network is seen as going offline and back.
 */
export type NetInfoState = {
  type: 'unknown' | 'none' | 'wifi' | 'ethernet' | 'cellular';
  isConnected: boolean | null;
  isInternetReachable: boolean | null;
  details: null;
};

function state(): NetInfoState {
  const online = globalThis.navigator?.onLine !== false;
  return {type: online ? 'unknown' : 'none', isConnected: online, isInternetReachable: null, details: null};
}

export function addEventListener(listener: (state: NetInfoState) => void): () => void {
  const changed = () => listener(state());
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  queueMicrotask(changed);
  return () => {
    window.removeEventListener('online', changed);
    window.removeEventListener('offline', changed);
  };
}

export function fetch(): Promise<NetInfoState> {
  return Promise.resolve(state());
}
