// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {standardHomeApp} from './helpers/standard-home-app-harness.mjs';
import type {NativeShellBootstrapContext, RestoredNativeShellRuntime} from '../src-next/shell/bootstrap';

const item = (id: string, title: string, positionMs = 0) => ({
  id, kind: 'movie', libraryId: 'movies', title, durationMs: 180000, images: {},
  state: {watched: false, playCount: 0, favorite: false, inList: false, hidden: false, positionMs},
});

// Live Android pass (13 Dec 2026): Home rows still mounted under another tab report leaving view.
// Re-registering the rows that stay was refused by the selection controller (Home is not current:
// stale-home-context) and each refusal reached the viewer as an "unknown" error toast. Live, an
// expired On Now row (dropped, so left without a registration) did it on the tap to Libraries; a
// Home re-read while Home is away (a freshness event) does the same for every row it changes.
test('Home rows reporting while another page is open raise no error toast, and Home registers them again on return', async () => {
  let reads = 0;
  const app = await standardHomeApp({
    mountUI: false,
    nativeResponse: async (request: {path: string}) => {
      if (request.path !== '/v1/home') return undefined;
      reads++;
      // Each read moves both rows on, as a playback report does on the real server (unchanged rows keep their identity).
      return {status: 200, body: {rows: [
        {id: 'continue', title: 'Continue Watching', shape: 'landscape', items: [item('movie', 'First movie', 12000 + reads * 1000)]},
        {id: 'recently_added', title: 'Recently added', shape: 'poster', items: [item('second', 'Second movie', reads * 1000)]},
      ]}};
    },
  });
  const {restoreNativeShellRuntime} = await import('../src-next/shell/bootstrap');
  const {createNativeShellBindings} = await import('../src-next/shell/assembly');
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...values: unknown[]) => {warnings.push(values.map(String).join(' '));};
  const toasts = () => warnings.filter(line => line.startsWith('portico_error_toast') || line.includes('"origin":"home-registration"'));
  let context: NativeShellBootstrapContext | undefined;
  let runtime: RestoredNativeShellRuntime | undefined;
  try {
    runtime = await restoreNativeShellRuntime(
      value => {context = value; return createNativeShellBindings(value);},
      {onAuthorityEnded() {}},
    );
    assert.ok(runtime && context);
    const shell = context;
    if (!shell.home.getSnapshot().document) await shell.home.revalidate();
    const rows = () => shell.home.getSnapshot().document!.rows;
    const destination = () => {const route = shell.navigation.getSnapshot().route; return route.kind === 'shell' ? route.destination.kind : route.kind;};
    assert.equal(destination(), 'home');
    const [continueRow, recentRow] = rows();
    assert.deepEqual([continueRow?.id, recentRow?.id], ['continue', 'recently_added']);
    runtime.setHomeWindow(continueRow, 0, 0, 0, true);
    runtime.setHomeWindow(recentRow, 1, 0, 0, true);
    assert.equal(runtime.homeMenuRow?.('home-row:recently_added'), recentRow, 'both rows register while Home is on screen');

    shell.navigation.open({kind: 'shell', destination: {kind: 'live'}}, shell.authority());
    assert.equal(destination(), 'live');
    // Home reads itself again while Live TV is open.
    await shell.home.revalidate();
    assert.notEqual(rows()[1], recentRow, 'the re-read brought a new document');
    // The Home tree under Live TV reports a row leaving view.
    runtime.setHomeWindow(continueRow, 0, 0, 0, false);
    assert.deepEqual(toasts(), [], 'no error toast for a Home that is not on screen');

    shell.navigation.open({kind: 'shell', destination: {kind: 'home'}}, shell.authority());
    assert.equal(destination(), 'home');
    assert.equal(runtime.homeMenuRow?.('home-row:recently_added'), rows()[1], 'back on Home, the row that stayed registers against the new document');
    assert.deepEqual(toasts(), []);
  } finally {
    console.warn = warn;
    try {runtime?.dispose();} finally {try {await app.unmount();} finally {app.disposeLoader();}}
  }
});
