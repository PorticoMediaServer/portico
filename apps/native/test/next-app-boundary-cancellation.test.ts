import {formErrorModule} from './helpers/form-error.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {React, fabricHost} from './helpers/fabric-host.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

// Policy: an expected cancellation (AbortError) must never reach the crash page.
let caught = 0;
const reported: string[] = [];
const {AppErrorBoundary} = await screenModule(new URL('../src-next/shell/AppErrorBoundary.tsx', import.meta.url), {
  react: {...React, default: React},
  'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}, Platform: {OS: 'android'}, Text: 'Text'},
  '../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key}},
  '../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: ''})},
  '../kit/states': {StateLayout: 'StateLayout'}, '../kit/controls/FormError': formErrorModule,
  '../kit/theme': {useTheme: () => ({isTV: false, type: {caption: {}}, colors: {danger: 'red'}})},
  '../platform/clipboard': {copyText: async () => {}},
  '../platform/tv-menu': {captureTVMenuKey: () => () => {}},
  '../platform/home-action-diagnostics': {homeActionDiagnostics: {error() {}, cancellationRemount(error: {name: string}, stack: string) {reported.push(`${error.name} ${stack.trim().split('\n')[0]}`);}, lifetime(name: string) {if (name === 'boundary-caught') caught++;}}},
});
const types = (nodes: any[]): string[] => nodes.flatMap(node => [node.type, ...types(node.children ?? [])]);
const abort = () => Object.assign(new Error('native_shell_cancelled'), {name: 'AbortError'});

async function mount(failures: Error[] | (() => Error | undefined)) {
  const host = await fabricHost();
  const Child = () => {const next = typeof failures === 'function' ? failures() : failures.shift(); if (next) throw next; return React.createElement('Text', null, 'ok');};
  try {await host.render(React.createElement(AppErrorBoundary, null, React.createElement(Child)));} catch {/* caught render errors are reported to the host */}
  try {await host.settle();} catch {/* as above */}
  return host;
}

test('an AbortError remounts the tree quietly instead of showing the crash page', async () => {
  // The child keeps failing until the boundary itself has caught it once (React's own replays
  // absorb a fixed number of throws), then renders normally.
  caught = 0; reported.length = 0;
  const host = await mount(() => caught === 0 ? abort() : undefined);
  try {
    const drawn = types(host.root);
    assert.ok(drawn.includes('Text'), 'the children are mounted again');
    assert.equal(drawn.includes('StateLayout'), false, 'no crash page for an expected cancellation');
    assert.equal(reported.length, 1, 'the quiet remount is never silent');
    assert.match(reported[0], /^AbortError (in|at) Child\b/);
  } finally {await host.unmount().catch(() => {});}
});

test('a repeating cancellation and any other error still show the crash page', async () => {
  const looping = await mount(() => abort());
  try {assert.ok(types(looping.root).includes('StateLayout'), 'a cancellation loop is a real failure');} finally {await looping.unmount().catch(() => {});}
  reported.length = 0;
  const real = await mount(() => new Error('boom'));
  try {assert.ok(types(real.root).includes('StateLayout')); assert.equal(reported.length, 0, 'only cancellations are reported as quiet remounts');} finally {await real.unmount().catch(() => {});}
});

test('TV AppErrorBoundary retries on first crash Back/Menu, then releases Menu and yields Back to OS on repeated crash within 10s', async () => {
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  const menuLeases: Array<{capture: boolean; released: boolean}> = [];
  const {AppErrorBoundary: TVBoundary} = await screenModule(new URL('../src-next/shell/AppErrorBoundary.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}, Platform: {OS: 'ios', isTV: true}, Text: 'Text'},
    '../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key}},
    '../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: ''})},
    '../kit/states': {StateLayout: 'StateLayout'},
    '../kit/controls/FormError': formErrorModule,
    '../kit/theme': {useTheme: () => ({isTV: true, type: {caption: {}}, colors: {danger: 'red'}})},
    '../kit/navigation/back': back,
    '../platform/clipboard': {copyText: async () => {}},
    '../platform/tv-menu': {
      captureTVMenuKey: (capture = true) => {
        const lease = {capture, released: false};
        menuLeases.push(lease);
        return () => {lease.released = true;};
      },
    },
    '../platform/home-action-diagnostics': {homeActionDiagnostics: {error() {}, lifetime() {}}},
  });

  const realNow = Date.now;
  let clockMs = 1_000_000;
  Date.now = () => clockMs;
  const host = await fabricHost();
  let shouldThrow = true;
  const Crasher = () => {
    if (shouldThrow) throw new Error('deterministic crash');
    return React.createElement('Text', null, 'recovered');
  };
  try {
    // 1. First failure: Menu is captured and Back acts as "Try again" (returns true).
    try {await host.render(React.createElement(TVBoundary, null, React.createElement(Crasher)));} catch {}
    try {await host.settle();} catch {}
    assert.ok(types(host.root).includes('StateLayout'));
    assert.equal(menuLeases.at(-1)?.capture, true, 'first failure captures TV Menu key');

    // Press Back within 1s -> retries (returns true), child throws again immediately.
    clockMs += 1_000;
    let firstBackHandled = false;
    try {
      firstBackHandled = back.dispatchBack();
      await host.settle();
    } catch {}
    assert.equal(firstBackHandled, true, 'first failure Back acts as Try again');
    assert.ok(types(host.root).includes('StateLayout'), 'deterministic crash re-enters crash screen');

    // 2. Repeated failure within 10s of retry: release Menu capture (capture=false) and yield Back (returns false).
    assert.equal(menuLeases.at(-1)?.capture, false, 'repeated failure releases tvOS Menu key with captureTVMenuKey(false)');
    assert.equal(back.dispatchBack(), false, 'repeated failure yields Back to OS instead of trapping the user');

    // 3. Explicit recovery after >10s resets repeated state so a later unrelated crash acts as first failure again.
    shouldThrow = false;
    const findStateLayout = (list: any[]): any => {
      for (const n of list) {
        if (n.type === 'StateLayout') return n;
        const found = findStateLayout(n.children ?? []);
        if (found) return found;
      }
      return undefined;
    };
    const retryBtn = findStateLayout(host.root)?.props?.primaryAction?.onPress;
    assert.equal(typeof retryBtn, 'function');
    clockMs += 1_000;
    retryBtn();
    try {await host.settle();} catch {}
    assert.ok(types(host.root).includes('Text'), 'explicit retry recovers when error clears');
    assert.equal(types(host.root).includes('StateLayout'), false);

    // Later unrelated crash (>10s later) captures Menu and handles Back as Try again once more.
    clockMs += 15_000;
    shouldThrow = true;
    try {await host.render(React.createElement(TVBoundary, null, React.createElement(Crasher, {key: 'later'})));} catch {}
    try {await host.settle();} catch {}
    assert.equal(menuLeases.at(-1)?.capture, true, 'crash after >10s recaptures Menu for first-attempt retry');
  } finally {
    Date.now = realNow;
    await host.unmount().catch(() => {});
  }
  assert.equal(back.backRegistrations(), 0);
});
