import assert from 'node:assert/strict';
import test from 'node:test';
import {servicesFetch, signInWithCode} from '../src/portico-code.ts';
import type {PorticoCodeChallenge} from '../../../web/src/platform/portico-code-sign-in.ts';

type Sent = Readonly<{method: string; path: string; headers: [string, string][]; body: string | null}>;
/** Portico Services behind the app's `services_request`: a code, optional 429, one "waiting", approval, and sign-out. */
function services(options: Readonly<{rateLimitOnce?: boolean}> = {}) {
  const sent: Sent[] = [];
  let redeems = 0;
  let rateLimited = false;
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    assert.equal(command, 'services_request');
    const request = (args as {request: Sent}).request; sent.push(request);
    const json = (status: number, value: unknown, extraHeaders: [string, string][] = []) =>
      ({status, headers: [['content-type', 'application/json'], ...extraHeaders], body: JSON.stringify(value)}) as T;
    if (request.path === '/v1/tv-codes') return json(201, {id: 'tvc_1', code: 'ABCD-EFGH', verifyUrl: 'https://web.getportico.tv/tv', verifyUrlWithCode: 'https://web.getportico.tv/tv#code=ABCD-EFGH', expiresAt: '2099-01-01T00:00:00Z', pollAfterMs: 1});
    if (request.path === '/v1/tv-codes/tvc_1/redeem') {
      if (options.rateLimitOnce && !rateLimited) {
        rateLimited = true;
        return json(429, {error: {code: 'rate_limited'}}, [['retry-after', '0']]);
      }
      return json(200, ++redeems < 2 ? {state: 'waiting', pollAfterMs: 1} : {state: 'approved', tokens: {accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: '2099-01-01T00:00:00Z'}});
    }
    if (request.path === '/v1/account') return json(200, {id: 'acc_1', username: 'justin', displayName: 'Justin'});
    if (request.path === '/v1/servers/srv_1/identity') return json(200, {identity: {note: 'for srv_1'}});
    if (request.method === 'DELETE' && request.path === '/v1/sessions/current') return {status: 204, headers: [], body: ''} as T;
    return json(404, {error: {code: 'not_found'}});
  };
  return {sent, invoke};
}

test('code is surfaced visibly, approved in browser, server note is minted, and Services session is cleaned up', async () => {
  const fake = services(), opened: string[] = [], shown: PorticoCodeChallenge[] = [];
  const access = await signInWithCode(
    fake.invoke,
    url => opened.push(url),
    {name: 'Portico Desktop on Linux', kind: 'desktop'},
    new AbortController().signal,
    {onCode: challenge => shown.push(challenge)},
  );
  assert.deepEqual(shown.map(c => c.code), ['ABCD-EFGH'], 'XXXX-XXXX verification code surfaced to UI');
  assert.deepEqual(opened, ['https://web.getportico.tv/tv#code=ABCD-EFGH'], 'the browser opens on the code, filled in');
  assert.equal(access.accountId, 'acc_1');
  const create = JSON.parse(fake.sent[0]!.body!) as {device: unknown; secretHash: string};
  assert.deepEqual(create.device, {name: 'Portico Desktop on Linux', kind: 'desktop'});
  const redeem = JSON.parse(fake.sent[1]!.body!) as {secret: string};
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(redeem.secret))).toString('base64url');
  assert.equal(hash, create.secretHash, 'only the hash of the secret was sent with the code');

  assert.deepEqual(await access.identity('srv_1', 'challenge-1'), {identity: {note: 'for srv_1'}});
  assert.ok(access.isCurrent(), 'sign-in attempt remains current so media server can redeem the minted note');
  const identityCall = fake.sent.find(r => r.path === '/v1/servers/srv_1/identity')!;
  assert.ok(identityCall.headers.some(([name, value]) => name === 'authorization' && value === 'Bearer access-1'));
  const signOuts = fake.sent.filter(r => r.method === 'DELETE' && r.path === '/v1/sessions/current');
  assert.equal(signOuts.length, 1, '90-day Services session is ended via DELETE /v1/sessions/current after minting note');
  await access.dispose?.();
  assert.equal(fake.sent.filter(r => r.method === 'DELETE' && r.path === '/v1/sessions/current').length, 1, 'dispose is idempotent');
});

test('polling respects HTTP 429 Retry-After and continues until approved', async () => {
  const fake = services({rateLimitOnce: true});
  const access = await signInWithCode(fake.invoke, () => {}, {name: 'Portico Desktop on macOS', kind: 'desktop'}, new AbortController().signal);
  assert.equal(access.accountId, 'acc_1');
  const redeemCount = fake.sent.filter(r => r.path === '/v1/tv-codes/tvc_1/redeem').length;
  assert.equal(redeemCount, 3, '1st 429 retried, 2nd waiting, 3rd approved');
  await access.dispose?.();
  assert.equal(fake.sent.filter(r => r.method === 'DELETE' && r.path === '/v1/sessions/current').length, 1, 'dispose cleans up unused session');
});

test('only Portico Services is reached through the app', async () => {
  await assert.rejects(servicesFetch(services().invoke)('https://evil.example/v1/account'), TypeError);
});

test('signInWithCode refuses non-Services verifyUrlWithCode and revokes Services session if aborted on approval', async () => {
  const sent: Sent[] = [];
  const opened: string[] = [];
  const abort = new AbortController();
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    assert.equal(command, 'services_request');
    const req = (args as {request: Sent}).request;
    sent.push(req);
    const json = (status: number, value: unknown) =>
      ({status, headers: [['content-type', 'application/json']], body: JSON.stringify(value)}) as T;
    if (req.path === '/v1/tv-codes') {
      return json(201, {
        id: 'tvc_2',
        code: 'WXYZ-1234',
        verifyUrl: 'https://evil.example/phish',
        verifyUrlWithCode: 'https://evil.example/phish#code=WXYZ-1234',
        expiresAt: '2099-01-01T00:00:00Z',
        pollAfterMs: 1,
      });
    }
    if (req.path === '/v1/tv-codes/tvc_2/redeem') {
      // Simulate abort racing with approval before /v1/account runs.
      abort.abort(new DOMException('Cancelled', 'AbortError'));
      return json(200, {
        state: 'approved',
        tokens: {accessToken: 'leaked-token', refreshToken: 'r', expiresAt: '2099-01-01T00:00:00Z'},
      });
    }
    if (req.method === 'DELETE' && req.path === '/v1/sessions/current') {
      return {status: 204, headers: [], body: ''} as T;
    }
    return json(404, {error: {code: 'not_found'}});
  };
  await assert.rejects(
    () => signInWithCode(invoke, url => opened.push(url), {name: 'Portico Desktop on Linux', kind: 'desktop'}, abort.signal),
    /Cancelled|AbortError/,
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(opened, [], 'non-Services verifyUrlWithCode must never be opened in browser');
  assert.equal(
    sent.filter(r => r.method === 'DELETE' && r.path === '/v1/sessions/current').length,
    1,
    'aborted approval still revokes minted Services session',
  );
});

test('reading the account\'s servers keeps the session for the server then chosen, until it is let go', async () => {
  const fake = services();
  const access = await signInWithCode(fake.invoke, () => {}, {name: 'Portico Desktop on Linux', kind: 'desktop'}, new AbortController().signal);
  const signOuts = () => fake.sent.filter(r => r.method === 'DELETE' && r.path === '/v1/sessions/current').length;
  await assert.rejects(access.servers(), 'a list Services does not give is not an empty one');
  assert.ok(fake.sent.some(r => r.path === '/v1/servers' && r.headers.some(([name, value]) => name === 'authorization' && value === 'Bearer access-1')));
  await access.identity('srv_1', 'challenge-1');
  await access.identity('srv_1', 'challenge-2');
  assert.equal(signOuts(), 0, 'a second server, or a second try, needs no new code');
  await access.dispose?.();
  assert.equal(signOuts(), 1);
});
