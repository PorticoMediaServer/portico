import test from 'node:test';
import assert from 'node:assert/strict';
import {standardHomeApp} from './helpers/standard-home-app-harness.mjs';
import type {RestoredNativeShellRuntime} from '../src-next/shell/bootstrap';

type Reply = {status: number; body: unknown};
const refused = (status: number, code: string): Reply => ({status, body: {error: {code, message: code}}});

/** A shell opened over the native transport. `state` is what the server says next; `answer` may replace one reply. */
async function shell(answer: (path: string, reads: Readonly<Record<string, number>>) => Reply | undefined = () => undefined) {
  const state = {pinRequired: false, avatar: '/v1/profiles/profile/avatar?v=one' as string | undefined, role: 'member', ended: 0};
  const reads: Record<string, number> = {};
  const app = await standardHomeApp({
    mountUI: false,
    nativeResponse: async (request: any, fixture: any) => {
      const path = request.path.split('?')[0];
      reads[path] = (reads[path] ?? 0) + 1;
      const replaced = answer(path, reads);
      if (replaced) return replaced;
      const profile = {id: fixture.viewer.profileId, name: 'Fixture profile', isPrimary: true, pinRequired: state.pinRequired, color: 'mint', ...(state.avatar ? {avatar: state.avatar} : {})};
      if (path === '/v1/me') return {status: 200, body: {account: {id: fixture.viewer.accountId, username: 'fixture_member', role: state.role}, profile, role: state.role, canManageAccount: true}};
      if (path === '/v1/profiles') return {status: 200, body: {items: [profile]}};
      return undefined;
    },
  });
  const {restoreNativeShellRuntime} = await import('../src-next/shell/bootstrap');
  const {createNativeShellBindings} = await import('../src-next/shell/assembly');
  const {nativeSessionLifecycle} = await import('../src-next/platform/native-session-lifecycle');
  let runtime: RestoredNativeShellRuntime | undefined;
  return {
    state, reads,
    /** How often the account was read since the last call: `[GET /v1/me, GET /v1/profiles]`. */
    accountReads: () => {const count = [reads['/v1/me'] ?? 0, reads['/v1/profiles'] ?? 0]; reads['/v1/me'] = reads['/v1/profiles'] = 0; return count;},
    connect: async () => {
      const {ports} = nativeSessionLifecycle();
      ports.lendInstallation(undefined); // the app-wide ports outlive a test, and so would an installation it lent
      return ports.reconnect(app.syntheticStorage().appSessions.selectedServerId, new AbortController().signal);
    },
    open: async (adopted?: any) => runtime = await restoreNativeShellRuntime(context => createNativeShellBindings(context), {...(adopted ? {adopted, installationOwner: adopted.installation} : {}), onAuthorityEnded() {state.ended++;}}),
    picture: () => (runtime!.getSnapshot().profile.source as {uri?: string} | undefined)?.uri,
    close: async () => {try {runtime?.dispose();} finally {try {await app.unmount();} finally {app.disposeLoader();}}},
  };
}

test('a cold start and each refresh read the account once, and keep the profile picture', async () => {
  const f = await shell();
  try {
    const runtime = await f.open();
    assert.ok(runtime);
    assert.deepEqual(f.accountReads(), [1, 1], 'connecting and opening share one read');
    assert.match(f.picture() ?? '', /\/v1\/profiles\/profile\/avatar\?v=one&size=small$/);

    f.state.avatar = '/v1/profiles/profile/avatar?v=two';
    await runtime.refresh();
    assert.deepEqual(f.accountReads(), [1, 1]);
    assert.match(f.picture() ?? '', /\?v=two&size=small$/, 'a refresh shows the picture the profile has now');

    f.state.avatar = undefined;
    await runtime.refresh();
    assert.equal(f.picture(), undefined, 'a removed picture goes');
    assert.equal(f.state.ended, 0);
  } finally {await f.close();}
});

test('setting or removing a PIN on the open profile does not end the shell', async () => {
  const f = await shell();
  try {
    const runtime = await f.open();
    for (const pinRequired of [true, false]) {
      f.state.pinRequired = pinRequired;
      await runtime!.refresh();
      assert.equal(f.state.ended, 0);
    }
  } finally {await f.close();}
});

test('a connection that waited is not trusted for the account: the shell reads it again', async () => {
  const f = await shell();
  try {
    const connected = await f.connect();
    assert.deepEqual(f.accountReads(), [1, 1]);
    f.state.avatar = '/v1/profiles/profile/avatar?v=later';
    await f.open({...connected, answer: {...connected!.answer!, readAt: Date.now() - 60_000}});
    assert.deepEqual(f.accountReads(), [1, 1]);
    assert.match(f.picture() ?? '', /\?v=later&size=small$/);
  } finally {await f.close();}
});

test('an account disabled after the connection was proved never opens, although its answer was in hand', async () => {
  let disabled = false;
  const f = await shell(() => disabled ? refused(401, 'unauthenticated') : undefined);
  try {
    const connected = await f.connect();
    assert.ok(connected?.answer);
    disabled = true;
    await assert.rejects(f.open(connected));
    assert.deepEqual(f.accountReads()[1], 1, 'only the connection read the profiles');
  } finally {await f.close();}
});

test('a role that changed after the connection was proved rebuilds at the first refresh', async () => {
  const f = await shell();
  try {
    const runtime = await f.open();
    f.state.role = 'admin';
    await assert.rejects(runtime!.refresh());
    // The refusal asks the server who this viewer is now, then rebuilds.
    for (let turn = 0; turn < 50 && !f.state.ended; turn++) await new Promise(done => setTimeout(done, 5));
    assert.equal(f.state.ended, 1, 'no renewal handler here, so the rebuild ends this shell');
  } finally {await f.close();}
});

test('profiles that fail beside the sign-in check are asked for once more, and a second failure is shown', async () => {
  const once = await shell((path, reads) => path === '/v1/profiles' && reads[path] === 1 ? refused(500, 'internal_error') : undefined);
  try {
    assert.ok(await once.open());
    assert.deepEqual(once.accountReads(), [2, 2]);
    assert.match(once.picture() ?? '', /\?v=one&size=small$/);
  } finally {await once.close();}
  const down = await shell(path => path === '/v1/profiles' ? refused(500, 'internal_error') : undefined);
  try {await assert.rejects(down.open(), {code: 'internal_error'});} finally {await down.close();}
});
