import '../src/platform/polyfills.ts';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AppSessionStore, type AppSessionRecord} from '@core/app-sessions.ts';
import {presentError} from '@core/presentation/errors.ts';
import {RouteError} from '@core/route-identity.ts';
import {savedConnectionDamaged, SessionRefreshError} from '@core/server-connections.ts';
import {BrowserProtectedStore, readEntryAppSessions} from '../src/platform/server-connections.ts';
import {retireOrdinarySecurityOpening} from '../src/platform/account-security-journal.ts';
import {installInsecureContextFallbacks} from '../src/platform/polyfills.ts';
import {savedSignInUnusable} from '../src/shell/connection-retry.ts';

function replace(t: TestContext, key: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {configurable: true, value});
  t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else delete (globalThis as Record<string, unknown>)[key]; });
}

function fakeVaultIndexedDB(options: {
  keyError?: DOMException;
  keyResultGetter?: () => unknown;
  initial?: Map<string, unknown>;
}) {
  const data = options.initial ?? new Map<string, unknown>();
  let keyFailed = !!options.keyError || !!options.keyResultGetter;
  const openCalls: string[] = [];
  const factory = {
    open(name: string) {
      openCalls.push(name);
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        const db = {
          close() {},
          transaction(_storeName: string, mode: IDBTransactionMode) {
            const tx: Record<string, unknown> = {durability: mode === 'readwrite' ? 'strict' : 'default'};
            let aborted = false;
            tx.abort = () => {
              if (aborted) return;
              aborted = true;
              queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.());
            };
            const store = {
              get(k: string) {
                const r: Record<string, unknown> = {};
                if (k === 'key' && keyFailed && options.keyResultGetter) {
                  Object.defineProperty(r, 'result', {get: options.keyResultGetter});
                } else {
                  r.result = data.get(k);
                }
                queueMicrotask(() => {
                  if (aborted) return;
                  if (k === 'key' && keyFailed && options.keyError) {
                    r.error = options.keyError;
                    tx.error = options.keyError;
                    (r.onerror as (() => void) | undefined)?.();
                    (tx.onerror as (() => void) | undefined)?.();
                    return;
                  }
                  (r.onsuccess as (() => void) | undefined)?.();
                });
                return r;
              },
              put(v: unknown, k: string) {
                data.set(k, v);
                if (k === 'key') keyFailed = false;
                return {};
              },
              delete(k: string) {
                data.delete(k);
                return {};
              },
            };
            tx.objectStore = () => store;
            queueMicrotask(() => {
              queueMicrotask(() => {
                if (!aborted) (tx.oncomplete as (() => void) | undefined)?.();
              });
            });
            return tx;
          },
        };
        req.result = db;
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  };
  return {factory, data, openCalls};
}

test('IndexedDB CryptoKey deserialization failures classify as damaged and allow a fresh save to replace them', async t => {
  for (const mode of ['onerror-DataError', 'onerror-DataCloneError', 'getter-DataCloneError'] as const) {
    await t.test(mode, async child => {
      const nav = {} as Navigator;
      installInsecureContextFallbacks({crypto: globalThis.crypto, navigator: nav});
      replace(child, 'navigator', nav);
      const fake = fakeVaultIndexedDB(
        mode === 'onerror-DataError' ? {keyError: new DOMException('Unwrap failed', 'DataError')}
          : mode === 'onerror-DataCloneError' ? {keyError: new DOMException('Keychain unavailable', 'DataCloneError')}
          : {keyResultGetter: () => { throw new DOMException('Keychain unavailable', 'DataCloneError'); }},
      );
      replace(child, 'indexedDB', fake.factory);
      const store = new BrowserProtectedStore<{value: string}>('portico.test-vault.v1');
      await assert.rejects(store.read(), error => savedConnectionDamaged(error), 'damaged stored key reports invalid_saved_connection');
      await store.change(current => {
        assert.equal(current, undefined, 'change treats a damaged stored key as absent');
        return {value: 'fresh-sign-in'};
      });
      assert.deepEqual(await store.read(), {value: 'fresh-sign-in'});
    });
  }
});

test('readEntryAppSessions treats invalid_saved_connection as empty while preserving transient storage errors', async () => {
  const damaged = new AppSessionStore({
    read: async () => { throw new RouteError('invalid_saved_connection', 'Saved server credentials are incomplete.'); },
    change: async () => {},
  });
  assert.deepEqual(await readEntryAppSessions(damaged), {version: 1, revision: 0, servers: []});

  const busy = new AppSessionStore({
    read: async () => { throw new Error('The saved server connection could not be read or written.'); },
    change: async () => {},
  });
  await assert.rejects(readEntryAppSessions(busy), /could not be read or written/);
});

test('savedSignInUnusable routes unrenewable sessions to sign-in and TimeoutError classifies as retryable timeout', () => {
  assert.equal(savedSignInUnusable(new SessionRefreshError('refresh_unavailable', 'unrenewable', false)), 'kept');
  assert.equal(savedSignInUnusable(new SessionRefreshError('refresh_unsupported', 'unsupported', false, 404)), 'kept');
  assert.equal(savedSignInUnusable(new SessionRefreshError('refresh_unavailable_now', 'busy', false, 503)), undefined);
  assert.equal(presentError(new DOMException('The operation timed out.', 'TimeoutError'), 'generic').category, 'timeout');
});

test('retireOrdinarySecurityOpening does not mint a tab id or open IndexedDB on a fresh tab', async t => {
  const writes: string[] = [];
  const fakeIdb = fakeVaultIndexedDB({});
  replace(t, 'isSecureContext', true);
  replace(t, 'indexedDB', fakeIdb.factory);
  replace(t, 'sessionStorage', {
    getItem: () => null,
    setItem: (k: string) => { writes.push(k); },
  });
  const nav = {} as Navigator;
  installInsecureContextFallbacks({crypto: globalThis.crypto, navigator: nav});
  replace(t, 'navigator', nav);
  await retireOrdinarySecurityOpening();
  assert.deepEqual(writes, [], 'fresh tab must not allocate a security journal tab key');
  assert.deepEqual(fakeIdb.openCalls, [], 'fresh tab must not create an orphaned IndexedDB database');
});

test('fallback per-tab lock honors AbortSignal while waiting behind a held lock', async t => {
  const nav = {} as Navigator;
  installInsecureContextFallbacks({crypto: globalThis.crypto, navigator: nav});
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const first = nav.locks.request('contended-lock', () => held);
  const controller = new AbortController();
  const second = nav.locks.request('contended-lock', {signal: controller.signal}, async () => 'never');
  controller.abort(new DOMException('Timed out', 'TimeoutError'));
  await assert.rejects(second, {name: 'TimeoutError'});
  release();
  await first;
  assert.equal(await nav.locks.request('contended-lock', async () => 'recovered'), 'recovered');
});

test('BootstrapContent boot redirects suppress view transitions and guard against stalled navigation', () => {
  const source = readFileSync(new URL('../src/shell/BootstrapState.tsx', import.meta.url), 'utf8');
  assert.match(source, /resolvedLocation\s*\?\?\s*state\.location/, 'BootstrapContent must gate on the committed resolvedLocation so pending redirects do not mount Home');
  assert.match(source, /viewTransition:\s*false/, 'boot redirects must not start a View Transition behind #boot');
  assert.match(source, /router\.navigate\(target\)\.catch\(/, 'boot redirects must recover if router navigation rejects');
  assert.match(source, /entryTransition/, 'transient entry navigation must not flash Home or retire #boot early');
});
