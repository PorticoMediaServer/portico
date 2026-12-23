// @fabric-react
import {systemAnswer} from '../../../packages/client-core/test/next-wire.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import * as core from '../../../packages/client-core/src';
import * as serverProbe from '../../../packages/client-core/src/sign-in';
import * as localRoutes from '../../../packages/contracts/src/routes';
import {CredentialSessionService, type CredentialRecord} from '../../../packages/client-core/src/credentials';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import {defaultI18n} from '../../../packages/i18n/src';
import * as security from '../../../packages/client-core/src/hosted-security';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as identity from '../../../packages/client-core/src/route-identity';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import * as accountWork from '../src-next/platform/account-work';
import * as abortSignals from '../src-next/platform/abort-signals';
import * as localInvitation from '../src-next/platform/local-invitation';
import * as tvOpening from '../src-next/screens/accounts/tv-code-opening';
import * as chooser from '../src-next/screens/accounts/directory-chooser';
import {nativeHostedSource, nativeNetworkFetch} from '../src-next/platform/server-connections';
import {NativeAccountWorkspace} from '../src-next/platform/account-workspace';
import {hostedUrl} from '../src-next/platform/account-authority';
import {NativeModules} from './react-native-stub.mjs';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const deferred = <T,>() => {let resolve!: (value: T) => void; const promise = new Promise<T>(yes => {resolve = yes;}); return {promise, resolve};};
const grant = (familyId = 'family', accountId = 'account', accessToken = 'old-access'): core.HostedSession => ({
  account: {id: accountId, username: 'Viewer', displayName: 'Viewer'}, familyId, accessToken, refreshToken: 'fixture-refresh-' + familyId,
  expiresAt: new Date(Date.now() + 3600000).toISOString(), refreshExpiresAt: new Date(Date.now() + 86400000).toISOString(),
});
/** Actual coordinator + in-memory credential storage and issuing API. Actual HttpLocalApi/
 * native transport consumes synthetic HTTP responses below; no native secure store or live Hosted. */
const storageHold = () => ({...deferred<void>(), entered: deferred<void>()});
async function fixture() {
  let record: CredentialRecord<string> | undefined, holdLoad: Awaited<ReturnType<typeof storageHold>> | undefined;
  let renewal: () => Promise<core.HostedSession> = async () => grant('family', 'account', 'renewed-access');
  const renewals: string[] = [], revocations: string[] = [];
  const owner = new CredentialSessionService({origin: hostedUrl, authorityFromSession: value => value.refreshToken!,
    refresh: async authority => {renewals.push(authority); return renewal();}, revoke: async authority => {revocations.push(authority);}},
  {load: async () => {const hold = holdLoad; holdLoad = undefined; if (hold) {hold.entered.resolve(); await hold.promise;} return structuredClone(record);},
    save: async value => {record = structuredClone(value);}}, async () => 'fixture-renewal-request');
  await owner.synchronize(); await owner.authenticate(async () => grant());
  const original = owner.getSnapshot().session!;
  return {owner, original, renewals, revocations, record: () => structuredClone(record),
    renewal: (work: typeof renewal) => {renewal = work;},
    install: async (session: core.HostedSession) => owner.authenticate(async () => session),
    external: (session: core.HostedSession) => {record = {version: 1, active: {session, authority: session.refreshToken!, context: {}}, revocations: []};},
    holdLoad: () => holdLoad = storageHold(),
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
type Reply = {status: number; headers: Record<string, string>; body: string};
const response = (status = 200, value: unknown = {items: [], unread: 0}): Reply => ({status, headers: {'Content-Type': 'application/json'},
  body: JSON.stringify(status >= 400 ? {error: {code: status === 401 ? 'session_ended' : 'unavailable', message: 'Synthetic refusal'}} : value)});
const transportOwners = new WeakSet<object>();
function transport(t: any, work: (url: string, method: string, headers: Record<string, string>, body: string | null) => Promise<Reply>) {
  const runtime = NativeModules.PorticoRuntime, original = runtime.networkRequest;
  runtime.networkRequest = (_id: string, url: string, method: string, headers: Record<string, string>, body: string | null) => work(url, method, headers, body);
  if (!transportOwners.has(t)) {transportOwners.add(t); t.after(() => {runtime.networkRequest = original;});}
}
function workspace(f: F) {
  return new NativeAccountWorkspace({accountCredentials: () => f.owner} as any,
    {accountId: 'account', familyId: 'family'}, () => true);
}
const source = (f: F) => nativeHostedSource(hostedUrl, f.owner, 'account', accountWork.accountExpectation(f.original));

for (const kind of ['routes', 'workspace'] as const) {
  test(`${kind}: cached unexpired bearer 401 + authoritative renewal refusal ends only the original canonical family`, async t => {
    const f = await fixture(), calls: string[] = [];
    f.renewal(async () => {throw new core.ApiError(401, 'session_ended', 'Ended', false);});
    transport(t, async (_url, method, headers) => {calls.push(method + ':' + new Headers(headers).get('Authorization')); return response(401);});
    const view = workspace(f); t.after(() => view.dispose());
    if (kind === 'routes') await assert.rejects(source(f).request('/v1/servers/server/routes', new AbortController().signal));
    else {await view.open('devices'); assert.equal(view.getSnapshot().phase, 'ended');}
    assert.equal(f.owner.getSnapshot().phase, 'signedOut'); assert.equal(f.renewals.length, 1);
    assert.deepEqual(calls, ['GET:Bearer old-access']);
  });
  test(`${kind}: renewable 401 repeats only the same GET once with the renewed bearer`, async t => {
    const f = await fixture(), tokens: string[] = [], paths: string[] = [];
    transport(t, async (url, method, headers) => {assert.equal(method, 'GET'); paths.push(url); tokens.push(new Headers(headers).get('Authorization')!);
      return tokens.length === 1 ? response(401) : response();});
    const view = workspace(f); t.after(() => view.dispose());
    if (kind === 'routes') await source(f).request('/v1/servers/server/routes', new AbortController().signal);
    else {await view.open('devices'); assert.equal(view.getSnapshot().phase, 'ready');}
    assert.deepEqual(tokens, ['Bearer old-access', 'Bearer renewed-access']); assert.equal(paths[0], paths[1]); assert.equal(f.renewals.length, 1);
  });
  test(`${kind}: second 401 stops, and 403/network/429 never rotate or sign out`, async t => {
    for (const status of [401, 403, 429, 'network'] as const) {
      const f = await fixture(); let calls = 0;
      transport(t, async () => {calls++; if (status === 'network') throw new Error('network failed'); return response(status);});
      const view = workspace(f);
      try {
        if (kind === 'routes') await assert.rejects(source(f).request('/v1/servers/server/routes', new AbortController().signal));
        else {await view.open('devices'); assert.equal(view.getSnapshot().phase, 'failed');}
        assert.equal(calls, status === 401 ? 2 : 1); assert.equal(f.renewals.length, status === 401 ? 1 : 0);
        assert.equal(f.owner.getSnapshot().session?.familyId, 'family');
      } finally {view.dispose();}
    }
  });
  for (const replacement of ['same-account', 'other-account', 'ABA', 'unmount', 'storage-await'] as const) {
    test(`${kind}: held 401 cannot renew/end a ${replacement} successor`, async t => {
      const f = await fixture(), arrived = deferred<void>(), release = deferred<void>(); let calls = 0;
      transport(t, async () => {calls++; arrived.resolve(); await release.promise; return response(401);});
      const view = workspace(f), abort = new AbortController();
      const pending = kind === 'routes' ? source(f).request('/v1/servers/server/routes', abort.signal) : view.open('devices');
      const settled = Promise.allSettled([pending]); await arrived.promise;
      let storage: Awaited<ReturnType<typeof storageHold>> | undefined;
      if (replacement === 'unmount') {abort.abort(); view.dispose();}
      else if (replacement === 'storage-await') {
        storage = f.holdLoad(); release.resolve();
        await storage.entered.promise; assert.equal(f.renewals.length, 0);
        // The original request is now actually waiting inside storage.load.
        f.external(grant('new-family', 'account', 'successor-access')); storage.resolve();
      } else {
        await f.install(grant('new-family', replacement === 'other-account' ? 'other' : 'account', 'successor-access'));
        if (replacement === 'ABA') await f.install(grant());
      }
      const priorRevocations = [...f.revocations];
      release.resolve(); await settled;
      assert.equal(calls, 1); assert.equal(f.renewals.length, 0); assert.deepEqual(f.revocations, priorRevocations);
      await f.owner.synchronize();
      assert.equal(f.owner.getSnapshot().session?.familyId, replacement === 'unmount' || replacement === 'ABA' ? 'family' : 'new-family');
      if (kind === 'workspace') assert.equal(view.getSnapshot().phase, 'ended'); view.dispose();
    });
  }
}

test('two real route-source failures share one canonical renewal; a late original 401 uses the newer token without another rotation', async t => {
  const f = await fixture(), gate = deferred<void>(), both = deferred<void>(); let old = 0;
  transport(t, async (_url, _method, headers) => {
    if (new Headers(headers).get('Authorization') === 'Bearer old-access') {if (++old === 2) both.resolve(); await gate.promise; return response(401);}
    return response();
  });
  const one = source(f), pending = Promise.all([one.request('/v1/servers/one/routes', new AbortController().signal), one.request('/v1/servers/two/routes', new AbortController().signal)]);
  await both.promise; gate.resolve(); await pending; assert.equal(f.renewals.length, 1); assert.equal(old, 2);
});

/** Actual Entry directory and credential lifecycle; unvisited command, native host and
 * presenter boundaries are explicit ports, never a replacement directory implementation. */
async function entry(t: any, f: F, extra: Record<string, any> = {}, resumeAccount = false, start: (page: any) => unknown = page => page.onProvider('apple')) {
  let tree: any; const stages: string[] = [], logins: string[][] = [], theme = createTheme({isTV: false, width: 390});
  class Auth {async prepare() {return {password: true, registration: false, recovery: false, providers: []};} dispose() {}}
  const modules: Record<string, any> = {
    react: {...React, default: React}, 'react-native': {Platform: {isTV: false}, NativeModules: {}, View: 'View', Text: 'Text', Image: 'Image',
      AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}, BackHandler: {addEventListener: () => ({remove() {}})}},
    'react-native-qrcode-svg': {default: 'QR'}, '../../../../../../packages/client-core/src': core,
    '../../../../../../packages/client-core/src/route-identity': identity, '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/hosted-security': security,
    '../../../../../../packages/client-core/src/presentation/errors': {presentError}, '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy, '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../kit/theme': {useTheme: () => theme}, '../../../kit/states': {StateLayout: 'Layout'}, '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'Field'},
    '../../../platform/accounts': {nativeAccounts: {accountCredentials: () => f.owner,
      porticoClient: () => ({login: async (username: string, password: string) => {logins.push([username, password]); throw new core.ApiError(401, 'invalid_credentials', 'Refused', false);}}),
      // The account's list read over the actual native transport; the signed list's own check is client-core's (portico-server-list.test.ts).
      porticoServers: async (issued: {accessToken: string}) => {
        const answer = await nativeNetworkFetch(hostedUrl + '/v1/servers', {method: 'GET', headers: {Authorization: 'Bearer ' + issued.accessToken}});
        const value = await answer.json() as any;
        if (!answer.ok) throw new core.ApiError(answer.status, value?.error?.code ?? 'request_failed', 'refused', answer.status >= 500);
        return {items: value.items};
      }}}, '../../../platform/account-work': accountWork,
    '../../../platform/account-authority': {hostedUrl}, '../../../platform/portico-sign-in': {NativePorticoSignIn: Auth},
    '../../../platform/server-connections': await import('../src-next/platform/server-connections'),
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../platform/tv-menu': {useTVMenuCapture() {}}, '../../../platform/negotiation': {negotiationRefusal: () => undefined}, '../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'}, '../../../screens/accounts/tv-code-opening': tvOpening, '../../../screens/accounts/directory-chooser': chooser, '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'}, '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'}, '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'}, '../../touch/accounts/SignInPage': {SignInPage: 'SignIn'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'},
    '../../touch/accounts/NoServersPage': {NoServersPage: 'NoServers'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}},
    ...extra,
  };
  const {AccountEntryPage: AccountEntry} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), new Proxy(modules,
    {get: (all, name: string) => all[name] ?? new Proxy({}, {get: (_, key) => () => {throw new Error('Unvisited entry port ' + name + ':' + String(key));}})}));
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'require'); Object.defineProperty(globalThis, 'require', {configurable: true, value: () => 'wordmark'});
  t.after(() => {if (previous) Object.defineProperty(globalThis, 'require', previous); else Reflect.deleteProperty(globalThis, 'require');});
  const host = createFabricHookHost(() => {tree = AccountEntry({resumeAccount, onComplete: () => {throw new Error('Unexpected navigation');}, onStageChange: (stage: string) => {stages.push(stage);}});});
  t.after(() => host.unmount()); await act(() => host.mount());
  if (!resumeAccount) {assert.equal(tree.type, 'SignIn'); await act(() => start(tree.props));}
  return {host, stages, logins, tree: () => tree, settle: async () => {for (let i = 0; i < 8; i++) await act(() => {});}};
}
test('actual AccountEntry directory remote revocation returns to the front door instead of a cached-bearer Retry loop', async t => {
  const f = await fixture(); let calls = 0;
  f.renewal(async () => {throw new core.ApiError(401, 'session_ended', 'Ended', false);});
  transport(t, async () => {calls++; return response(401);});
  const app = await entry(t, f); await app.settle();
  assert.equal(f.owner.getSnapshot().phase, 'signedOut'); assert.equal(f.renewals.length, 1); assert.equal(calls, 1);
  assert.equal(app.tree().type, 'SignIn'); assert.equal(app.stages.at(-1), 'welcome');
});
test('actual AccountEntry directory safely recovers once and retires its original view on a new family', async t => {
  const f = await fixture(), tokens: string[] = [];
  transport(t, async (_url, method, headers) => {assert.equal(method, 'GET'); tokens.push(new Headers(headers).get('Authorization')!); return tokens.length === 1 ? response(401) : response(200, {items: []});});
  const app = await entry(t, f); await app.settle(); assert.equal(app.tree().type, 'NoServers');
  assert.deepEqual(tokens, ['Bearer old-access', 'Bearer renewed-access']);
  await act(async () => {await f.install(grant('new-family', 'account', 'successor-access'));}); await app.settle();
  assert.equal(f.owner.getSnapshot().session?.familyId, 'new-family'); assert.equal(f.renewals.length, 1);
  assert.equal(app.tree().type, 'SignIn');
  assert.deepEqual(tokens, ['Bearer old-access', 'Bearer renewed-access'], 'replacement does not contact Services until explicitly selected');
  await act(() => app.tree().props.onProvider('apple')); await app.settle();
  assert.equal(app.tree().type, 'NoServers');
  assert.ok(tokens.includes('Bearer successor-access')); assert.deepEqual(f.revocations, ['fixture-refresh-family']);
});

for (const replacement of ['same-account', 'other-account', 'ABA', 'unmount', 'storage-await'] as const) {
  test(`actual AccountEntry: held directory 401 retires on ${replacement} and never renews a successor`, async t => {
    const f = await fixture(), arrived = deferred<void>(), release = deferred<void>(); let calls = 0;
    transport(t, async () => {if (++calls === 1) {arrived.resolve(); await release.promise; return response(401);} return response(200, {items: []});});
    const app = await entry(t, f); await arrived.promise;
    if (replacement === 'unmount') await app.host.unmount();
    else if (replacement === 'storage-await') {
      const read = f.holdLoad(); release.resolve(); await read.entered.promise;
      assert.equal(f.renewals.length, 0); f.external(grant('new-family', 'account', 'successor-access')); read.resolve();
    } else await act(async () => {
      await f.install(grant('new-family', replacement === 'other-account' ? 'other' : 'account', 'successor-access'));
      if (replacement === 'ABA') await f.install(grant());
    });
    const revocations = [...f.revocations]; release.resolve(); await app.settle();
    assert.equal(f.renewals.length, 0); assert.deepEqual(f.revocations, revocations);
    assert.equal(f.owner.getSnapshot().session?.familyId, ['unmount', 'ABA'].includes(replacement) ? 'family' : 'new-family');
    if (replacement !== 'unmount') {
      assert.equal(app.tree().type, 'SignIn');
      assert.equal(calls, 1, 'a retired directory read cannot automatically read for the replacement family');
      await act(() => app.tree().props.onProvider('apple')); await app.settle();
      assert.equal(app.tree().type, 'NoServers');
      assert.equal(calls, 2, 'only the explicit selection reads the replacement directory');
    }
  });
}
for (const status of [403, 429, 'network'] as const) {
  test(`actual AccountEntry: ${status} retains its original canonical family without renewal`, async t => {
    const f = await fixture(); let calls = 0;
    transport(t, async () => {calls++; if (status === 'network') throw new Error('network failed'); return response(status);});
    const app = await entry(t, f); await app.settle();
    assert.equal(f.owner.getSnapshot().session?.familyId, 'family'); assert.equal(f.renewals.length, 0); assert.equal(calls, 1);
    assert.equal(app.stages.at(-1), 'servers');
  });
}

/** Public connectPortico -> the new Portico Services note for the server's challenge -> actual HTTP
 * -> real owner. The server's address and key are the account's signed list's; the server port is
 * synthetic, and nothing is saved: these end before a sign-in is consumed. */
async function serverCommand(f: F, pin = {serverId: 'server', publicKey: 'listed-key', fingerprint: 'fingerprint'}) {
  const installation = {installationId: 'fixture-installation_000000000000001', name: 'Portico on Android', platform: 'android', app: 'portico', appVersion: '1'};
  const routes = {pin, dispose() {}}, asked: string[] = [];
  const api = {baseUrl: 'https://a1.ns.portico.direct:32400', getRouteConnection: () => routes,
    request: async (path: string, method: string) => {asked.push(`${method} ${path}`);
      if (path === '/v1/auth/portico/challenge') return {challenge: 'challenge-from-the-server-0001', serverId: 'server', expiresAt: new Date(Date.now() + 300000).toISOString()};
      throw new Error('unexpected server request ' + path);}};
  const selection = {revision: 1, selectedServerId: 'server', servers: [{connection: {pin, session: {sessionFamilyId: 'retained-server-local'}}}]}, before = structuredClone(selection);
  const {porticoAccount} = await import('../../../packages/client-core/src/portico-account');
  const {heldFor, porticoApiError} = await import('../../../packages/client-core/src/portico-services-native');
  const modules: Record<string, any> = {react: {default: React},
    '../../../../packages/client-core/src': {...core, assertFirstContactIdentity() {}},
    '../../../../packages/client-core/src/sign-in': {...serverProbe, ServerSignInProbe: class {dispose() {} getSnapshot() {return {origin: api.baseUrl};}}},
    '../../../../packages/contracts/src/routes': localRoutes,
    '../../../../packages/client-core/src/app-sessions': {knownServerRoutes: () => []},
    '../../../../packages/client-core/src/installation': {installationIdentity: () => installation},
    '../../../../packages/client-core/src/portico-servers': {challengeNotProven: 'This server could not prove it is the server you chose. Nothing was sent to it.'},
    '../../../../packages/client-core/src/portico-server-sign-in': await import('../../../packages/client-core/src/portico-server-sign-in'),
    '../../../../packages/client-core/src/server-messages': await import('../../../packages/client-core/src/server-messages'),
    '../../../../packages/client-core/src/server-connections': {...(await import('../../../packages/client-core/src/server-connections')), inspectDirectServer: async () => pin, connectPairedServer: async () => ({api, connection: routes})},
    './accounts': {nativeAccounts: {}}, './account-work': accountWork, './abort-signals': abortSignals, './account-authority': {hostedUrl},
    './server-connections': await import('../src-next/platform/server-connections'),
    './server-display': {rememberNativeServerDisplay: async () => ({id: 'server', name: 'Server', signIn: 'portico'})},
    './app-session-storage': {nativeAppSessions: {read: async () => selection}, subscribeNativeAppSessions: () => () => {}},
    './member-account-move': {NativeMemberAccountMove: class {captureHosted: () => Promise<any>; constructor(ports: any) {this.captureHosted = ports.captureHosted;} dispose() {}}},
    './hosted-sign-in-unavailable': {hostedSignInUnavailable: () => undefined},
    './negotiation': await import('../src-next/platform/negotiation'),
    './local-invitation': localInvitation,
  };
  const {NativeServerSignIn} = await screenModule(new URL('../src-next/platform/server-sign-in.ts', import.meta.url), new Proxy(modules,
    {get: (all, name: string) => all[name] ?? new Proxy({}, {get: (_, key) => () => {throw new Error('Unvisited command port ' + name + ':' + String(key));}})}));
  // The owner's own note request, as `nativeAccounts.porticoIdentity` makes it, over the native transport.
  const owner = {accountCredentials: () => f.owner, onCancel: () => () => {}, admission: async () => ({}),
    porticoIdentity: (issued: {accessToken: string}, serverId: string, challenge: string, signal?: AbortSignal) =>
      porticoAccount(heldFor(issued.accessToken), hostedUrl, {fetcher: nativeNetworkFetch}).serverIdentity(serverId, challenge, signal).catch((error: unknown) => {throw porticoApiError(error);})};
  const command = new NativeServerSignIn(owner);
  return {command, asked, start: () => command.connectPortico({id: 'server', name: 'Server', baseUrl: api.baseUrl, publicKey: 'listed-key', policyRevision: 0}),
    selection: () => {assert.deepEqual(selection, before);}};
}
test('opening a listed server asks Portico Services for the note for its challenge, and once more only after a 401 renews the account', async t => {
  const f = await fixture(), sent: {path: string; body: string | null; token: string | null}[] = [];
  transport(t, async (url, method, headers, body) => {assert.equal(method, 'POST'); sent.push({path: url, body, token: new Headers(headers).get('Authorization')}); return response(401);});
  const operation = await serverCommand(f);
  await assert.rejects(operation.start(), (error: unknown) => error instanceof core.ApiError && error.status === 401);
  assert.deepEqual(sent.map(value => value.path), [hostedUrl + '/v1/servers/server/identity', hostedUrl + '/v1/servers/server/identity']);
  assert.deepEqual(sent.map(value => JSON.parse(value.body!)), [{challenge: 'challenge-from-the-server-0001'}, {challenge: 'challenge-from-the-server-0001'}]);
  assert.deepEqual(sent.map(value => value.token), ['Bearer old-access', 'Bearer renewed-access']);
  assert.equal(f.renewals.length, 1); assert.deepEqual(operation.asked, ['POST /v1/auth/portico/challenge']);
  operation.selection(); operation.command.dispose();
});
test('a server answering at the listed address with another key is refused before any note is asked for', async t => {
  const f = await fixture(), sent: string[] = [];
  transport(t, async url => {sent.push(url); return response(200, {});});
  const operation = await serverCommand(f, {serverId: 'server', publicKey: 'another-key', fingerprint: 'fingerprint'});
  await assert.rejects(operation.start(), {code: 'challenge_not_proven'});
  assert.deepEqual(sent, []); assert.deepEqual(operation.asked, [], 'nothing is sent to that server either');
  operation.selection(); operation.command.dispose();
});
const ended = (tree: any) => [tree.props.error?.props?.children].flat().includes(defaultI18n.t('web.signIn.error.accountEnded'));
const listed = {id: 'server', name: 'Server', baseUrl: 'https://a1.ns.portico.direct:32400', publicKey: 'listed-key', policyRevision: 0};

test('a Portico Account kept on this device opens its server list at launch, even with no servers yet', async t => {
  const f = await fixture();
  transport(t, async () => response(200, {items: []}));
  const app = await entry(t, f, {}, true); await app.settle();
  assert.equal(app.tree().type, 'NoServers');
  // Signed out, launch stays on welcome and asks Services nothing.
  await act(async () => {await f.owner.logout();}); await app.settle();
  const again = await entry(t, f, {}, true); await again.settle();
  assert.equal(again.tree().type, 'SignIn'); assert.equal(ended(again.tree()), false);
});

test('a renewal Services refuses while the list is open lands on welcome saying the sign-in has ended; signing out says nothing', async t => {
  const f = await fixture(); let refused = false;
  transport(t, async () => refused ? response(401) : response(200, {items: []}));
  const app = await entry(t, f); await app.settle(); assert.equal(app.tree().type, 'NoServers');
  refused = true; f.renewal(async () => {throw new core.ApiError(401, 'session_ended', 'Ended', false);});
  await act(() => app.tree().props.onRefresh()); await app.settle();
  assert.equal(app.tree().type, 'SignIn'); assert.equal(ended(app.tree()), true);
  assert.equal(app.tree().props.busy, false);
  const chosen = await fixture(); refused = false;
  const other = await entry(t, chosen); await other.settle();
  await act(async () => {await chosen.owner.logout();}); await other.settle();
  assert.equal(other.tree().type, 'SignIn'); assert.equal(ended(other.tree()), false);
});

test('when the account ends while a server is opening, welcome is not left busy', async t => {
  const f = await fixture(); const held = deferred<never>();
  transport(t, async () => response(200, {items: [listed]}));
  class SignIn {static parseInvitationEntry() {return undefined;} connectPortico() {return held.promise;} dispose() {} serverDescriptor() {return undefined;}}
  const app = await entry(t, f, {'../../../platform/server-sign-in': {NativeServerSignIn: SignIn}, '../../../screens/accounts/directory-refusal': await import('../src-next/screens/accounts/directory-refusal')}); await app.settle();
  const all = (node: any): any[] => Array.isArray(node) ? node.flatMap(all) : node?.props ? [node, ...all(node.props.children), ...all(node.props.beforeActions)] : [];
  await act(() => all(app.tree()).find(node => (node.type === 'Focusable' || typeof node.props.name === 'string') && node.props.onPress).props.onPress()); await app.settle();
  f.renewal(async () => {throw new core.ApiError(401, 'session_ended', 'Ended', false);});
  await act(async () => {await f.owner.accessSession(true, accountWork.accountExpectation(f.owner.getSnapshot().session!)).catch(() => {});}); await app.settle();
  held.resolve(undefined as never); await app.settle();
  assert.equal(app.tree().type, 'SignIn'); assert.equal(app.tree().props.busy, false); assert.equal(ended(app.tree()), true);
});

test('a name and password typed while an earlier Portico Account is signed in are checked, never answered with that account\'s servers', async t => {
  const f = await fixture(); let lists = 0;
  transport(t, async () => {lists++; return response(200, {items: []});});
  const app = await entry(t, f, {}, false, page => {page.onUsernameChange('someone-else'); page.onPasswordChange('wrong password');});
  await act(() => app.tree().props.onContinue()); await app.settle();
  assert.deepEqual(app.logins, [['someone-else', 'wrong password']], 'what was typed is what was checked');
  assert.equal(lists, 0, 'the earlier account\'s servers are not read or shown'); assert.equal(app.stages.includes('servers'), false);
  assert.equal(f.owner.getSnapshot().session?.familyId, 'family', 'a refused password leaves the earlier account signed in');
});
