import {serverNow} from '../../../../packages/client-core/src/server-clock';
import {savedServerRows} from './saved-server-rows';
import {clearNativeAppLog} from './app-log';
import {createHostedAccountApi} from '../../../../packages/client-core/src/query/hosted-account-transport';
import {readViewerIdentity} from '../../../../packages/client-core/src/query/connection-operations.ts';
import {captureTVApprovalGrant} from './tv-approval-grant';
import {NativeModules, Platform} from 'react-native';
import {PorticoServicesAccountClient, heldFor, porticoApiError, readPorticoAccount} from '../../../../packages/client-core/src/portico-services-native';
import {providerPINIdentity} from '../../../../packages/client-core/src/portico-pin-provider';
import {porticoAccount} from '../../../../packages/client-core/src/portico-account';
import {HttpLocalApi, type HostedServer, type HostedSession, type LocalSession} from '../../../../packages/client-core/src';
import {ServerSignInProbe, signInLabelKey} from '../../../../packages/client-core/src/sign-in';
import type {AppServerSession, NewServerConnection, PorticoAccountScope} from '../../../../packages/client-core/src/app-sessions';
import {restoreNativeSession, rememberNativeSession, type ConnectionEnvironment} from '../../../../packages/client-core/src/server-connections';
import {nativeAppSessions} from './app-session-storage';
import {nativeNetworkFetch, nativeRouteCrypto, nativeServerEnvironment} from './server-connections';
import {readPorticoServerList} from '../../../../packages/client-core/src/portico-server-list';
import {createCredentials} from './credentials';
import {createNativeAccountClient} from './account-client';
import {TVConsentApprover, type TVConsentAuthority} from '../../../../packages/client-core/src/tv-consent';
import {forgetSessionRoute, sessionRoute, type RouteConnection} from '../../../../packages/client-core/src/route-connection';
import {revokeInBackground} from './session-revocation';
import {forgetStoredNativeServer, type NativeServerBinding} from './forget-server';
import {hostedUrl} from './account-authority';
import {readNativeServerDisplays, rememberNativeServerDisplay} from './server-display';
import type {PickTrace} from './pick-deadline';
import type {PorticoPINProofSource} from '../../../../packages/client-core/src/profile-recovery';
import {accountExpectation, nativeAccountRead, nativeAccountWork} from './account-work';

/** Every listener hears the event even when one before it throws: a screen's bug must not stop a
 * sign-out, a server switch or a Portico Account sign-out half-way. A failure is reported, not hidden. */
function callEach(listeners: ReadonlySet<() => void>, event: string) {
  for (const listener of [...listeners]) {
    try {listener();} catch (error) {console.warn('portico_account_listener_failed', event, error);}
  }
}
/** Headless native account/session owner. No Hosted credential is opened for local-only use.
 * Views receive server ids, verified names and localization keys, never bearer/refresh tokens. */
/** Every step between an accepted profile pick and Home that talks to the server is bounded. */
export const POST_PICK_TIMEOUT_MS = 5000;
export class NativeAccounts {
  readonly probe = new ServerSignInProbe(nativeNetworkFetch);
  private credentials?: ReturnType<typeof createCredentials>;
  private generation = 0;
  private accountAttempt?: ReturnType<typeof createCredentials>;
  private disposed = false;
  private readonly fences = new Set<() => void>();
  private readonly cancellations = new Set<() => void>();
  private readonly settled = new Set<() => void>();
  private assertCurrent = (generation = this.generation) => {
    if (this.disposed || generation !== this.generation) throw Object.assign(new Error('native_accounts_cancelled'), {name: 'AbortError'});
  };
  /** Every active private runtime fences synchronously before a selection or sign-out starts. */
  onFence(listener: () => void) {this.fences.add(listener); return () => {this.fences.delete(listener);};}
  onCancel(listener: () => void) {this.cancellations.add(listener); return () => {this.cancellations.delete(listener);};}
  onSettled(listener: () => void) {this.settled.add(listener); return () => {this.settled.delete(listener);};}
  private fence(notify = true) {++this.generation; this.probe.cancel(); if (this.accountAttempt) void this.accountAttempt.logout().catch(() => {}); callEach(this.cancellations, 'cancel'); if (notify) callEach(this.fences, 'fence');}
  private finishFence() {callEach(this.settled, 'settled');}
  async snapshot() {
    const generation = this.generation; this.assertCurrent(generation);
    const state = await nativeAppSessions.read(); this.assertCurrent(generation);
    const names = await readNativeServerDisplays(state.servers); this.assertCurrent(generation);
    return Object.freeze({selectedServerId: state.selectedServerId, servers: savedServerRows(state.servers,
      serverId => names.find(name => name.serverId === serverId)!.name, signInLabelKey, serverNow())});
  }
  /** Capture before credentials begin; canonical admission refuses every stale completion. */
  async admission(signIn: NewServerConnection['signIn'], hostedAccount?: PorticoAccountScope): Promise<NewServerConnection> {
    const generation = this.generation; this.assertCurrent(generation);
    const state = await nativeAppSessions.read(); this.assertCurrent(generation);
    return {signIn, ...(hostedAccount ? {hostedAccount} : {}), expectedRevision: state.revision};
  }
  async remember(api: HttpLocalApi, session: LocalSession, admission: NewServerConnection, hosted?: AppServerSession['connection']['hosted'], current: () => boolean = () => true, trace?: PickTrace) {
    const generation = this.generation; this.assertCurrent(generation);
    if (!current()) throw Object.assign(new Error('native_sign_in_cancelled'), {name: 'AbortError'});
    const env = nativeServerEnvironment(session.viewer.serverId, admission);
    // Bounded: these reads go over the live route that just served the sign-in.
    trace?.mark('identity');
    const bound = new AbortController(), timer = setTimeout(() => bound.abort(), POST_PICK_TIMEOUT_MS);
    let me: Awaited<ReturnType<typeof readViewerIdentity>>;
    try {me = await readViewerIdentity(api, session.viewer, bound.signal);} finally {clearTimeout(timer);}
    this.assertCurrent(generation);
    if (!current()) throw Object.assign(new Error('native_sign_in_cancelled'), {name: 'AbortError'});
    if ((['serverId', 'accountId', 'profileId', 'authority', 'role'] as const).some(key => me.viewer[key] !== session.viewer[key]))
      throw Object.assign(new Error('native_viewer_mismatch'), {code: 'identity_mismatch'});
    trace?.mark('server-name');
    const displayBound = new AbortController(), displayTimer = setTimeout(() => displayBound.abort(), POST_PICK_TIMEOUT_MS);
    // The display name is a convenience: a slow answer never holds the way to Home.
    await rememberNativeServerDisplay(api, {serverId: session.viewer.serverId, signIn: admission.signIn, signal: displayBound.signal,
      isCurrent: () => !this.disposed && generation === this.generation && current()}).catch(error => {if (!displayBound.signal.aborted) throw error;}).finally(() => clearTimeout(displayTimer));
    this.assertCurrent(generation);
    trace?.mark('read-sessions');
    const previous = (await nativeAppSessions.read()).servers.find(value => value.connection.pin.serverId === session.viewer.serverId);
    this.assertCurrent(generation);
    callEach(this.fences, 'fence');
    try {
      trace?.mark('save-session');
      await rememberNativeSession(api, session, env, hosted, () => !this.disposed && generation === this.generation && current()); this.assertCurrent(generation);
      return previous && previous.connection.session.sessionFamilyId !== session.sessionFamilyId ? previous : undefined;
    }
    finally {this.finishFence();}
  }
  /** Called after the candidate has taken durable ownership, so a cleanup failure can never
   * send the caller down its unpublished-candidate rollback path. */
  /** E-mobile-01: the replaced session has already left the session store. Ending it on the server
   * is queued and tried in the background over the route that just served the sign-in (`live`),
   * never its stored routes, so the way to Home never waits on another host. */
  retireReplacedServerSession(previous: AppServerSession | undefined, live?: RouteConnection) {
    if (!previous) return Promise.resolve();
    forgetSessionRoute(previous.connection.session.accessToken);
    void revokeInBackground(previous.connection, live);
    return Promise.resolve();
  }
  async switchServer(serverId: string) {
    this.assertCurrent(); const state = await nativeAppSessions.read(); this.assertCurrent();
    if (!state.servers.some(value => value.connection.pin.serverId === serverId)) throw Object.assign(new Error('native_server_unavailable'), {code: 'cancelled'});
    if (state.selectedServerId === serverId) return;
    this.fence(); try {await nativeAppSessions.select(serverId); this.assertCurrent();} finally {this.finishFence();}
  }
  /** Selective removal is durable before remote revocation; transient network failure cannot
   * restore it. Remote cleanup uses the captured exact server/family, never the new selection. */
  async signOutServer(serverId: string, familyId: string) {
    this.assertCurrent(); const selected = await nativeAppSessions.selected(); this.assertCurrent();
    const active = selected?.connection.pin.serverId === serverId && selected.connection.session.sessionFamilyId === familyId;
    this.fence(active);
    try {
      const removed = await nativeAppSessions.signOutServer(serverId, familyId);
      await clearNativeAppLog();
      for (const value of removed) {
        const live = sessionRoute(value.connection.session.accessToken);
        forgetSessionRoute(value.connection.session.accessToken);
        void revokeInBackground(value.connection, live);
      }
    }
    finally {if (active) this.finishFence();}
  }
  /** Forget a changed server without contacting whatever now answers there. */
  async forgetServer(binding: NativeServerBinding) {
    this.assertCurrent();
    const selected = await nativeAppSessions.selected(); this.assertCurrent();
    const active = selected?.connection.pin.serverId === binding.serverId && selected.connection.session.sessionFamilyId === binding.familyId;
    this.fence(active); const generation = this.generation;
    try {
      await clearNativeAppLog();
      await forgetStoredNativeServer(binding, {
        sessions: nativeAppSessions,
        current: () => !this.disposed && generation === this.generation,
        forgetCertificates: async (serverId, origins) => {
          if (typeof NativeModules.PorticoNetwork?.forgetServerCertificates !== 'function')
            throw Object.assign(new Error('native_certificate_storage_unavailable'), {code: 'certificate_storage'});
          await NativeModules.PorticoNetwork.forgetServerCertificates(serverId, origins);
        },
        retireRoutes: records => {
          const retired = new Set<ReturnType<typeof sessionRoute>>();
          for (const value of records) {
            retired.add(sessionRoute(value.connection.session.accessToken));
            forgetSessionRoute(value.connection.session.accessToken);
          }
          for (const route of retired) route?.dispose();
        },
      });
    } finally {if (active) this.finishFence();}
  }
  async signOutPorticoAccount(expected: {accountId: string; familyId: string}) {
    this.assertCurrent(); const selected = await nativeAppSessions.selected(); this.assertCurrent();
    const active = selected?.signIn === 'portico'; this.fence(active);
    try {
    const credentials = this.accountCredentials();
    await credentials.synchronize();
    const account = credentials.getSnapshot().session;
    if (!account || account.account.id !== expected.accountId || account.familyId !== expected.familyId)
      throw Object.assign(new Error('native_account_changed'), {code: 'account_changed'});
    const removed = await nativeAppSessions.signOutPorticoAccount({origin: hostedUrl, accountId: expected.accountId});
    // CredentialSessionService persists its own revocation journal for offline retry.
    await credentials.logoutIfCurrent(expected);
    // Local sign-out is complete. An unreachable server cannot turn it into a failure.
    void this.revoke(removed).catch(() => {});
    }
    finally {if (active) this.finishFence();}
  }
  /** Explicit user-selected Portico action only. Constructing this owner does no account IO. */
  accountCredentials() {this.assertCurrent(); return this.credentials ??= createCredentials(hostedUrl);}
  /** Sign-in and sign-up at Portico Services. The name is what the account's Signed-in devices shows. */
  porticoClient() {
    this.assertCurrent();
    const name = Platform.OS === 'ios' ? Platform.isTV ? 'Apple TV' : (Platform as {isPad?: boolean}).isPad ? 'iPad' : 'iPhone' : Platform.isTV ? 'Android TV' : 'Android';
    return new PorticoServicesAccountClient(hostedUrl, {name: `Portico on ${name}`, kind: Platform.isTV ? 'tv' : 'phone'}, nativeNetworkFetch);
  }
  /** The account's servers from its signed list, checked against the root this app was built with.
   * A refusal is an `ApiError`, so an ended sign-in renews once as every account read does. */
  porticoServers(issued: Pick<HostedSession, 'accessToken' | 'account'>, signal?: AbortSignal) {
    return readPorticoServerList(hostedUrl, issued.accessToken, issued.account.id, nativeRouteCrypto, {fetcher: nativeNetworkFetch, signal})
      .catch(error => {throw porticoApiError(error);});
  }
  /** The signed-in Portico Account's hosted server directory, if this device holds one.
   * Returns `undefined` when no Portico Account is signed in (local-only mode does no network IO). */
  async porticoDirectory(signal?: AbortSignal): Promise<readonly HostedServer[] | undefined> {
    const generation = this.generation; this.assertCurrent(generation);
    const credentials = this.accountCredentials();
    await credentials.synchronize(); this.assertCurrent(generation);
    const session = credentials.getSnapshot().session;
    if (!session) return undefined;
    const expected = accountExpectation(session);
    const isCurrent = () => {
      const live = credentials.getSnapshot().session;
      return !this.disposed && generation === this.generation && !signal?.aborted
        && live?.account.id === expected.accountId && live.familyId === expected.familyId;
    };
    const out = await nativeAccountRead(credentials, issued => this.porticoServers(issued, signal), {expected, isCurrent, signal});
    if (!isCurrent()) throw Object.assign(new Error('native_accounts_cancelled'), {name: 'AbortError'});
    const items = out?.items;
    if (!Array.isArray(items) || items.some(value => !value || typeof value.id !== 'string' || !value.id
      || typeof value.name !== 'string' || !value.name || typeof value.baseUrl !== 'string' || typeof value.publicKey !== 'string'
      || !Number.isSafeInteger(value.policyRevision) || value.policyRevision < 0)
      || new Set(items.map(value => value.id)).size !== items.length) {
      throw Object.assign(new Error('native_directory_invalid'), {code: 'invalid_response'});
    }
    return Object.freeze(items);
  }
  /** A sign-in note from Portico Services for one server and the challenge that server gave. */
  porticoIdentity(issued: Pick<HostedSession, 'accessToken'>, serverId: string, challenge: string, signal?: AbortSignal) {
    return porticoAccount(heldFor(issued.accessToken), hostedUrl, {fetcher: nativeNetworkFetch}).serverIdentity(serverId, challenge, signal)
      .catch(error => {throw porticoApiError(error);});
  }
  /** Obtained only when Forgot PIN asks for a Portico password. Never opened for local recovery. */
  async porticoPINProof(): Promise<PorticoPINProofSource> {
    const generation = this.generation, credentials = this.accountCredentials();
    await credentials.synchronize(); this.assertCurrent(generation);
    const captured = await credentials.accessSession(); this.assertCurrent(generation);
    const expected = accountExpectation(captured);
    const isCurrent = () => {
      const held = credentials.getSnapshot().session;
      return !this.disposed && this.generation === generation && held?.account.id === expected.accountId && held.familyId === expected.familyId;
    };
    const work = <T>(signal: AbortSignal, run: (client: ReturnType<typeof porticoAccount>) => Promise<T>) =>
      nativeAccountWork(credentials, issued => run(porticoAccount(heldFor(issued.accessToken), hostedUrl, {fetcher: nativeNetworkFetch}))
        .catch(error => {throw porticoApiError(error);}), {expected, isCurrent, signal});
    const bridge = NativeModules.PorticoAccountAuth;
    return {accountId: expected.accountId, isCurrent,
      identity: (serverId, challenge, proof, signal) => work(signal, client => client.serverPINIdentity(serverId, challenge, proof, signal)),
      providerIdentity: (serverId, challenge, provider, twoStepCode, signal) => work(signal, client =>
        providerPINIdentity(client, provider, {serverId, challenge}, twoStepCode, {
          accountOrigin: hostedUrl, current: isCurrent, signal, crypto: nativeRouteCrypto,
          ...(bridge?.canSignInApple ? {apple: (nonce: string) => bridge.signInApple(nonce)} : {}),
          ...(bridge?.canOpenBrowser ? {browser: (url: string, id: string) => bridge.openBrowser(url, id)} : {}),
        }))};
  }
  /** What Forgot PIN's Portico step shows before anything is typed: whose password it is, whether the
   * account has one (Google- or Apple-only accounts don't), and whether a two-step code goes with it. */
  async porticoRecoveryAccount(source: PorticoPINProofSource): Promise<Readonly<{username: string; hasPassword: boolean; twoStep: boolean; providers: readonly ('google' | 'apple')[]}>> {
    const credentials = this.accountCredentials(), held = credentials.getSnapshot().session;
    if (!held || held.account.id !== source.accountId || !source.isCurrent()) throw Object.assign(new Error('native_account_changed'), {code: 'account_changed'});
    const who = await nativeAccountRead(credentials, issued => porticoAccount(heldFor(issued.accessToken), hostedUrl, {fetcher: nativeNetworkFetch}).account()
      .catch(error => {throw porticoApiError(error);}), {expected: accountExpectation(held), isCurrent: source.isCurrent});
    if (who.id !== source.accountId) throw Object.assign(new Error('native_account_changed'), {code: 'account_changed'});
    // The account's connected Google or Apple sign-ins: Forgot PIN offers them only to an account with no password.
    const providers = Object.freeze((who.providers ?? []).filter((value): value is 'google' | 'apple' => value === 'google' || value === 'apple'));
    return Object.freeze({username: who.username, hasPassword: who.hasPassword, twoStep: who.twoStep, providers});
  }
  accountClient(binding: string, isCurrent?: () => boolean, ownsResult?: () => boolean) {this.assertCurrent(); return createNativeAccountClient(hostedUrl, binding, isCurrent, ownsResult);}
  async authenticatePorticoAccount(callback: (signal: AbortSignal) => Promise<HostedSession>, callerCurrent?: () => boolean) {
    const credentials = this.accountCredentials();
    if (this.accountAttempt) throw Object.assign(new Error('native_account_attempt_active'), {code: 'account_changed'});
    this.accountAttempt = credentials;
    // The owning form's lifetime travels to the credential coordinator so a retired
    // caller can be refused while a known late family is still compensated.
    try {return await credentials.authenticateIfSignedOut(callback, {}, callerCurrent);}
    finally {if (this.accountAttempt === credentials) this.accountAttempt = undefined;}
  }
  signInPorticoAccount(username: string, password: string) {
    const client = this.porticoClient(), generation = this.generation;
    return this.authenticatePorticoAccount(async () => {this.assertCurrent(generation); return client.login(username, password);});
  }
  adoptPorticoTVSession(session: HostedSession, callerCurrent?: () => boolean) {
    const original = captureTVApprovalGrant(session), admitted = original.session;
    const current = () => original.current() && (!callerCurrent || callerCurrent()) && original.current();
    return this.authenticatePorticoAccount(async signal => {
      const me = await readPorticoAccount(admitted.accessToken, hostedUrl, nativeNetworkFetch, signal);
      if (!me || me.id !== admitted.account.id) throw Object.assign(new Error('native_account_identity_mismatch'), {code: 'identity_mismatch'});
      // The canonical coordinator receives the original immutable issued family,
      // even when current() now refuses it, so its exact compensation still runs.
      return admitted;
    }, current);
  }
  async localTVConsent(api: HttpLocalApi, session: () => LocalSession | undefined) {
    const current = session(), generation = this.generation; this.assertCurrent(generation);
    const selected = await nativeAppSessions.selected(); this.assertCurrent(generation);
    if (!current || !selected || selected.signIn !== 'local' || selected.connection.session.sessionFamilyId !== current.sessionFamilyId ||
        selected.connection.pin.serverId !== current.viewer.serverId || selected.connection.session.viewer.accountId !== current.viewer.accountId ||
        api.getRouteConnection()?.pin.serverId !== current.viewer.serverId || api.baseUrl !== selected.connection.logicalOrigin)
      throw Object.assign(new Error('native_consent_authority_changed'), {code: 'consent_retired'});
    const authority = (value: LocalSession): TVConsentAuthority => ({kind: 'local', origin: api.baseUrl,
      accountId: value.viewer.accountId, sessionFamilyId: value.sessionFamilyId, serverId: value.viewer.serverId});
    return new TVConsentApprover(api, authority(current), () => {
      const value = session(); return !this.disposed && generation === this.generation && value ? authority(value) : undefined;
    });
  }
  async porticoTVConsent() {
    const generation = this.generation, credentials = this.accountCredentials();
    await credentials.synchronize(); this.assertCurrent(generation);
    const account = await credentials.accessSession(); this.assertCurrent(generation);
    const authority = (value: typeof account): TVConsentAuthority => ({kind: 'portico', origin: hostedUrl,
      accountId: value.account.id, sessionFamilyId: value.familyId});
    return new TVConsentApprover(createHostedAccountApi(this.accountCredentials(), account, nativeNetworkFetch), authority(account), () => {
      const value = credentials.getSnapshot().session;
      return !this.disposed && generation === this.generation && value ? authority(value) : undefined;
    });
  }
  private async revoke(removed: readonly AppServerSession[]) {
    const results = await Promise.allSettled(removed.map(async value => {
      const record = value.connection;
      let captured: AppServerSession['connection'] | undefined = record;
      const env: ConnectionEnvironment = {...nativeServerEnvironment(record.pin.serverId), storage: {
        read: async () => captured, change: async update => {captured = update(captured);},
      }};
      // Signed route verification and /me happen on this server only. A Portico logout does
      // not need an account directory request to end the server-local session.
      let restored: Awaited<ReturnType<typeof restoreNativeSession>>;
      try {restored = await restoreNativeSession(env, undefined, record.session); if (restored) await restored.api.logout();}
      finally {restored?.api.getRouteConnection()?.dispose(); forgetSessionRoute(record.session.accessToken); if (captured) forgetSessionRoute(captured.session.accessToken);}
    }));
    const failed = results.filter(value => value.status === 'rejected');
    if (failed.length) throw Object.assign(new Error('native_session_revocation_pending'), {code: 'session_revocation_pending'});
  }
  cancel() {if (!this.disposed) {try {this.fence();} finally {this.finishFence();}}}
  dispose() {if (this.disposed) return; this.fence(); this.disposed = true; this.probe.dispose(); this.fences.clear(); this.cancellations.clear(); this.settled.clear();}
}

/** One product owner; disposal belongs to temporary owners, never to a React render cycle. */
export const nativeAccounts = new NativeAccounts();
