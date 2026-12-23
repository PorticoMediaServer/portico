/**
 * A table of messages that is made on its first read. It reads and lists like the plain object it
 * stands for, so callers cannot tell; what they save is building thousands of entries at start-up
 * for a screen that may never open.
 *
 * `one` answers a single message without making the whole table, for tables worked out from another.
 */
export function lazyTable<T extends object>(all: () => T, one?: (id: string) => string | undefined): T {
  const read = one ?? ((id: string) => {
    const table = all() as Record<string, string>;
    return Object.prototype.hasOwnProperty.call(table, id) ? table[id] : undefined;
  });
  const value = (id: string | symbol) => (typeof id === 'string' ? read(id) : undefined);
  return new Proxy({} as T, {
    get: (_target, id) => value(id),
    has: (_target, id) => value(id) !== undefined,
    ownKeys: () => Reflect.ownKeys(all()),
    getOwnPropertyDescriptor: (_target, id) => {
      const text = value(id);
      return text === undefined ? undefined : {configurable: true, enumerable: true, writable: false, value: text};
    },
  });
}

/** Runs `make` once, on the first call. */
export function once<T>(make: () => T): () => T {
  let made: {value: T} | undefined;
  return () => (made ??= {value: make()}).value;
}
