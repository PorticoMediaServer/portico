import test from 'node:test';
import assert from 'node:assert/strict';
import {screenModule} from './helpers/screen-harness.mjs';
import {porticoAccountForCall, porticoApiError} from '../../../packages/client-core/src/portico-services-native.ts';
import {routeBytes} from '../../../packages/client-core/src/route-identity.ts';
import {CodedError} from '../../../packages/client-core/src/server-messages.ts';
import {throwIfAborted} from '../../../packages/client-core/src/abort-lifetime.ts';

const serverId = 'srv_' + Buffer.alloc(32, 7).toString('base64url');
const hostedUrl = 'https://accounts.example.invalid';

async function fixture(handlers: Record<string, (body: unknown) => Response>) {
  let session = {account: {id: 'acct_1', username: 'ada', displayName: 'Ada'}, familyId: 'fam_1', accessToken: 'pat_1'};
  const calls: {route: string; body: unknown; auth: string | null}[] = [];
  let declinedCount = 0;
  const credentials = {
    synchronize: async () => {},
    accessSession: async () => session,
    getSnapshot: () => ({session}),
  };
  const fetcher = (async (url: string, init: RequestInit) => {
    const route = `${init.method} ${url.slice(hostedUrl.length)}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({route, body, auth: new Headers(init.headers).get('Authorization')});
    const handler = handlers[route];
    if (!handler) throw new Error('unexpected route ' + route);
    return handler(body);
  }) as typeof fetch;
  const {NativeSetupApproval} = await screenModule(new URL('../src-next/platform/setup-approval.ts', import.meta.url), {
    react: {default: {}},
    '../../../../packages/client-core/src/server-clock': {serverNow: () => Date.parse('2026-12-01T00:00:00Z')},
    '../../../../packages/client-core/src': {throwIfAborted},
    '../../../../packages/client-core/src/portico-services-native': {porticoAccountForCall, porticoApiError},
    '../../../../packages/client-core/src/route-identity': {routeBytes},
    '../../../../packages/client-core/src/server-messages': {CodedError},
    './accounts': {nativeAccounts: {accountCredentials: () => credentials}},
    './server-connections': {nativeNetworkFetch: fetcher},
    './account-authority': {hostedUrl},
  });
  const source = new AbortController(), opening = new AbortController();
  const approval = new NativeSetupApproval(
    {code: 'ABCD-EFGH', serverId, name: 'Studio', origin: 'https://studio.example', transactionId: 'tx_1', expiresAt: '2026-12-01T00:10:00Z'},
    async () => {}, source.signal,
    {signal: opening.signal, current: () => true, canApprove: () => true},
    () => {declinedCount++;},
  );
  return {approval, calls, declinedCount: () => declinedCount, switchAccount: () => {session = {...session, familyId: 'fam_2'};}};
}

test('NativeSetupApproval reviews via POST /v1/approvals/lookup and approves via POST /v1/approvals/{id}/decision', async () => {
  const f = await fixture({
    'POST /v1/approvals/lookup': () => new Response(JSON.stringify({id: 'apr_1', serverId, serverName: 'Studio', purpose: 'setup', code: 'ABCD-EFGH'}), {status: 200}),
    'POST /v1/approvals/apr_1/decision': () => new Response(JSON.stringify({state: 'approved', returnUrl: 'https://studio.example/setup/return', approval: 'signed'}), {status: 200}),
  });
  const review = await f.approval.review();
  assert.deepEqual(review, {approved: false, serverName: 'Studio', address: 'https://studio.example', accountName: 'Ada'});
  await f.approval.approve();
  assert.deepEqual(f.calls.map(c => [c.route, c.body, c.auth]), [
    ['POST /v1/approvals/lookup', {code: 'ABCD-EFGH'}, 'Bearer pat_1'],
    ['POST /v1/approvals/lookup', {code: 'ABCD-EFGH'}, 'Bearer pat_1'],
    ['POST /v1/approvals/apr_1/decision', {approve: true}, 'Bearer pat_1'],
  ]);
  f.approval.dispose();
});

test('NativeSetupApproval refuses mismatched serverId, serverName, or purpose without deciding', async () => {
  for (const bad of [
    {id: 'apr_1', serverId, serverName: 'Wrong', purpose: 'setup', code: 'ABCD-EFGH'},
    {id: 'apr_1', serverId, serverName: 'Studio', purpose: 'switch', code: 'ABCD-EFGH'},
    {id: 'apr_1', serverId, serverName: 'Studio', purpose: 'setup', code: 'ZZZZ-YYYY'},
  ]) {
    const f = await fixture({
      'POST /v1/approvals/lookup': () => new Response(JSON.stringify(bad), {status: 200}),
    });
    await assert.rejects(f.approval.review(), {code: 'invalid_return'});
    f.approval.dispose();
  }
});
