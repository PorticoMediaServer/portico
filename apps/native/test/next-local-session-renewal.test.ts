import assert from 'node:assert/strict';
import test from 'node:test';
import {HOME_DIAGNOSTIC_PREFIX} from '../src-next/platform/home-action-diagnostics.ts';
import type {NativeShellBootstrapContext, RestoredNativeShellRuntime} from '../src-next/shell/bootstrap.ts';
import {standardHomeApp} from './helpers/standard-home-app-harness.mjs';

function captureDiagnostics(t: {after: (fn: () => void) => void}) {
  const events: Array<{origin?: string; operation?: string; code?: string; class?: string}> = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && first.startsWith(HOME_DIAGNOSTIC_PREFIX)) {
      try {events.push(JSON.parse(first.slice(HOME_DIAGNOSTIC_PREFIX.length)));} catch {}
    }
    original.apply(console, args);
  };
  t.after(() => {console.warn = original;});
  return events;
}

test('H-11: a genuine Local refresh advances its inactivity horizon in place, tearing nothing down', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const diagnostics = captureDiagnostics(t);
  let refreshes = 0;
  const app = await standardHomeApp({nativeResponse: async (request: any, fixture: any) => {
    if (request.path !== '/v1/auth/refresh') return undefined;
    refreshes++;
    assert.equal(request.body.installationId, fixture.installationId);
    return {status: 200, body: {...fixture.session,
      accessToken: 'synthetic_refreshed_access', refreshToken: 'synthetic_refreshed_credential', tokenGeneration: '2',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), authorizationHorizon: new Date(Date.now() + 90 * 86_400_000).toISOString()}};
  }});
  try {
    const home = app.hosts().find(host => host.props.testID === 'native-home')?.host;
    const surface = app.hosts().find(host => host.name === 'PorticoPlayer')?.host;
    assert.ok(home);
    assert.ok(surface);
    t.mock.timers.tick(59 * 60_000);
    await app.refresh();
    assert.equal(refreshes, 1, 'one real refresh request is shared by the foreground readers');
    assert.ok(app.hosts().some(host => host.props.testID === 'native-home'), 'the renewed Local family stays on Home');
    assert.equal(app.hosts().find(host => host.name === 'PorticoPlayer')?.host, surface, 'the player host is kept: a token renewal is not a tear-down');
    assert.equal(app.hosts().find(host => host.props.testID === 'native-home')?.host, home, 'the Home screen stays mounted: nothing remounted');
    const count = app.requests.length;
    await app.refresh();
    const later = app.requests.slice(count).filter((request: any) => request.path.startsWith('/v1/'));
    assert.ok(later.length > 0 && later.every((request: any) => Object.entries(request.headers).some(([name, value]) => name.toLowerCase() === 'authorization' && String(value).includes('synthetic_refreshed_access'))),
      'later reads use the renewed session');
    assert.ok(later.some((request: any) => request.path === '/v1/home'), 'post-renewal refresh revalidates Home through accountBinding without AbortError');
    assert.equal(diagnostics.some(e => e.origin === 'assembly-error' || e.origin === 'restore-error'), false, 'sliding horizon does not fail accountBinding or emit restore/assembly errors');
    assert.equal(diagnostics.some(e => e.origin === 'shell-lifetime' && ['bootstrap-authority-ended', 'bootstrap-dispose', 'root-authority-ended'].includes(e.operation ?? '')), false,
      'in-place renewal never ends shell authority');
    assert.equal(app.errors.length, 0);
  } finally {
    try {
      await app.unmount();
    } finally {
      app.disposeLoader();
    }
  }
});

test('BUG-052/054: Portico Account ~13-minute token renewal slides horizon in place without tearing down RestoredShell or kicking to Switch server', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const diagnostics = captureDiagnostics(t);
  let refreshes = 0;
  const app = await standardHomeApp({
    signIn: 'portico',
    accessTokenTtlMs: 15 * 60_000,
    nativeResponse: async (request: any, fixture: any) => {
      if (request.path !== '/v1/auth/refresh') return undefined;
      refreshes++;
      assert.equal(request.body.installationId, fixture.installationId);
      const generation = String(refreshes + 1);
      return {status: 200, body: {
        ...fixture.session,
        accessToken: `synthetic_portico_access_${generation}`,
        refreshToken: `synthetic_portico_refresh_${generation}`,
        tokenGeneration: generation,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        authorizationHorizon: new Date(Date.now() + (30 + refreshes) * 86_400_000).toISOString(),
      }};
    },
  });
  try {
    const home = app.hosts().find(host => host.props.testID === 'native-home')?.host;
    const surface = app.hosts().find(host => host.name === 'PorticoPlayer')?.host;
    assert.ok(home);
    assert.ok(surface);

    // Advance 13 minutes (inside LocalSessionRefresher's 2-minute proactive lead before 15m JWT expiry).
    t.mock.timers.tick(13 * 60_000);
    await app.refresh();
    assert.equal(refreshes, 1, 'Portico Account session refreshes proactively at ~13 minutes');
    assert.equal(app.hosts().find(host => host.name === 'PorticoPlayer')?.host, surface, 'active player host is preserved across token renewal');
    assert.equal(app.hosts().find(host => host.props.testID === 'native-home')?.host, home, 'active Home shell stays mounted');
    assert.equal(app.hosts().some(host => host.props.testID === 'native-servers-route'), false, 'user is not kicked to Switch server');
    assert.equal(diagnostics.some(e => e.origin === 'shell-lifetime' && ['bootstrap-authority-ended', 'bootstrap-dispose', 'root-authority-ended'].includes(e.operation ?? '')), false,
      'shell authority is not ended or disposed on Portico Account token renewal');
    assert.equal(diagnostics.some(e => e.origin === 'restore-error' || e.origin === 'assembly-error'), false,
      'no restore-error or accountBinding assembly-error occurs on renewal');

    // A second consecutive ~13-minute renewal also succeeds in place and subsequent reads carry the latest token.
    t.mock.timers.tick(13 * 60_000);
    await app.refresh();
    assert.equal(refreshes, 2, 'second consecutive ~13-minute renewal succeeds');
    assert.equal(app.hosts().find(host => host.name === 'PorticoPlayer')?.host, surface, 'player host still preserved after second renewal');
    assert.equal(app.hosts().find(host => host.props.testID === 'native-home')?.host, home, 'Home shell stays mounted after second renewal');
    const beforePostRenewalRead = app.requests.length;
    await app.refresh();
    const afterSecond = app.requests.slice(beforePostRenewalRead).filter((request: any) => request.path.startsWith('/v1/') && request.path !== '/v1/auth/refresh');
    assert.ok(afterSecond.some((request: any) => request.path === '/v1/home'), 'post-renewal refresh revalidates Home through accountBinding');
    assert.ok(afterSecond.length > 0 && afterSecond.every((request: any) => Object.entries(request.headers).some(([name, value]) => name.toLowerCase() === 'authorization' && String(value).includes('synthetic_portico_access_3'))),
      'subsequent API reads use the newly rotated access token');
    assert.equal(diagnostics.some(e => e.origin === 'shell-lifetime' && ['bootstrap-authority-ended', 'bootstrap-dispose', 'root-authority-ended'].includes(e.operation ?? '')), false,
      'shell authority remains intact after consecutive renewals');
    assert.equal(diagnostics.some(e => e.origin === 'restore-error' || e.origin === 'assembly-error'), false,
      'no restore-error or assembly-error after consecutive renewals');
    assert.equal(app.errors.length, 0);
  } finally {
    try {
      await app.unmount();
    } finally {
      app.disposeLoader();
    }
  }
});

test('BUG-052/054: active video playback continues uninterrupted across ~13-minute Portico Account token renewal', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const diagnostics = captureDiagnostics(t);
  let refreshes = 0;
  let app!: Awaited<ReturnType<typeof standardHomeApp>>;
  app = await standardHomeApp({
    mountUI: false,
    signIn: 'portico',
    accessTokenTtlMs: 15 * 60_000,
    nativeResponse: async (request: any, fixture: any) => {
      if (request.method === 'POST' && request.path === '/v1/queues' && Array.isArray(request.body?.source?.items)) {
        return app.backend.handle({...request, body: {segments: [{source: {items: {ids: request.body.source.items}}}]}});
      }
      if (request.path !== '/v1/auth/refresh') return undefined;
      refreshes++;
      const generation = String(refreshes + 1);
      return {status: 200, body: {
        ...fixture.session,
        accessToken: `synthetic_playback_access_${generation}`,
        refreshToken: `synthetic_playback_refresh_${generation}`,
        tokenGeneration: generation,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        authorizationHorizon: new Date(Date.now() + (30 + refreshes) * 86_400_000).toISOString(),
      }};
    },
  });
  const {restoreNativeShellRuntime} = await import('../src-next/shell/bootstrap');
  const {createNativeShellBindings} = await import('../src-next/shell/assembly');
  let context: NativeShellBootstrapContext | undefined;
  let authorityEnded = 0;
  let sessionRenewed = 0;
  let runtime: RestoredNativeShellRuntime | undefined;
  try {
    runtime = await restoreNativeShellRuntime(
      value => {context = value; return createNativeShellBindings(value);},
      {onAuthorityEnded() {authorityEnded++;}, onSessionRenewed() {sessionRenewed++;}},
    );
    assert.ok(runtime && context);
    const entry = context.home.getSnapshot().document?.rows[0]?.entries[0];
    assert.ok(entry?.playback, 'fixture Home provides a playable entry');

    // Start real playback through the restored shell's playback runtime.
    await context.playback.start({entry, target: entry.playback});
    await app.settle();
    const initialFence = context.playback.getSnapshot().fence;
    assert.ok(initialFence, 'playback fence is active before renewal');
    assert.ok(app.requests.some((request: any) => request.method === 'POST' && request.path === '/v1/playback/sessions'), 'server playback session created');
    assert.ok(app.commands.some((command: any) => typeof command.source === 'string' && command.paused === false), 'player received active playback command');
    const deletesBefore = app.requests.filter((request: any) => request.method === 'DELETE' && request.path.startsWith('/v1/playback/sessions/')).length;

    // Advance 13 minutes so LocalSessionRefresher rotates the access token & slides authorizationHorizon.
    t.mock.timers.tick(13 * 60_000);
    await app.refresh();
    assert.equal(refreshes, 1, 'access token refreshed proactively at ~13 minutes during active playback');
    assert.equal(authorityEnded, 0, 'onAuthorityEnded is NOT called during routine token renewal');
    assert.equal(sessionRenewed, 0, 'onSessionRenewed restart is NOT triggered for sliding horizon');
    assert.equal(context.current(), true, 'shell authority stays current');
    assert.equal(context.session()?.accessToken, 'synthetic_playback_access_2', 'live session rotated in place');
    assert.equal(context.playback.getSnapshot().retired, false, 'playback runtime is NOT retired');
    assert.deepEqual(context.playback.getSnapshot().fence, initialFence, 'active playback fence continues uninterrupted');
    assert.equal(app.requests.filter((request: any) => request.method === 'DELETE' && request.path.startsWith('/v1/playback/sessions/')).length, deletesBefore,
      'active playback session is NOT stopped/deleted');

    // Explicit shell refresh after renewal also succeeds through accountBinding with the rotated token.
    await runtime.refresh();
    assert.equal(authorityEnded, 0);
    assert.equal(context.current(), true);
    assert.equal(diagnostics.some(e => e.origin === 'shell-lifetime' && ['bootstrap-authority-ended', 'bootstrap-dispose', 'root-authority-ended'].includes(e.operation ?? '')), false,
      'no shell authority teardown diagnostics emitted');
    assert.equal(diagnostics.some(e => e.origin === 'restore-error' || e.origin === 'assembly-error'), false,
      'no restore-error or assembly-error emitted');
  } finally {
    try {runtime?.dispose();} finally {try {await app.unmount();} finally {app.disposeLoader();}}
  }
});

for (const signIn of ['local', 'portico'] as const) {
  for (const changed of ['installation', 'backwards-horizon'] as const) test(`${signIn} renewal still retires private Home for ${changed}`, async t => {
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    const app = await standardHomeApp({signIn, nativeResponse: async (request: any, fixture: any) => {
      if (request.path !== '/v1/auth/refresh') return undefined;
      return {status: 200, body: {...fixture.session,
        accessToken: 'synthetic_refreshed_access', refreshToken: 'synthetic_refreshed_credential', tokenGeneration: '2',
        ...(changed === 'installation' ? {installationId: fixture.installationId + '_changed'} : {}),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        authorizationHorizon: new Date(Date.now() + (changed === 'backwards-horizon' ? 60 * 60_000 : 90 * 86_400_000)).toISOString()}};
    }});
    try {
      t.mock.timers.tick(59 * 60_000);
      await app.refresh();
      assert.equal(app.hosts().some(host => host.props.testID === 'native-home'), false, 'the permitted advance does not admit a changed binding or shorter horizon');
      assert.equal(app.hosts().some(host => host.name === 'PorticoPlayer'), false, 'the retired private runtime releases its persistent host');
    } finally {
      try {
        await app.unmount();
      } finally {
        app.disposeLoader();
      }
    }
  });
}
