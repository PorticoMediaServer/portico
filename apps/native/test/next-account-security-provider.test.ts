import test from 'node:test';
import assert from 'node:assert/strict';
import {screenModule} from './helpers/screen-harness.mjs';
import {deletePorticoAccount, porticoAccountEmail, porticoAccountForCall, porticoApiError} from '../../../packages/client-core/src/portico-services-native.ts';
import {parseSecurityResult} from '../../../packages/client-core/src/hosted-security.ts';
import {linkNativeAbortSignals} from '../../../packages/client-core/src/native-abort-signals.ts';
import {ApiError} from '../../../packages/client-core/src/http.ts';

const scope = {accountId: 'account', familyId: 'family'};
const hostedUrl = 'https://accounts.example.invalid';
const passwordless = {...scope, contactAddress: 'person@example.invalid', hasPassword: false, mfaEnabled: false, privateEmail: false,
  recoveryCodesRemaining: 0, providers: [{id: 'google', provider: 'google'}, {id: 'apple', provider: 'apple'}]};

async function fixture(security = passwordless) {
  let active = true;
  let session = {account: {id: 'account', username: 'person'}, familyId: 'family', accessToken: 'fixture-token'};
  const calls: {route: string; body: unknown; token: string | null}[] = [];
  const signouts: unknown[] = [];
  const tenCodes = (prefix: string) => Array.from({length: 10}, (_, index) => `${prefix}-${index + 1}`);
  let reply: (route: string, body: unknown) => Response = route => {
    if (route === 'POST /v1/account/two-step') return new Response(JSON.stringify({secret: 'fixture-secret', qrAddress: 'otpauth://totp/Fixture?secret=fixture'}), {status: 200});
    if (route === 'POST /v1/account/two-step/confirm') return new Response(JSON.stringify({recoveryCodes: tenCodes('confirm')}), {status: 200});
    if (route === 'POST /v1/account/two-step/recovery-codes') return new Response(JSON.stringify({recoveryCodes: tenCodes('regen')}), {status: 200});
    if (route === 'POST /v1/account/password' || route === 'DELETE /v1/account/two-step' || route === 'POST /v1/account/delete') return new Response(null, {status: 204});
    throw new Error('unexpected route ' + route);
  };
  const fetcher = (async (url: string, init: RequestInit) => {
    const route = `${init.method} ${url.slice(hostedUrl.length)}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({route, body, token: new Headers(init.headers).get('Authorization')});
    return reply(route, body);
  }) as typeof fetch;
  const credentials = {getSnapshot: () => ({session})};
  const {NativeAccountSecurity} = await screenModule(new URL('../src-next/platform/account-security.ts', import.meta.url), {
    react: {default: {}},
    '../../../../packages/client-core/src/portico-services-native': {deletePorticoAccount, porticoAccountEmail, porticoAccountForCall, porticoApiError},
    '../../../../packages/client-core/src/native-abort-signals': {linkNativeAbortSignals},
    '../../../../packages/client-core/src': {ApiError},
    '../../../../packages/client-core/src/account-notifications': {},
    '../../../../packages/client-core/src/hosted-security': {parseSecurityResult},
    '../../../../packages/client-core/src/presentation/errors': {presentError: (error: Error & {code?: string}) => ({body: error.code || error.message})},
    './account-work': {
      accountExpectation: (value: typeof session) => ({accountId: value.account.id, familyId: value.familyId}),
      nativeAccountWork: async (_: unknown, work: (value: typeof session) => Promise<unknown>, opening: any) => {
        if (!opening.isCurrent() || opening.signal.aborted) throw new Error('retired');
        const value = await work(session);
        if (!opening.isCurrent() || opening.signal.aborted) throw new Error('retired');
        return value;
      },
    },
    './account-password-reset': {openNativeAccountPasswordReset: async () => {}},
    './account-authority': {hostedUrl},
    './server-connections': {nativeNetworkFetch: fetcher},
  });
  const owner = {
    accountCredentials: () => credentials,
    accountClient: () => {throw new Error('retired proof/transaction client must never be called');},
    signOutPorticoAccount: async (value: unknown) => {signouts.push(value);},
  };
  const service = new NativeAccountSecurity(owner, scope, security, () => active);
  return {service, calls, signouts, setReply: (fn: typeof reply) => {reply = fn;}, retire: () => {active = false;}};
}

test('passwordless Google/Apple security mutations use hosted-next recent sign-in proof and never retired proof routes', async t => {
  const f = await fixture(); t.after(() => f.service.dispose());
  f.service.open('mfa-on'); await f.service.submit({});
  assert.equal(f.service.getSnapshot().step, 'mfa');
  await f.service.submit({code: '123456'});
  assert.equal(f.service.getSnapshot().step, 'codes');
  f.service.open('codes'); await f.service.submit({});
  assert.equal(f.service.getSnapshot().step, 'codes');
  f.service.open('mfa-off'); await f.service.submit({});
  assert.equal(f.service.getSnapshot().step, 'done');
  assert.deepEqual(f.calls.map(c => c.route), [
    'POST /v1/account/two-step', 'POST /v1/account/two-step/confirm',
    'POST /v1/account/two-step/recovery-codes', 'DELETE /v1/account/two-step',
  ]);
  assert.deepEqual(f.calls[0].body, {});
  assert.deepEqual(f.calls[2].body, {});
  assert.deepEqual(f.calls[3].body, {});
  assert.ok(f.calls.every(c => c.token === 'Bearer fixture-token'));
});

test('passwordless account deletion succeeds with recent sign-in proof and handles stale 403 sign_in_again cleanly', async t => {
  const f = await fixture(); t.after(() => f.service.dispose());
  f.setReply(() => new Response(JSON.stringify({error: {code: 'sign_in_again'}}), {status: 403}));
  f.service.open('delete'); await f.service.deleteAccount();
  assert.equal(f.service.getSnapshot().failure, 'sign_in_again');
  assert.equal(f.signouts.length, 0);
  f.setReply(() => new Response(null, {status: 204}));
  await f.service.deleteAccount();
  assert.deepEqual(f.signouts, [scope]);
  assert.deepEqual(f.calls.map(c => [c.route, c.body]), [
    ['POST /v1/account/delete', {}],
    ['POST /v1/account/delete', {}],
  ]);
});

test('passwordless email change refuses with no_password without calling retired routes', async t => {
  const f = await fixture(); t.after(() => f.service.dispose());
  f.service.open('email'); await f.service.submit({email: 'next@example.invalid'});
  assert.equal(f.service.getSnapshot().failure, 'no_password');
  assert.equal(f.calls.length, 0);
});
