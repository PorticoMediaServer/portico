// A Portico Account signs in to a server on the new server, against stand-ins for the server and
// for Portico Services: the server's challenge, Services' note for it, the note back to the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setInstallationIdentity} from '../src/installation.ts';
import {porticoServerSignIn} from '../src/portico-server-sign-in.ts';
import {parseRememberedServer} from '../src/remembered-server.ts';
import type {ProfileAPI} from '../src/profile-management.ts';

const INSTALLATION = 'installation_for_portico_sign_in_00001';
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const session = () => ({accessToken: 'access_account', expiresAt: later(15), sessionId: 'ses_1', tokenGeneration: '1', sessionExpiresAt: later(60 * 24 * 90),
  deviceId: 'dev_1', installationId: INSTALLATION, refreshToken: 'refresh_token_0000000001', viewer: {accountId: 'acct', serverId: 'srv', role: 'account'}});
const signedIn = {session: session(), account: {id: 'acct', username: 'ada', role: 'member'}, profiles: [{id: 'main', name: 'Ada', color: 'blue', isPrimary: true, pinRequired: true}]};
type Call = {path: string; method: string; body: any};
function server(answers: Record<string, (call: Call) => unknown>) {
  const calls: Call[] = [];
  const api: ProfileAPI = {request: async <T>(path: string, method = 'GET', body?: unknown) => {
    const call = {path, method, body: body as any}; calls.push(call);
    const answer = answers[method + ' ' + path];
    if (!answer) throw Object.assign(new Error('not found'), {status: 404, code: 'not_found'});
    return answer(call) as T;
  }};
  return {api, calls};
}
test.beforeEach(() => setInstallationIdentity({installationId: INSTALLATION, name: 'Portico on Android', platform: 'android', app: 'portico', appVersion: '1'}));
test.after(() => setInstallationIdentity(undefined));

test('the server\'s challenge goes to Portico Services, and Services\' note goes back to the server with this device', async () => {
  const note = {payload: 'note', signature: 'sig', keyId: 'k'};
  const s = server({
    'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-srv-000000', serverId: 'srv', expiresAt: later(5)}),
    'POST /v1/auth/portico/exchange': call => call.body.challenge === 'challenge-from-srv-000000' && call.body.identity === note ? signedIn : assert.fail('the note was not sent as given'),
    'POST /v1/hosted/notices': () => ({ack: {}}),
  });
  const asked: string[] = [];
  const result = await porticoServerSignIn(s.api, 'srv', async challenge => {asked.push(challenge); return {identity: note, note: {news: 1}};});
  assert.deepEqual(asked, ['challenge-from-srv-000000'], 'Services is asked once, for the server\'s own challenge');
  assert.equal(result.kind, 'signed-in');
  assert.deepEqual(s.calls[1].body.device, {installationId: INSTALLATION, name: 'Portico on Android', platform: 'android', app: 'portico', appVersion: '1'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.calls.map(call => call.path), ['/v1/auth/portico/challenge', '/v1/auth/portico/exchange', '/v1/hosted/notices'], 'a server that is behind is given its news');
});

test('a server answering as another server is not given a note, and a refusal to carry the news does not fail the sign-in', async () => {
  const other = server({'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-elsewhere0', serverId: 'srv_other', expiresAt: later(5)})});
  let asked = 0;
  await assert.rejects(porticoServerSignIn(other.api, 'srv', async () => {asked++; return {identity: {}};}), {code: 'server_mismatch'});
  assert.equal(asked, 0, 'no note is asked for another server\'s challenge');

  const behind = server({
    'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-srv-000000', serverId: 'srv', expiresAt: later(5)}),
    'POST /v1/auth/portico/exchange': () => signedIn,
    'POST /v1/hosted/notices': () => { throw Object.assign(new Error('refused'), {status: 400, code: 'bad_note'}); },
  });
  assert.equal((await porticoServerSignIn(behind.api, 'srv', async () => ({identity: {}, note: {}}))).kind, 'signed-in');
});

test('a server opened from the new signed server list is remembered under its Portico Account with no route key', () => {
  const saved = (hosted: unknown) => ({version: '1', logicalOrigin: 'https://a1.ns.portico.direct:32400', session: session(),
    pin: {serverId: 'srv', publicKey: 'key', fingerprint: 'print'}, routes: {paired: ['https://a1.ns.portico.direct:32400']}, hosted});
  const remembered = parseRememberedServer(saved({origin: 'https://web.getportico.tv', accountId: 'acct'}));
  assert.deepEqual(remembered?.hosted, {origin: 'https://web.getportico.tv', accountId: 'acct'});
  assert.throws(() => parseRememberedServer(saved({origin: 'https://web.getportico.tv', accountId: 'acct', key: {keyId: 1}})), {code: 'invalid_saved_connection'});
});

test('joining by invitation sends its code with the note, and a note for another account is never sent', async () => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const noteFor = (accountId: string) => async (challenge: string) => ({identity: {payload: encode({kind: 'portico.identity.v1', accountId, serverId: 'srv', challenge}), signature: 's', keyId: 'k'}});
  const s = server({
    'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-srv-000000', serverId: 'srv', expiresAt: later(5)}),
    'POST /v1/auth/portico/exchange': call => (assert.equal(call.body.invitation, 'invitation-code'), signedIn),
  });
  assert.equal((await porticoServerSignIn(s.api, 'srv', noteFor('acct'), undefined, {accountId: 'acct', invitation: 'invitation-code'})).kind, 'signed-in');
  const other = server({'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-srv-000000', serverId: 'srv', expiresAt: later(5)})});
  await assert.rejects(porticoServerSignIn(other.api, 'srv', noteFor('someone-else'), undefined, {accountId: 'acct'}), {code: 'account_changed'});
  assert.deepEqual(other.calls.map(call => call.path), ['/v1/auth/portico/challenge'], 'nothing is sent to the server');
});

test('a waiting member moves to the Portico Account with the owner\'s move code: the server checks it, then its challenge, the note and the code finish the move', async () => {
  const note = {payload: btoa(JSON.stringify({accountId: 'acct'})).replace(/=+$/, ''), signature: 's', keyId: 'k'};
  const s = server({
    'POST /v1/auth/move/check': call => (assert.deepEqual(call.body, {code: 'MOVE-CODE-0001'}), {username: 'ada', next: 'portico_account'}),
    'POST /v1/auth/portico/challenge': () => ({challenge: 'challenge-from-srv-000000', serverId: 'srv', expiresAt: later(5)}),
    'POST /v1/auth/move/complete': call => (assert.equal(call.body.code, 'MOVE-CODE-0001'), assert.equal(call.body.challenge, 'challenge-from-srv-000000'), assert.equal(call.body.identity, note), assert.ok(call.body.device), signedIn),
  });
  const {checkPorticoMove, porticoMove} = await import('../src/portico-server-sign-in.ts');
  assert.deepEqual(await checkPorticoMove(s.api, {code: 'MOVE-CODE-0001'}), {username: 'ada', proof: {code: 'MOVE-CODE-0001'}});
  assert.equal((await porticoMove(s.api, 'srv', {code: 'MOVE-CODE-0001'}, async () => ({identity: note}), undefined, {accountId: 'acct'})).kind, 'signed-in');
  assert.deepEqual(s.calls.map(call => call.path), ['/v1/auth/move/check', '/v1/auth/portico/challenge', '/v1/auth/move/complete']);
  // A server moving its accounts to local sign-in is not one to move to a Portico Account.
  const local = server({'POST /v1/auth/move/check': () => ({username: 'ada', next: 'choose_password'})});
  await assert.rejects(checkPorticoMove(local.api, {code: 'MOVE-CODE-0001'}), {code: 'move_not_portico'});
  // The old username and password, on the server's own page, are answered with a ticket that stands in for them.
  const old = server({'POST /v1/auth/move/check': call => (assert.deepEqual(call.body, {username: 'ada', password: 'old password'}), {username: 'ada', next: 'portico_account', ticket: 'ticket-from-the-server-000000000000'})});
  assert.deepEqual(await checkPorticoMove(old.api, {username: 'ada', password: 'old password'}), {username: 'ada', proof: {ticket: 'ticket-from-the-server-000000000000'}});
  const noTicket = server({'POST /v1/auth/move/check': () => ({username: 'ada', next: 'portico_account'})});
  await assert.rejects(checkPorticoMove(noTicket.api, {username: 'ada', password: 'old password'}), {code: 'invalid_response'});
});

test('the secure address offered at sign-in is the origin the server names, at home or away', async () => {
  const {parseServerSignIn} = await import('../src/sign-in.ts');
  const system = (porticoOrigin: string) => ({id: 'srv', name: 'Den', apiMajor: 1, capabilities: [], setupRequired: false, signInMethods: ['portico'], porticoOrigin});
  const home = 'https://192-168-1-20.abc123.portico.direct:32500', away = 'https://198-51-100-7.abc123.portico.direct';
  assert.equal(parseServerSignIn(system(home)).secureAddress, home, 'a home address keeps the port the server listens on');
  assert.equal(parseServerSignIn(system(away)).secureAddress, away);
  assert.equal(parseServerSignIn(system('http://192.168.1.20:32500')).secureAddress, undefined);
});

test('a server says when a switch still has people to move, and only in the way it now signs in', async () => {
  const {parseServerSignIn} = await import('../src/sign-in.ts');
  const system = (signIn: string, move?: string) => ({id: 'srv', name: 'Den', apiMajor: 1, capabilities: [], setupRequired: false, signInMethods: [signIn], ...(move ? {move} : {})});
  assert.equal(parseServerSignIn(system('portico', 'to_portico'), true).move, 'to_portico');
  assert.equal(parseServerSignIn(system('password', 'to_local'), true).move, 'to_local');
  assert.equal(parseServerSignIn(system('password', 'to_portico'), true).move, null, 'a local server is not moving to Portico Accounts');
  assert.equal(parseServerSignIn(system('portico'), true).move, null);
  assert.equal(parseServerSignIn(system('portico', 'to_portico')).move, null, 'an app that does not act on a move (the phone and TV, for now) is told nothing');
  const ends = parseServerSignIn({...system('portico', 'to_portico'), moveEndsAt: '2026-12-12T00:00:00Z'}, true);
  assert.equal(ends.moveEndsAt, '2026-12-12T00:00:00Z', 'the day the old password stops moving accounts');
});
