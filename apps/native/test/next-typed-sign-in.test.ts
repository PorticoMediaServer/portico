import test from 'node:test';
import assert from 'node:assert/strict';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import {MFARequiredError} from '../../../packages/client-core/src/hosted-security';
import {screenModule} from './helpers/screen-harness.mjs';

const issued = (id: string) => ({account: {id, username: id}, familyId: `${id}-new`, accessToken: 'access', refreshToken: `${id}-refresh`});

async function signIn({held, answer}: {held?: string; answer: () => Promise<any>}) {
  const log: any[] = [];
  let session: any = held ? {account: {id: held}, familyId: `${held}-old`} : undefined;
  const source = (name: string) => ({password: async (username: string, password: string) => {log.push([name, username, password]); session = issued('typed');}});
  class Services {async revoke(token: string) {log.push(['revoke', token]);}}
  const {signInWithTypedPassword} = await screenModule(new URL('../src-next/pages/shared/accounts/entry/typed-sign-in.ts', import.meta.url), {
    react: {default: {}}, '../../../../../../../packages/client-core/src/server-messages': serverMessages,
    '../../../../../../../packages/client-core/src/hosted-security': {MFARequiredError},
    '../../../../../../../packages/client-core/src/portico-services-native': {PorticoServicesCredentialApi: Services},
    '../../../../platform/account-authority': {hostedUrl: 'https://accounts.example.invalid'},
    '../../../../platform/server-connections': {nativeNetworkFetch: () => {throw new Error('no direct network');}},
    '../../../../platform/accounts': {nativeAccounts: {
      accountCredentials: () => ({getSnapshot: () => ({session}), adopt: async (value: any) => {log.push(['adopt', value.account.id]); session = value;}}),
      porticoClient: () => ({login: async (username: string, password: string) => {log.push(['check', username, password]); return answer();}}),
      signOutPorticoAccount: async (scope: any) => {log.push(['sign-out', scope]); session = undefined;},
    }},
  });
  let current = true;
  return {log, session: () => session, leave: () => {current = false;},
    run: () => signInWithTypedPassword({source: source('source'), username: 'typed', password: 'secret', current: () => current,
      renew: async () => {log.push(['renew']); return source('renewed');}})};
}

test('a wrong password typed while an older Portico Account is signed in is refused, and that account stays', async () => {
  const f = await signIn({held: 'older', answer: async () => {throw new Error('wrong_password');}});
  await assert.rejects(f.run(), /wrong_password/);
  assert.deepEqual(f.log, [['check', 'typed', 'secret']], 'what was typed is what is checked');
  assert.equal(f.session().account.id, 'older');
});

test('a right password replaces the older account; the same account typed again is only renewed', async () => {
  const f = await signIn({held: 'older', answer: async () => issued('typed')});
  await f.run();
  assert.deepEqual(f.log, [['check', 'typed', 'secret'], ['sign-out', {accountId: 'older', familyId: 'older-old'}], ['adopt', 'typed']]);
  assert.equal(f.session().account.id, 'typed');
  const same = await signIn({held: 'typed', answer: async () => issued('typed')});
  await same.run();
  assert.deepEqual(same.log, [['check', 'typed', 'secret'], ['adopt', 'typed']]);
});

test('an account with two-step on leaves the older one only after its password is right, and continues on a fresh sign-in', async () => {
  const f = await signIn({held: 'older', answer: async () => {throw new MFARequiredError({} as any);}});
  await f.run();
  assert.deepEqual(f.log.map(entry => entry[0]), ['check', 'sign-out', 'renew', 'renewed']);
});

test('leaving while the password is checked signs nobody out and hands back the session nobody took', async () => {
  let release!: (value: any) => void;
  const f = await signIn({held: 'older', answer: () => new Promise(resolve => {release = resolve;})});
  const pending = f.run(); f.leave(); release(issued('typed'));
  await assert.rejects(pending, (error: any) => error.code === 'cancelled');
  assert.deepEqual(f.log.slice(1), [['revoke', 'typed-refresh']]); assert.equal(f.session().account.id, 'older');
});

test('with no older account the sign-in that is already open takes the password', async () => {
  const f = await signIn({answer: async () => {throw new Error('unused');}});
  await f.run();
  assert.deepEqual(f.log, [['source', 'typed', 'secret']]);
});
