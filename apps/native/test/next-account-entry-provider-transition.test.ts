// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {ApiError, routeBase64} from '../../../packages/client-core/src';
import {MFARequiredError, parseAccountReturn, parseNativeAccountContinuation} from '../../../packages/client-core/src/hosted-security';
import {PorticoServicesAccountClient} from '../../../packages/client-core/src/portico-services-native';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import {CodedError} from '../../../packages/client-core/src/server-messages';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as accountWork from '../src-next/platform/account-work';
import * as continuationQueue from '../src-next/platform/continuation-queue';
import {linkNativeAbortSignals} from '../src-next/platform/abort-signals';
import * as directoryChooser from '../src-next/screens/accounts/directory-chooser';
import * as tvOpening from '../src-next/screens/accounts/tv-code-opening';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const origin = 'https://accounts.example.test';
const secret = 's'.repeat(43);
const code = 'c'.repeat(43);
const tokens = {accessToken: 'pat_fixture', refreshToken: 'prt_fixture', expiresAt: new Date(Date.now() + 3600000).toISOString()};

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const byID = (tree: any, id: string) => nodes(tree).find(n => n.props.testID === id);
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {resolve = res; reject = rej;});
  return {promise, resolve, reject};
};
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

type RenderSnapshot = Readonly<{
  kind: 'sign-in' | 'server-list-loading' | 'other';
  busy?: boolean;
  busyProvider?: 'apple' | 'google';
  testID?: string;
  title?: string;
}>;

async function fixture(context: import('node:test').TestContext, config: {
  providers?: ('google' | 'apple')[];
  canSignInApple?: boolean;
} = {}) {
  const providers = config.providers ?? ['google', 'apple'];
  const canSignInApple = config.canSignInApple ?? true;
  const theme = createTheme({isTV: false, width: 390});
  let session: any;
  let bindings = 0;
  let optionsGate = deferred<void>();
  let startReached = deferred<void>();
  let startGate = deferred<void>();
  let sheetOpened = deferred<void>();
  let browserGate = deferred<string>();
  let appleGate = deferred<{idToken: string; displayName: string}>();
  let completeReached = deferred<void>();
  let completeGate = deferred<[number, unknown]>();
  let serversReached = deferred<void>();
  let serversGate = deferred<{items: any[]}>();
  const rendered: RenderSnapshot[] = [];

  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/v1/sessions/provider') {
      startReached.resolve();
      await startGate.promise;
      const answer = body.kind === 'app'
        ? {id: 'sso_fixture', nonce: 'nonce-from-services', expiresAt: new Date(Date.now() + 600000).toISOString()}
        : {id: 'sso_fixture', authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth', expiresAt: new Date(Date.now() + 600000).toISOString()};
      return new Response(JSON.stringify(answer), {status: 200});
    }
    if (path === '/v1/sessions/provider/complete' || path === '/v1/sessions/apple') {
      completeReached.resolve();
      const [status, answer] = await completeGate.promise;
      return new Response(JSON.stringify(answer), {status});
    }
    if (path === '/v1/account') {
      return new Response(JSON.stringify({id: 'acct_fixture', username: 'ada', displayName: 'Ada'}), {status: 200});
    }
    throw new Error('Unexpected Services route ' + path);
  }) as typeof fetch;

  const client = new PorticoServicesAccountClient(origin, {name: 'Portico test phone', kind: 'phone'}, fetcher, () => 'family_fixture');
  client.options = async () => {
    await optionsGate.promise;
    return {
      password: true,
      registration: true,
      recovery: true,
      accountSecurity: false,
      verifiedContactRequired: true,
      providers: providers.map(id => ({id, enabled: true, native: id === 'apple' && canSignInApple, nativeClientIds: []})),
    };
  };

  const bridge = {
    canSignInApple,
    canOpenBrowser: true,
    loadContinuation: async () => null,
    saveContinuation: async () => {},
    newBinding: async () => ++bindings === 1 ? 'b'.repeat(43) : secret,
    cancel() {},
    openBrowser: async () => {sheetOpened.resolve(); return browserGate.promise;},
    signInApple: async () => {sheetOpened.resolve(); return appleGate.promise;},
  };

  const listeners = new Set<() => void>();
  const credentials = {
    synchronize: async () => {},
    getSnapshot: () => ({session}),
    subscribe: (fn: () => void) => {listeners.add(fn); return () => listeners.delete(fn);},
    accessSession: async () => session,
  };
  const accounts = {
    accountCredentials: () => credentials,
    onCancel: () => () => {},
    porticoClient: () => client,
    cancel() {},
    authenticatePorticoAccount: async (work: (signal: AbortSignal) => Promise<any>, current: () => boolean) => {
      assert.ok(current());
      const result = await work(new AbortController().signal);
      if (!current()) throw new CodedError('cancelled', 'retired');
      session = result;
      for (const fn of listeners) fn();
      return result;
    },
    porticoServers: async () => {serversReached.resolve(); return serversGate.promise;},
  };

  const auth = await screenModule(new URL('../src-next/platform/portico-sign-in.ts', import.meta.url), {
    react: {default: {}},
    'react-native': {
      NativeModules: {
        PorticoAccountAuth: bridge,
        PorticoNetwork: {
          sha256: async (input: string) => routeBase64(createHash('sha256').update(Buffer.from(input, 'base64url')).digest()),
        },
      },
    },
    '../../../../packages/client-core/src/hosted-security': {MFARequiredError, parseAccountReturn, parseNativeAccountContinuation},
    '../../../../packages/client-core/src/server-messages': {CodedError},
    '../../../../packages/client-core/src': {ApiError, routeBase64},
    './accounts': {nativeAccounts: accounts},
    './abort-signals': {linkNativeAbortSignals},
    './account-authority': {hostedUrl: origin},
    './continuation-queue': continuationQueue,
  });

  const phone = await screenModule(new URL('../src-next/pages/touch/accounts/SignInPage.tsx', import.meta.url), {
    react: {...React, default: React},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/frames': {SignInFrame: 'SignInFrame'},
    '../../../kit/accounts/AccountParts': {AccountDivider: 'Divider', AccountFields: 'Fields', AccountLinks: 'Links', AccountTerms: 'Terms'},
    '../../../kit/accounts/ProviderButton': {ProviderButton: 'ProviderButton'},
    '../../../kit/controls': {Button: 'Button', TextField: 'Field'},
  });

  const rn = {
    AppState: {currentState: 'active', addEventListener: () => ({remove() {}})},
    BackHandler: {addEventListener: () => ({remove() {}})},
    Platform: {isTV: false, OS: 'ios'},
    NativeModules: {PorticoAccountAuth: bridge},
    Linking: {openURL: async () => {}},
    View: 'View',
    Text: 'Text',
    Image: 'Image',
  };

  const modules: Record<string, any> = {
    react: {...React, default: React},
    'react-native': rn,
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src': {},
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError},
    '../../../../../../packages/client-core/src/route-identity': {routeOrigin: (value: string) => value},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/states': {StateLayout: 'StateLayout'},
    '../../../kit/controls': {Button: 'Button', TextField: 'Field', Focusable: 'Focusable', FormError: 'FormError'},
    '../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'},
    '../../../kit/accounts/AccountForm': {AccountForm: 'AccountForm'},
    '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'},
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'},
    '../../../kit/accounts/AccountEntryParts': {
      AccountEntryActions: 'AccountEntryActions',
      AccountEntryChoices: 'AccountEntryChoices',
      AccountEntryChoicesLegal: 'AccountEntryChoicesLegal',
      AccountEntryFootNote: 'AccountEntryFootNote',
      AccountEntryNote: 'AccountEntryNote',
      AccountEntryNotes: 'AccountEntryNotes',
      AccountEntryResend: 'AccountEntryResend',
      AccountEntrySentNotes: 'AccountEntrySentNotes',
    },
    '../../touch/accounts/SignInPage': phone,
    '../../touch/accounts/NoServersPage': {NoServersPage: 'NoServersPage'},
    '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServersPage'},
    '../../touch/accounts/ServerChooserPage': {ServerChooserPage: 'ServerChooserPage'},
    '../../../platform/account-work': accountWork,
    '../../../platform/accounts': {nativeAccounts: accounts},
    '../../../platform/portico-sign-in': auth,
    '../../../platform/server-sign-in': {NativeServerSignIn: class {static parseInvitationEntry() {return undefined;} dispose() {}}},
    '../../../platform/server-connections': {browseNearby: async () => []},
    '../../../platform/negotiation': {negotiationRefusal: () => undefined},
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}},
    '../../../screens/accounts/directory-chooser': directoryChooser,
    '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false},
    '../../../screens/accounts/tv-code-opening': tvOpening,
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}},
    '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}},
  };

  const ports = new Proxy(modules, {
    get: (obj, name) => name in obj ? obj[name as string] : new Proxy({}, {
      get: (_, exported) => (..._args: unknown[]) => {throw new Error(`Unexpected port ${String(name)}.${String(exported)}`);},
    }),
  });
  const {AccountEntryPage} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), ports);

  let tree: any;
  const host = createFabricHookHost(() => {
    tree = AccountEntryPage({onComplete: () => {}});
    if (tree?.type === phone.SignInPage) {
      rendered.push({kind: 'sign-in', busy: tree.props.busy, busyProvider: tree.props.busyProvider});
    } else if (tree?.type === 'StateLayout' && tree.props.testID === 'accounts-server-list-loading') {
      rendered.push({kind: 'server-list-loading', testID: tree.props.testID, title: tree.props.title});
    } else {
      rendered.push({kind: 'other', testID: tree?.props?.testID, title: tree?.props?.title});
    }
  });
  context.after(() => host.unmount());
  await act(() => host.mount());

  const renderSignIn = () => {
    assert.equal(tree.type, phone.SignInPage);
    return phone.SignInPage(tree.props);
  };

  return {
    tree: () => tree,
    rendered,
    renderSignIn,
    SignInPage: phone.SignInPage,
    resolveOptions: async (expectStart = true) => {
      await act(async () => {
        optionsGate.resolve();
        if (expectStart) await startReached.promise;
        await flush();
      });
    },
    resolveStart: async () => {
      await act(async () => {
        await startReached.promise;
        startGate.resolve();
        await sheetOpened.promise;
        await flush();
      });
    },
    resolveBrowser: async (value = `portico://account-return?transactionId=sso_fixture&code=${code}`) => {
      await act(async () => {
        await sheetOpened.promise;
        browserGate.resolve(value);
        await completeReached.promise;
        await flush();
      });
    },
    rejectBrowser: async (reason: unknown) => {
      await act(async () => {
        await sheetOpened.promise;
        browserGate.reject(reason);
        await flush();
      });
    },
    resolveApple: async (value = {idToken: 'apple-token', displayName: 'Ada'}) => {
      await act(async () => {
        await sheetOpened.promise;
        appleGate.resolve(value);
        await completeReached.promise;
        await flush();
      });
    },
    rejectApple: async (reason: unknown) => {
      await act(async () => {
        await sheetOpened.promise;
        appleGate.reject(reason);
        await flush();
      });
    },
    resolveComplete: async (value: [number, unknown] = [200, {tokens}]) => {
      await act(async () => {
        await completeReached.promise;
        completeGate.resolve(value);
        if (value[0] === 200) await serversReached.promise;
        await flush();
      });
    },
    resolveServers: async (items: any[] = []) => {
      await act(async () => {
        await serversReached.promise;
        serversGate.resolve({items});
        await flush();
      });
    },
    resetProviderGates: () => {
      startReached = deferred<void>();
      startGate = deferred<void>();
      sheetOpened = deferred<void>();
      browserGate = deferred<string>();
      appleGate = deferred<{idToken: string; displayName: string}>();
      completeReached = deferred<void>();
      completeGate = deferred<[number, unknown]>();
      serversReached = deferred<void>();
      serversGate = deferred<{items: any[]}>();
    },
  };
}

test('Google sign-in keeps SignInPage steady and busy until browser return, then hands off seamlessly to server-list loading', async context => {
  const f = await fixture(context);
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, false);

  // Tap "Sign in with Google" from welcome.
  f.rendered.length = 0;
  await act(() => {f.tree().props.onProvider('google');});

  // While prepare() is in flight: SignInPage stays mounted, busy=true, Google button loading.
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'google');
  let signIn = f.renderSignIn();
  assert.equal(byID(signIn, 'accounts-auth-google').props.loading, true);
  assert.equal(byID(signIn, 'accounts-auth-apple').props.loading, false);
  assert.equal(byID(signIn, 'accounts-auth-apple').props.busy, true);

  // prepare() finishes and hands off to startProvider -> openBrowser.
  await f.resolveOptions();
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'google');

  // startProvider() finishes and ASWebAuthenticationSession (openBrowser) is now open.
  await f.resolveStart();
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'google');

  // Verify "Loading your servers" NEVER rendered and busy never flickered false before browser return.
  assert.equal(f.rendered.some(r => r.kind === 'server-list-loading'), false, 'must never show "Loading your servers" before provider return');
  assert.ok(f.rendered.every(r => r.kind === 'sign-in' && r.busy === true && r.busyProvider === 'google'),
    'SignInPage must remain continuously steady and busy across welcome -> portico -> openBrowser');

  // Browser returns a valid callback: callback settlement begins and transitions to "Loading your servers".
  const beforeSettlement = f.rendered.length;
  await f.resolveBrowser();
  assert.equal(f.tree().type, 'StateLayout');
  assert.equal(f.tree().props.testID, 'accounts-server-list-loading');
  assert.equal(f.tree().props.title, defaultI18n.t('web.chooser.loading'));

  // Callback settlement finishes and hands off directly to directory loading with no SignInPage flash in between.
  await f.resolveComplete([200, {tokens}]);
  assert.equal(f.tree().type, 'StateLayout');
  assert.equal(f.tree().props.testID, 'accounts-server-list-loading');
  const settlementThroughDirectory = f.rendered.slice(beforeSettlement);
  assert.ok(settlementThroughDirectory.length > 0 && settlementThroughDirectory.every(r => r.kind === 'server-list-loading'),
    'no signed-out form may flash between callback settlement and directory loading');

  // Directory finishes loading (no servers -> NoServersPage).
  await f.resolveServers([]);
  assert.equal(f.tree().type, 'NoServersPage');
});

test('cancelling Google or Apple sign-in never shows "Loading your servers" and returns cleanly to SignInPage', async context => {
  const f = await fixture(context);
  f.rendered.length = 0;

  // Start Google sign-in from welcome, open browser, then cancel.
  await act(() => {f.tree().props.onProvider('google');});
  await f.resolveOptions();
  await f.resolveStart();
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'google');

  await f.rejectBrowser(Object.assign(new Error('Provider sign-in was cancelled.'), {code: 'provider_cancelled'}));
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, false);
  assert.equal(f.tree().props.busyProvider, undefined);
  assert.ok(f.tree().props.error, 'cancellation error displays on SignInPage');
  assert.equal(f.rendered.some(r => r.kind === 'server-list-loading'), false, 'cancelled Google flow must never show "Loading your servers"');

  // Now retry with Apple from stage='portico', then cancel Apple sheet.
  f.resetProviderGates();
  f.rendered.length = 0;
  await act(() => {f.tree().props.onProvider('apple');});
  await f.resolveStart();
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'apple');
  const signIn = f.renderSignIn();
  assert.equal(byID(signIn, 'accounts-auth-apple').props.loading, true);
  assert.equal(byID(signIn, 'accounts-auth-google').props.loading, false);

  await f.rejectApple(Object.assign(new Error('Apple sign-in was cancelled.'), {code: 'provider_cancelled'}));
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, false);
  assert.equal(f.tree().props.busyProvider, undefined);
  assert.equal(f.rendered.some(r => r.kind === 'server-list-loading'), false, 'cancelled Apple flow must never show "Loading your servers"');
});

test('unavailable provider clears busy state without showing "Loading your servers", and new-account Google reaches onboarding', async context => {
  const f = await fixture(context, {providers: ['google'], canSignInApple: false});
  f.rendered.length = 0;

  // Tap Apple when only Google is offered.
  await act(() => {f.tree().props.onProvider('apple');});
  await f.resolveOptions(false);
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, false);
  assert.equal(f.tree().props.busyProvider, undefined);
  assert.ok(f.tree().props.error, 'unavailable provider notice is shown on SignInPage');
  assert.equal(f.rendered.some(r => r.kind === 'server-list-loading'), false);

  // Now tap Google for a new user needing a username.
  f.rendered.length = 0;
  await act(() => {f.tree().props.onProvider('google');});
  await f.resolveStart();
  assert.equal(f.tree().type, f.SignInPage);
  assert.equal(f.tree().props.busy, true);
  assert.equal(f.tree().props.busyProvider, 'google');
  assert.equal(f.rendered.some(r => r.kind === 'server-list-loading'), false);

  await f.resolveBrowser();
  await f.resolveComplete([422, {error: {code: 'username_needed'}}]);
  assert.equal(f.tree().type, 'AccountForm');
  assert.equal(f.tree().props.title, defaultI18n.t('auth.chooseUsername'));
});
