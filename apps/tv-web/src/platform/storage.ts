import type {TvWebStorage} from './adapter';

/**
 * The browser's own app storage (`localStorage`): on LG and Samsung sets and in an Xbox app it is
 * private to the app, survives restarts and updates, and is removed with the app. When the
 * platform refuses it (storage full, or turned off), records live in memory for this run only and
 * the store says so (`persistent: false`), so nothing pretends to have been saved for next time.
 */
export function browserStorage(): TvWebStorage {
  try {
    const store = globalThis.localStorage;
    const probe = 'portico.storage-probe';
    store.setItem(probe, '1');
    store.removeItem(probe);
    return Object.freeze({
      getItem: (key: string) => store.getItem(key),
      setItem: (key: string, value: string) => store.setItem(key, value),
      removeItem: (key: string) => store.removeItem(key),
      persistent: true,
    });
  } catch {
    return memoryStorage();
  }
}

/** A store that lasts as long as the page. */
export function memoryStorage(): TvWebStorage {
  const values = new Map<string, string>();
  return Object.freeze({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); },
    persistent: false,
  });
}
