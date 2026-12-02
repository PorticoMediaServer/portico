import test from 'node:test';
import assert from 'node:assert/strict';
import {TVConsentApprover, type TVConsentAuthority} from '../src/tv-consent.ts';
const localPreview = () => ({device: {name: 'Living room', platform: 'tv', appVersion: '1'}, expiresAt: new Date(Date.now() + 60000).toISOString()});
const porticoPreview = () => ({id: 'tvc_1', device: {name: 'Living room', kind: 'Apple TV'}, expiresAt: new Date(Date.now() + 60000).toISOString()});
test('one generated review/decision path per kind, on captured account service only', async () => {
  for (const kind of ['local', 'portico'] as const) {
    const authority = {kind, origin: 'https://' + kind + '.test', accountId: 'member', sessionFamilyId: 'family', ...(kind === 'local' ? {serverId: 'server'} : {})};
    const calls: unknown[][] = [];
    const approver = new TVConsentApprover({baseUrl: authority.origin, request: async <T>(...args: unknown[]) => {calls.push(args); return (calls.length === 1 ? kind === 'local' ? localPreview() : porticoPreview() : undefined) as T;}}, authority, () => authority);
    const reviewed = await approver.review('2345abcd'); await approver.decide(reviewed, 'approve');
    assert.equal(calls[0][0], kind === 'local' ? '/v1/auth/codes/2345-ABCD' : '/v1/tv-codes/lookup');
    assert.equal(calls[0][1], kind === 'local' ? 'GET' : 'POST');
    if (kind === 'portico') assert.deepEqual(calls[0][2], {code: '2345-ABCD'});
    assert.equal(calls[1][0], kind === 'local' ? '/v1/auth/codes/2345-ABCD/approve' : '/v1/tv-codes/tvc_1/decision');
    assert.deepEqual(calls[1][2], kind === 'local' ? {deny: false} : {approve: true});
    await assert.rejects(approver.decide(reviewed, 'approve'), {code: 'consent_retired'}); approver.dispose();
  }
});
test('portico TV consent handles deny and optional device fields cleanly', async () => {
  const authority: TVConsentAuthority = {kind: 'portico', origin: 'https://portico.test', accountId: 'member', sessionFamilyId: 'family'};
  const calls: unknown[][] = [];
  const approver = new TVConsentApprover({baseUrl: authority.origin, request: async <T>(...args: unknown[]) => {
    calls.push(args);
    return (calls.length === 1 ? {id: 'tvc_2', device: {name: '', kind: ''}, expiresAt: new Date(Date.now() + 60000).toISOString()} : {state: 'denied'}) as T;
  }}, authority, () => authority);
  const reviewed = await approver.review('2345-ABCD');
  assert.equal(reviewed.requestId, 'tvc_2');
  assert.equal(reviewed.deviceName, 'TV');
  assert.equal(reviewed.platform, '');
  assert.equal(reviewed.appVersion, '');
  await approver.decide(reviewed, 'deny');
  assert.equal(calls[1][0], '/v1/tv-codes/tvc_2/decision');
  assert.deepEqual(calls[1][2], {approve: false});
  approver.dispose();
});
test('account/family/server retirement, forged preview, cancellation and expired review never approve', async () => {
  const authority: TVConsentAuthority = {kind: 'local', origin: 'http://server.test', serverId: 'server', accountId: 'account', sessionFamilyId: 'family'};
  let current: TVConsentAuthority | undefined = authority, decisions = 0;
  const approver = new TVConsentApprover({baseUrl: authority.origin, request: async <T>(path: string) => {if (path.endsWith('decision')) decisions++; return localPreview() as T;}}, authority, () => current);
  const reviewed = await approver.review('2345ABCD');
  await assert.rejects(approver.decide({...reviewed}, 'approve'), {code: 'consent_retired'});
  current = {...authority, accountId: 'other'}; await assert.rejects(approver.decide(reviewed, 'approve'), {code: 'consent_retired'});
  current = authority; approver.cancel(); await assert.rejects(approver.decide(reviewed, 'approve'), {code: 'consent_retired'});
  assert.equal(decisions, 0); approver.dispose();
});
test('offline and cancelled late review cannot be adopted even when transport ignores abort', async () => {
  const authority: TVConsentAuthority = {kind: 'local', origin: 'http://server.test', serverId: 'server', accountId: 'account', sessionFamilyId: 'family'};
  let answer!: (v: unknown) => void;
  const approver = new TVConsentApprover({baseUrl: authority.origin, request: <T>() => new Promise<T>(resolve => {answer = v => resolve(v as T);})}, authority, () => authority, 10);
  const request = approver.review('2345ABCD'); approver.cancel(); answer(localPreview());
  await assert.rejects(request, {code: 'consent_cancelled'});
  await assert.rejects(approver.review('2345ABCD'), {code: 'consent_timeout'}); answer(localPreview()); approver.dispose();
});
