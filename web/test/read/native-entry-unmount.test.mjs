import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {transformSync} from 'rolldown/utils';
import {ReadingError} from '@portico/client-core';
import {createRenderer, one, tree, tick} from '../helpers/interaction-harness.mjs';
import {bindReadingProgress} from '../../src/screens/read/progress.ts';

async function loadEntryModule(given) {
  const file = new URL('../../src/screens/read/native/entry.tsx', import.meta.url);
  const transformed = transformSync(file.pathname, await readFile(file, 'utf8'), {jsx: {runtime: 'classic'}});
  if (transformed.errors.length) throw new Error(JSON.stringify(transformed.errors));
  const code = transformed.code
    .replace(/import\s+["'][^"']+["'];/g, '')
    .replace(/import\s+([\s\S]*?)\s+from\s+["']([^"']+)["'];/g, (_, names, source) => {
      const bind = names.trim().replace(/\bas\b/g, ':');
      if (!bind.startsWith('{')) {
        const comma = bind.indexOf(',');
        if (comma < 0) return `const ${bind} = modules[${JSON.stringify(source)}].default;`;
        return `const ${bind.slice(0, comma)} = modules[${JSON.stringify(source)}].default; const ${bind.slice(comma + 1)} = modules[${JSON.stringify(source)}];`;
      }
      return `const ${bind} = modules[${JSON.stringify(source)}];`;
    });
  const inert = new Proxy(function () {}, {get: (_, k) => (k === 'then' ? undefined : inert), apply: () => undefined});
  const modules = new Proxy(given, {get: (target, k) => (k in target ? target[k] : inert)});
  new Function('modules', 'const React = modules.react.default;\n' + code)(modules);
}

async function nativeFixture(t, {saveProgress, saved = 'dark'}) {
  const h = createRenderer(), listeners = new Set(), order = [];
  const posted = [];
  let snapshot = {status: 'ready', preferences: {theme: saved}, sourceId: 'src', sourceRevision: 'rev', location: {format: 'pdf', page: 0, progression: 0}};
  const controller = {
    getSnapshot: () => snapshot,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  let connectionFailed = 0, guestDisposed = 0, readerDisposed = 0;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = {ReactNativeWebView: {postMessage: message => posted.push(JSON.parse(message))}};
  globalThis.document = {
    getElementById: () => ({}),
    documentElement: {dataset: {}, style: {removeProperty() {}}},
    body: {style: {removeProperty() {}}},
  };
  let rootElement = null;
  await loadEntryModule({
    react: h.react,
    'react-dom/client': {
      createRoot: () => ({
        render(el) { rootElement = el; },
        unmount() {},
      }),
    },
    '@portico/client-core': {
      connectReadingHost: () => ({
        ready,
        failed() { connectionFailed++; },
        dispose() {},
      }),
      readingPreferences: () => ({theme: saved}),
    },
    '@portico/reader-core': {
      createReadingPublication: async () => ({
        format: 'pdf',
        signal: new AbortController().signal,
        resumeLocation: () => undefined,
        dispose() { order.push('publication:dispose'); },
      }),
      createEpubAdapter: () => ({}),
      createPdfAdapter: () => ({}),
      createComicAdapter: () => ({}),
    },
    '@i18n': {defaultI18n: {t: key => key}},
    '../../../kit/Icon': {IconSprite: 'IconSprite'},
    '../../../kit/states': {StateView: 'StateView'},
    '../ReaderBook': {ReaderBook: 'ReaderBook', readerNear: () => undefined},
    '../preferences': {
      bindReadPreferences: () => ({
        controller,
        dispose: async () => { readerDisposed++; order.push('reader:dispose'); },
      }),
    },
    '../progress': {bindReadingProgress},
    '../fonts': {loadReadFonts: async () => ({fonts: {}, dispose() {}})},
    '../pdf-worker': {readerPdfAdapterOptions: {}},
    '../entry.module.css': {default: {host: 'host'}},
  });
  t.after(() => {
    h.dispose();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  });
  const guest = {
    session: {
      manifest: {sessionId: 'read', sourceId: 'src', revision: 'rev', metadata: {}},
      signal: new AbortController().signal,
      saveProgress,
    },
    initialProgress: {progress: {revision: 1, stale: false, location: {format: 'pdf', pageIndex: 0, progression: 0}}},
    preferences: {getSnapshot: () => ({}), subscribe: () => () => {}},
    crease: undefined,
    saveHighlights: false,
    hintSeen: true,
    onActive: () => () => {},
    onCrease: () => () => {},
    back: async () => {},
    openSettings: async () => {},
    dispose() { guestDisposed++; order.push('guest:dispose'); },
  };
  const render = () => tree(h.render(() => rootElement));
  render();
  resolveReady(guest);
  await tick(); render(); await tick(); render();
  assert.ok(one(render(), 'ReaderBook'), 'NativeReading mounted ReaderBook');
  return {
    render,
    order,
    unmount: () => h.dispose(),
    posted,
    theme: () => globalThis.document.documentElement.dataset.readingTheme,
    choose(theme) {
      snapshot = {...snapshot, preferences: {theme}};
      for (const fn of [...listeners]) fn();
    },
    move(page) {
      snapshot = {...snapshot, location: {format: 'pdf', page, progression: page / 10}};
      for (const fn of listeners) fn();
    },
    stats: () => ({connectionFailed, guestDisposed, readerDisposed}),
  };
}

test('A3 P1-10: NativeReading flushes progress.stop() on unmount BEFORE retiring authority or disposing reader', async t => {
  const saved = [];
  let finishSave;
  const f = await nativeFixture(t, {
    saveProgress: request => new Promise(resolve => {
      saved.push(request.location.pageIndex);
      f.order.push('save:start');
      finishSave = () => {
        f.order.push('save:done');
        resolve({saved: true, progress: {revision: request.expectedRevision + 1}});
      };
    }),
  });
  // Turn page 200ms before unmount (still inside debounce window — nothing saved yet).
  f.move(4);
  assert.deepEqual(saved, []);
  // Unmount (hardware Back / swipe-back) must flush page 4 BEFORE reader/guest disposal!
  f.unmount();
  await tick();
  assert.deepEqual(saved, [4], 'unmount flushed pending page 4 while progressAuthority was still live');
  assert.deepEqual(f.order, ['save:start'], 'reader and guest wait for progress.stop() before disposing');
  finishSave();
  await tick();
  assert.deepEqual(f.order, ['save:start', 'save:done', 'reader:dispose', 'publication:dispose', 'guest:dispose']);
  assert.equal(f.stats().connectionFailed, 0);
});

test('A3 P1-10: transient 503 and sync_pending saveProgress errors keep NativeReading open; 401 still fails cleanly', async t => {
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  let nextError = new ReadingError('unavailable', 503);
  const f = await nativeFixture(t, {
    saveProgress: async () => { throw nextError; },
  });
  t.mock.timers.enable({apis: ['setTimeout']});

  // Transient 503 -> must NOT call connection.failed() or replace ReaderBook with StateView!
  f.move(2);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(f.stats().connectionFailed, 0, 'transient 503 must not kill open reader');
  assert.ok(one(f.render(), 'ReaderBook'), 'ReaderBook stays mounted after transient 503');

  // Offline OutboxWaiting (sync_pending) -> must NOT call connection.failed()!
  nextError = new ReadingError('sync_pending');
  f.move(3);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(f.stats().connectionFailed, 0, 'sync_pending must not kill open reader');
  assert.ok(one(f.render(), 'ReaderBook'), 'ReaderBook stays mounted on sync_pending');

  // Fatal 401 unauthorized -> MUST call connection.failed() and render StateView.
  nextError = new ReadingError('unauthorized', 401);
  f.move(4);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(f.stats().connectionFailed, 1, 'fatal 401 calls connection.failed()');
  assert.ok(one(f.render(), 'StateView'), 'fatal 401 transitions to StateView');
});

test('the app is told the theme on the page at the start and whenever one is chosen in the book', async t => {
  const f = await nativeFixture(t, {saveProgress: async () => ({saved: false}), saved: 'light'});
  assert.deepEqual(f.posted, [{kind: 'reader-theme', theme: 'light'}], 'the saved theme, once');
  f.choose('black'); f.move(3); f.choose('sepia');
  assert.deepEqual(f.posted.slice(1).map(message => message.theme), ['black', 'sepia'], 'only when it changes');
  assert.equal(f.theme(), 'sepia', 'the document behind the page follows it too');
  f.unmount(); f.choose('dark');
  assert.equal(f.posted.length, 3, 'a closed book says nothing');
});
