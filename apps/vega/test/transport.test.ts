import test from 'node:test';
import assert from 'node:assert/strict';
import {cancel, submit} from '../src/bridge/transport.ts';
import {utf8Exceeds} from '../src/bridge/encoding.ts';
import {exposeCredentials, onCredentialExposure, rememberCredentials, requestCredentials, verifiedCredentialOrigin} from '../src/bridge/credential-boundary.ts';
import {revokeExposedSessions} from '../src/bridge/exposure-revocation.ts';

class Request {
  static made: Request[] = [];
  readyState = 0; status = 200; responseText = ''; responseURL = ''; responseType = ''; timeout = 0; withCredentials = true;
  url = ''; method = ''; body: string | undefined; aborted = false; headers: Record<string, string> = {};
  headerCalls: [string, string][] = [];
  onload?: () => void; onerror?: () => void; ontimeout?: () => void; onabort?: () => void; onreadystatechange?: () => void; onprogress?: () => void;
  constructor() { Request.made.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headerCalls.push([name, value]); this.headers[name] = value; }
  contentLength: string | null = null;
  getResponseHeader(_name: string) { return this.contentLength; }
  getAllResponseHeaders() { return 'Content-Type: application/json'; }
  send(body?: string) { this.body = body; }
  abort() { this.aborted = true; this.onabort?.(); }
  // SDK __didReceiveResponse fires HEADERS_RECEIVED before assigning responseURL.
  receiveHeaders(status = 200, url = this.url) { this.status = status; this.responseURL = ''; this.readyState = 2; this.onreadystatechange?.(); this.responseURL = url; }
  respond(status = 200, body = '{}', url = this.url) { this.receiveHeaders(status, url); this.responseText = body; this.readyState = 3; this.onreadystatechange?.(); this.readyState = 4; this.onreadystatechange?.(); this.onload?.(); }
}
(globalThis as {XMLHttpRequest?: unknown}).XMLHttpRequest = Request;
const last = () => Request.made.at(-1)!;
let counter = 0;
const send = (url: string, method = 'GET', headers = {}, body: string | null = null, limit = 1024) => submit({identifier: String(++counter), url, method, headers, body, limit, domain: 'queue_transport', busy: 'busy'});
const code = (e: unknown) => (e as {code?: string}).code;

test('SDK dispatch retains caller header order/casing and appends no-store without replacing a caller entry', async () => {
  const response = send('https://header-policy.test/v1/system', 'GET', {Accept: 'application/json', 'cache-control': 'private', 'Cache-Control': 'max-age=0'});
  assert.deepEqual(last().headerCalls, [
    ['Accept', 'application/json'], ['cache-control', 'private'], ['Cache-Control', 'max-age=0'], ['Cache-Control', 'no-store'],
  ]);
  last().respond(); await response;
});

test('SDK headers-before-URL ordering keeps a public system read pending until validated completion', async () => {
  const response = send('http://sdk-order.test/v1/system');
  const request = last();
  let settled = false;
  void response.then(() => { settled = true; }, () => { settled = true; });
  request.receiveHeaders();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(request.aborted, false);
  request.responseText = '{"signIn":"local"}';
  request.readyState = 4; request.onreadystatechange?.(); request.onload?.();
  assert.equal((await response).body, '{"signIn":"local"}');
});

test('cancellation while the SDK is publishing headers prevents later response adoption', async () => {
  const response = send('http://sdk-cancel.test/v1/system');
  const identifier = String(counter), request = last();
  request.receiveHeaders();
  cancel(identifier);
  await assert.rejects(response);
  request.respond();
  assert.equal(request.aborted, true);
});

test('password sign-in, refresh and authenticated control work on exact HTTP and HTTPS origins', async () => {
  for (const origin of ['http://server.test:32500', 'https://server.test']) {
    const login = send(origin + '/v1/auth/login', 'POST', {}, '{"password":"dummy"}');
    assert.equal(last().body, '{"password":"dummy"}');
    assert.equal(last().withCredentials, false);
    assert.equal(last().headers['Cache-Control'], 'no-store');
    last().respond(200, JSON.stringify({accessToken: origin + '-access', refreshToken: origin + '-refresh', sessionFamilyId: origin}));
    await login;
    const refresh = send(origin + '/v1/auth/refresh', 'POST', {}, JSON.stringify({refreshToken: origin + '-refresh'}));
    last().respond(); await refresh;
    const control = send(origin + '/v1/me', 'GET', {Authorization: 'Bearer ' + origin + '-access'});
    last().respond(); assert.equal((await control).status, 200);
  }
});

test('issuer credentials cannot be sent to another origin, scheme or port', async () => {
  rememberCredentials('https://bound.test', {accessToken: 'origin-bound', refreshToken: 'refresh-bound', sessionFamilyId: 'bound'});
  for (const origin of ['https://other.test', 'http://bound.test', 'https://bound.test:444']) {
    const count = Request.made.length;
    await assert.rejects(send(origin + '/v1/me', 'GET', {Authorization: 'Bearer origin-bound'}), e => code(e) === 'credential_origin');
    await assert.rejects(send(origin + '/v1/auth/refresh', 'POST', {}, '{"refreshToken":"refresh-bound"}'));
    assert.equal(Request.made.length, count);
  }
});

test('every visible redirect status discards the response without sending a second app request', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const request = send(`https://visible-${status}.test/v1/auth/login`, 'POST', {}, '{"password":"dummy"}');
    const count = Request.made.length;
    last().respond(status);
    await assert.rejects(request, e => code(e) === 'request_redirect');
    assert.equal(Request.made.length, count);
    assert.equal(last().aborted, true);
  }
});

test('cross-origin success or error retires the family and cancels its other requests', async () => {
  for (const status of [200, 401, 500]) {
    const origin = `https://exposed-${status}.test`;
    rememberCredentials(origin, {accessToken: 'access-' + status, refreshToken: 'refresh-' + status, sessionFamilyId: 'family-' + status});
    let exposures = 0;
    const off = onCredentialExposure(event => { if (event.origin === origin) { exposures++; assert.equal(event.sessions.length, 1); } });
    const one = send(origin + '/v1/me', 'GET', {Authorization: 'Bearer access-' + status});
    const two = send(origin + '/v1/items', 'GET', {Authorization: 'Bearer access-' + status});
    const both = Promise.allSettled([one, two]);
    Request.made.at(-2)!.respond(status, '{"accessToken":"attacker"}', 'https://capture.test/v1/me');
    for (const result of await both) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') assert.equal(code(result.reason), 'credential_exposed'); }
    assert.equal(exposures, 1); off();
    await assert.rejects(send(origin + '/v1/me', 'GET', {Authorization: 'Bearer access-' + status}));
    await assert.rejects(send(origin + '/v1/auth/refresh', 'POST', {}, JSON.stringify({refreshToken: 'refresh-' + status})));
  }
});

test('missing final URL fails closed for a sensitive response', async () => {
  const request = send('https://missing.test/v1/auth/login', 'POST', {}, '{"password":"dummy"}');
  last().respond(200, '{}', '');
  await assert.rejects(request, e => code(e) === 'credential_exposed');
});

test('same-origin path changes fail; 304 validators remain valid and byte limits count UTF-8', async () => {
  const moved = send('https://same.test/v1/me', 'GET', {Authorization: 'Bearer same-token'});
  last().respond(200, '{}', 'https://same.test/v1/other');
  await assert.rejects(moved, e => code(e) === 'request_redirect');
  const cached = send('https://same.test/v1/me'); last().respond(304, ''); assert.equal((await cached).status, 304);
  const large = send('https://same.test/v1/me', 'GET', {}, null, 4); last().respond(200, 'ééé'); await assert.rejects(large);
});

test('revocation uses only the issuer, no cookies, five-second deadline and no redirected success', async () => {
  const revocation = revokeExposedSessions({origin: 'http://issuer.test', sessions: [{accessToken: 'revoke-token', hosted: false}]});
  assert.equal(last().url, 'http://issuer.test/v1/auth/session'); assert.equal(last().method, 'DELETE');
  assert.equal(last().withCredentials, false); assert.equal(last().timeout, 5000);
  last().respond(204, ''); assert.equal(await revocation, true);
  const redirected = revokeExposedSessions({origin: 'https://issuer.test', sessions: [{accessToken: 'old', refreshToken: 'hosted-refresh', hosted: true}]});
  assert.equal(last().url, 'https://issuer.test/v1/sessions/current'); assert.equal(last().method, 'DELETE');
  assert.equal(last().headers.Authorization, 'Bearer old'); assert.equal(last().body, undefined);
  last().respond(200, '{}', 'https://capture.test/revoke'); assert.equal(await redirected, false);
});

test('revocation waits for SDK URL metadata, then still requires the final exact issuer URL', async () => {
  const count = Request.made.length;
  const pending = revokeExposedSessions({origin: 'https://revoke-order.test', sessions: [{accessToken: 'fixture-token', hosted: false}]});
  const request = last(); let settled = false;
  void pending.then(() => {settled = true;});
  request.receiveHeaders(204);
  await Promise.resolve();
  assert.equal(settled, false); assert.equal(request.aborted, false);
  request.readyState = 4; request.onreadystatechange?.(); request.onload?.();
  assert.equal(await pending, true); assert.equal(Request.made.length, count + 1);
  for (const [status, url] of [[204, ''], [200, 'https://other.test/v1/auth/session'],
    [200, 'https://revoke-order.test/v1/other'], [302, 'https://revoke-order.test/v1/auth/session']] as const) {
    const before = Request.made.length;
    const refusal = revokeExposedSessions({origin: 'https://revoke-order.test', sessions: [{accessToken: 'fixture-token', hosted: false}]});
    const rejected = last(); rejected.respond(status, '', url);
    assert.equal(await refusal, false); assert.equal(rejected.aborted, true);
    assert.equal(Request.made.length, before + 1, 'containment never follows or retries a redirect');
  }
  // Even a load event while the SDK has supplied no URL must not substitute the requested URL.
  const missing = revokeExposedSessions({origin: 'https://revoke-final.test', sessions: [{accessToken: 'fixture-token', hosted: false}]});
  last().readyState = 2; last().onreadystatechange?.(); last().status = 204; last().onload?.();
  assert.equal(await missing, false);
});

test('revocation keeps the body cap and refuses network, timeout and abort without a second request', async () => {
  for (const failure of ['declared-body', 'streamed-body', 'network', 'timeout', 'abort'] as const) {
    const before = Request.made.length;
    const pending = revokeExposedSessions({origin: 'https://revoke-limits.test', sessions: [{accessToken: 'fixture-token', hosted: false}]});
    const request = last();
    if (failure === 'declared-body') {request.contentLength = '65537'; request.respond(204, '');}
    else if (failure === 'streamed-body') {request.receiveHeaders(); request.responseText = 'x'.repeat(65537); request.onprogress?.();}
    else if (failure === 'network') request.onerror?.();
    else if (failure === 'timeout') request.ontimeout?.();
    else request.abort();
    assert.equal(await pending, false); assert.equal(request.aborted, true);
    assert.equal(Request.made.length, before + 1);
  }
});

test('revocation retains its independent five-second deadline while response metadata is incomplete', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const pending = revokeExposedSessions({origin: 'https://revoke-deadline.test', sessions: [{accessToken: 'fixture-token', hosted: false}]});
  const request = last(); request.readyState = 2; request.onreadystatechange?.();
  let settled = false; void pending.then(() => {settled = true;});
  t.mock.timers.tick(4999); await Promise.resolve();
  assert.equal(settled, false); assert.equal(request.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(await pending, false); assert.equal(request.aborted, true); assert.equal(request.timeout, 5000);
});

test('a fresh signed nonce proof may admit the same server at an alternate exact origin', () => {
  for (const origin of ['https://old-route.test', 'http://new-route.test:32500']) {
    requestCredentials(origin + '/v1/system/identity-proof', {}, JSON.stringify({baseUrl: origin, nonce: 'N'.repeat(43)}));
    verifiedCredentialOrigin({kind: 'portico.route-proof', version: '1', baseUrl: origin, nonce: 'N'.repeat(43), fingerprint: 'same-identity'});
  }
  rememberCredentials('https://old-route.test', {accessToken: 'routed-token'});
  assert.equal(requestCredentials('http://new-route.test:32500/v1/me', {Authorization: 'Bearer routed-token'}, null), true);
  assert.throws(() => requestCredentials('http://unverified-route.test/v1/me', {Authorization: 'Bearer routed-token'}, null));
});

test('an ordinary network failure does not sign the viewer out as an exposure', async () => {
  let exposed = false;
  const off = onCredentialExposure(event => { if (event.origin === 'https://offline.test') exposed = true; });
  const request = send('https://offline.test/v1/me', 'GET', {Authorization: 'Bearer offline-token'});
  last().status = 0; last().readyState = 4; last().onreadystatechange?.(); last().onerror?.();
  await assert.rejects(request, e => code(e) === 'queue_transport');
  assert.equal(exposed, false); off();
});

test('identity proof public exception does not hide passwords, and media grants are retired on exposure', async () => {
  let exposures = 0;
  const off = onCredentialExposure(event => { if (event.origin === 'https://proof-secret.test') exposures++; });
  const proof = send('https://proof-secret.test/v1/system/identity-proof', 'POST', {}, JSON.stringify({baseUrl: 'https://proof-secret.test', nonce: 'N'.repeat(43), password: 'dummy'}));
  last().respond(200, '{}', 'https://capture.test/proof');
  await assert.rejects(proof, e => code(e) === 'credential_exposed'); assert.equal(exposures, 1); off();
  const media = send('https://grant-secret.test/v1/media/SCOPEDGRANT/file');
  last().respond(200, '{}', 'https://capture.test/file');
  await assert.rejects(media, e => code(e) === 'credential_exposed');
  const count = Request.made.length;
  await assert.rejects(send('https://grant-secret.test/v1/media/SCOPEDGRANT/file'));
  assert.equal(Request.made.length, count);
});

test('the real crypto bridge admits an alternate origin only after a valid nonce-bound signature', async () => {
  const {ed25519} = await import('@noble/curves/ed25519');
  const {base64Url, utf8} = await import('../src/bridge/encoding.ts');
  const {PorticoNetwork} = await import('../src/bridge/network.ts');
  const secret = new Uint8Array(32).fill(11), otherKey = new Uint8Array(32).fill(12);
  const publicKey = base64Url(ed25519.getPublicKey(secret));
  const nonce = 'S'.repeat(43);
  for (const [origin, valid] of [['https://signed-old.test', true], ['http://signed-new.test:32500', false]] as const) {
    requestCredentials(origin + '/v1/system/identity-proof', {}, JSON.stringify({baseUrl: origin, nonce}));
    const payload = utf8(JSON.stringify({kind: 'portico.route-proof', version: '1', baseUrl: origin, nonce, fingerprint: 'signed-server'}));
    assert.equal(await PorticoNetwork.verify(publicKey, base64Url(ed25519.sign(payload, valid ? secret : otherKey)), base64Url(payload)), valid);
    if (valid) rememberCredentials(origin, {accessToken: 'signed-route-token'});
    else {
      assert.throws(() => requestCredentials(origin + '/v1/me', {Authorization: 'Bearer signed-route-token'}, null));
      assert.equal(await PorticoNetwork.verify(publicKey, base64Url(ed25519.sign(payload, secret)), base64Url(payload)), true);
      assert.equal(requestCredentials(origin + '/v1/me', {Authorization: 'Bearer signed-route-token'}, null), true);
    }
  }
});

test('local server sign-out (DELETE /v1/auth/session) retires tokens and frees session slots', async () => {
  const origin = 'http://local-signout.test:32500';
  for (let i = 0; i < 10; i++) {
    const access = `local-access-${i}`, refresh = `local-refresh-${i}`;
    rememberCredentials(origin, {accessToken: access, refreshToken: refresh, sessionFamilyId: `family-${i}`});
    const out = send(origin + '/v1/auth/session', 'DELETE', {Authorization: `Bearer ${access}`});
    last().respond(204, '');
    assert.equal((await out).status, 204);
    await assert.rejects(send(origin + '/v1/me', 'GET', {Authorization: `Bearer ${access}`}), e => code(e) === 'credential_origin');
    await assert.rejects(send(origin + '/v1/auth/refresh', 'POST', {}, JSON.stringify({refreshToken: refresh})), e => code(e) === 'credential_origin');
  }
});

test('empty secret query params and blank bearer headers stay sensitive without poisoning other origins', () => {
  assert.equal(requestCredentials('https://empty-a.test/v1/items?key=&token=', {Authorization: 'Bearer   '}, null), true);
  assert.equal(requestCredentials('https://empty-b.test/v1/items?key=&token=', {Authorization: 'Bearer '}, null), true);
});

test('a body is measured as UTF-8, and read only when its length does not settle it', () => {
  // A lone surrogate is three bytes and does not swallow the character after it.
  for (const [text, bytes] of [['\ud800a', 4], ['🎬', 4], ['\ud800', 3], ['aé€🎬', 10], ['', 0]] as const) {
    assert.equal(utf8Exceeds(text, bytes), false, `${bytes} bytes fit in ${bytes}`);
    if (bytes) assert.equal(utf8Exceeds(text, bytes - 1), true, `${bytes} bytes do not fit in ${bytes - 1}`);
  }
  let read = 0;
  const watched = (length: number) => ({length, charCodeAt: () => { read++; return 0x61; }}) as unknown as string;
  assert.equal(utf8Exceeds(watched(1000), 3000), false);
  assert.equal(utf8Exceeds(watched(3001), 3000), true);
  assert.equal(read, 0, 'the length alone settles both');
  assert.equal(utf8Exceeds(watched(1001), 3000), false);
  assert.equal(read, 1001);
});

test('P0-2: GET v2, GET v1, and legacy POST v1 identity proofs admit LAN promotion while forged/mismatched proofs throw credential_origin', async () => {
  const {ed25519} = await import('@noble/curves/ed25519');
  const {sha256} = await import('@noble/hashes/sha2');
  const {base64Url, concat, utf8} = await import('../src/bridge/encoding.ts');
  const {PorticoNetwork} = await import('../src/bridge/network.ts');

  const makeIdentity = (fill: number) => {
    const secret = new Uint8Array(32).fill(fill);
    const rawPublicKey = ed25519.getPublicKey(secret);
    const publicKey = base64Url(rawPublicKey);
    const fingerprint = base64Url(sha256(rawPublicKey));
    const serverId = 'srv_' + base64Url(sha256(concat(utf8('portico.server.identity.v1\0'), rawPublicKey)));
    const signProof = (doc: Record<string, unknown>, signingKey = secret) => {
      const payload = utf8(JSON.stringify(doc));
      return {payload: base64Url(payload), signature: base64Url(ed25519.sign(payload, signingKey))};
    };
    return {secret, publicKey, fingerprint, serverId, signProof};
  };

  // 1. CORS-simple GET v2 proof -> WAN to LAN promotion succeeds.
  {
    const id = makeIdentity(21);
    const wan = 'https://vega-v2-wan.test:32500';
    const lan = 'http://192.168.1.50:32500';
    const nonceWan = 'A'.repeat(43);
    const nonceLan = 'B'.repeat(43);
    const certFp = base64Url(new Uint8Array(32).fill(7));

    assert.equal(requestCredentials(`${wan}/v1/system/identity-proof?nonce=${nonceWan}&baseUrl=${encodeURIComponent(wan)}`, {Accept: 'application/json; portico-route-proof=2'}, null), false);
    const wanSigned = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: wan, nonce: nonceWan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint, tlsCertificateFingerprints: [certFp]});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wanSigned.signature, wanSigned.payload), true);
    rememberCredentials(wan, {accessToken: 'vega-v2-access'});

    assert.equal(requestCredentials(`${lan}/v1/system/identity-proof?nonce=${nonceLan}&baseUrl=${encodeURIComponent(lan)}`, {Accept: 'application/json; portico-route-proof=2'}, null), false);
    const lanSigned = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: lan, nonce: nonceLan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, lanSigned.signature, lanSigned.payload), true);

    assert.equal(requestCredentials(`${lan}/v1/me`, {Authorization: 'Bearer vega-v2-access'}, null), true);
  }

  // 2. CORS-simple GET v1 proof (including omitted baseUrl query param) -> LAN promotion succeeds.
  {
    const id = makeIdentity(22);
    const wan = 'https://vega-v1-wan.test:32500';
    const lan = 'http://192.168.1.51:32500';
    const nonceWan = 'C'.repeat(43);
    const nonceLan = 'D'.repeat(43);
    const certFp = base64Url(new Uint8Array(32).fill(8));

    assert.equal(requestCredentials(`${wan}/v1/system/identity-proof?nonce=${nonceWan}&baseUrl=${encodeURIComponent(wan)}`, {}, null), false);
    const wanSigned = id.signProof({kind: 'portico.route-proof', version: '1', baseUrl: wan, nonce: nonceWan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint, certificates: [certFp]});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wanSigned.signature, wanSigned.payload), true);
    rememberCredentials(wan, {accessToken: 'vega-v1-get-access'});

    assert.equal(requestCredentials(`${lan}/v1/system/identity-proof?nonce=${nonceLan}`, {}, null), false);
    const lanSigned = id.signProof({kind: 'portico.route-proof', version: '1', baseUrl: lan, nonce: nonceLan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, lanSigned.signature, lanSigned.payload), true);

    assert.equal(requestCredentials(`${lan}/v1/me`, {Authorization: 'Bearer vega-v1-get-access'}, null), true);
  }

  // 3. Legacy POST v1 proof -> LAN promotion succeeds.
  {
    const id = makeIdentity(23);
    const wan = 'https://vega-post-wan.test:32500';
    const lan = 'http://192.168.1.52:32500';
    const nonceWan = 'E'.repeat(43);
    const nonceLan = 'F'.repeat(43);

    assert.equal(requestCredentials(`${wan}/v1/system/identity-proof`, {}, JSON.stringify({baseUrl: wan, nonce: nonceWan})), false);
    const wanSigned = id.signProof({kind: 'portico.route-proof', version: '1', baseUrl: wan, nonce: nonceWan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wanSigned.signature, wanSigned.payload), true);
    rememberCredentials(wan, {accessToken: 'vega-v1-post-access'});

    assert.equal(requestCredentials(`${lan}/v1/system/identity-proof`, {}, JSON.stringify({baseUrl: lan, nonce: nonceLan})), false);
    const lanSigned = id.signProof({kind: 'portico.route-proof', version: '1', baseUrl: lan, nonce: nonceLan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, lanSigned.signature, lanSigned.payload), true);

    assert.equal(requestCredentials(`${lan}/v1/me`, {Authorization: 'Bearer vega-v1-post-access'}, null), true);
  }

  // 4. Forged signature, wrong nonce, wrong origin, wrong version/cert field, and mismatched key/fingerprint are all rejected with credential_origin.
  {
    const id = makeIdentity(24);
    const attacker = makeIdentity(25);
    const wan = 'https://vega-reject-wan.test:32500';
    const nonceWan = 'G'.repeat(43);
    requestCredentials(`${wan}/v1/system/identity-proof?nonce=${nonceWan}&baseUrl=${encodeURIComponent(wan)}`, {}, null);
    const wanSigned = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: wan, nonce: nonceWan, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wanSigned.signature, wanSigned.payload), true);
    rememberCredentials(wan, {accessToken: 'vega-reject-access'});

    // (a) Forged signature
    const forgedLan = 'http://192.168.1.60:32500';
    const nonceA = 'H'.repeat(43);
    requestCredentials(`${forgedLan}/v1/system/identity-proof?nonce=${nonceA}&baseUrl=${encodeURIComponent(forgedLan)}`, {}, null);
    const forged = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: forgedLan, nonce: nonceA, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint}, attacker.secret);
    assert.equal(await PorticoNetwork.verify(id.publicKey, forged.signature, forged.payload), false);
    assert.throws(() => requestCredentials(`${forgedLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    // (b) Wrong nonce
    const wrongNonceLan = 'http://192.168.1.61:32500';
    requestCredentials(`${wrongNonceLan}/v1/system/identity-proof?nonce=${'I'.repeat(43)}&baseUrl=${encodeURIComponent(wrongNonceLan)}`, {}, null);
    const wrongNonce = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: wrongNonceLan, nonce: 'J'.repeat(43), serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wrongNonce.signature, wrongNonce.payload), true);
    assert.throws(() => requestCredentials(`${wrongNonceLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    // (c) Wrong baseUrl query param on GET (origin mismatch)
    const wrongQueryLan = 'http://192.168.1.62:32500';
    const nonceC = 'K'.repeat(43);
    requestCredentials(`${wrongQueryLan}/v1/system/identity-proof?nonce=${nonceC}&baseUrl=${encodeURIComponent('https://evil.test')}`, {}, null);
    const queryProof = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: wrongQueryLan, nonce: nonceC, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, queryProof.signature, queryProof.payload), true);
    assert.throws(() => requestCredentials(`${wrongQueryLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    // (d) Wrong origin inside signed proof payload
    const wrongPayloadLan = 'http://192.168.1.63:32500';
    const nonceD = 'L'.repeat(43);
    requestCredentials(`${wrongPayloadLan}/v1/system/identity-proof?nonce=${nonceD}&baseUrl=${encodeURIComponent(wrongPayloadLan)}`, {}, null);
    const wrongOriginProof = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: 'http://192.168.1.64:32500', nonce: nonceD, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, wrongOriginProof.signature, wrongOriginProof.payload), true);
    assert.throws(() => requestCredentials(`${wrongPayloadLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    // (e) Mismatched v2 field (`certificates` instead of `tlsCertificateFingerprints`) and unsupported version `'3'`
    const badSchemaLan = 'http://192.168.1.65:32500';
    const nonceE = 'M'.repeat(43);
    const certFp = base64Url(new Uint8Array(32).fill(9));
    requestCredentials(`${badSchemaLan}/v1/system/identity-proof?nonce=${nonceE}&baseUrl=${encodeURIComponent(badSchemaLan)}`, {}, null);
    const badV2 = id.signProof({kind: 'portico.route-proof', version: '2', baseUrl: badSchemaLan, nonce: nonceE, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint, certificates: [certFp]});
    assert.equal(await PorticoNetwork.verify(id.publicKey, badV2.signature, badV2.payload), true);
    assert.throws(() => requestCredentials(`${badSchemaLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    const badV3 = id.signProof({kind: 'portico.route-proof', version: '3', baseUrl: badSchemaLan, nonce: nonceE, serverId: id.serverId, publicKey: id.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(id.publicKey, badV3.signature, badV3.payload), true);
    assert.throws(() => requestCredentials(`${badSchemaLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');

    // (f) Attacker signs a payload claiming victim's fingerprint with attacker's publicKey
    const spoofedFpLan = 'http://192.168.1.66:32500';
    const nonceF = 'P'.repeat(43);
    requestCredentials(`${spoofedFpLan}/v1/system/identity-proof?nonce=${nonceF}&baseUrl=${encodeURIComponent(spoofedFpLan)}`, {}, null);
    const spoofed = attacker.signProof({kind: 'portico.route-proof', version: '2', baseUrl: spoofedFpLan, nonce: nonceF, serverId: id.serverId, publicKey: attacker.publicKey, fingerprint: id.fingerprint});
    assert.equal(await PorticoNetwork.verify(attacker.publicKey, spoofed.signature, spoofed.payload), true);
    assert.throws(() => requestCredentials(`${spoofedFpLan}/v1/me`, {Authorization: 'Bearer vega-reject-access'}, null), e => code(e) === 'credential_origin');
  }
});

test('an app left on for weeks forgets old media grants, and still tells whose the newest are', () => {
  const origin = 'http://grants.test', other = 'http://elsewhere.test';
  const media = (n: number, at = origin) => requestCredentials(`${at}/v1/media/grant-${n}/s1.m4s`, {}, null);
  // More titles, subtitles and channels than the whole ledger of sign-ins holds.
  for (let n = 0; n < 3000; n++) {
    assert.equal(media(n), true);
    media(0); // one that stays in use is not the one forgotten
  }
  assert.equal(requestCredentials(`${origin}/v1/media/subtitles/cue-grant/1/1?token=query-grant`, {}, null), true);
  // Signing in is not crowded out by them.
  rememberCredentials(origin + '/v1/auth/login', {accessToken: 'grants-access', refreshToken: 'grants-refresh', sessionFamilyId: 'grants'});
  assert.equal(requestCredentials(origin + '/v1/me', {Authorization: 'Bearer grants-access'}, null), true);
  for (const held of [0, 2999]) assert.throws(() => media(held, other), {code: 'credential_origin'});
  assert.throws(() => requestCredentials(`${other}/v1/media/x/s1.m4s?token=query-grant`, {}, null), {code: 'credential_origin'});
  // A sign-in's own token in a media address is still held to the strict ledger.
  assert.throws(() => requestCredentials(`${other}/v1/media/x/s1.m4s?token=grants-access`, {}, null), {code: 'credential_origin'});
  // Exposed with everything else of this server, a grant is not used again.
  exposeCredentials(origin + '/v1/media/grant-2999/s1.m4s');
  assert.throws(() => media(2999), {code: 'credential_origin'});
  assert.throws(() => requestCredentials(origin + '/v1/me', {Authorization: 'Bearer grants-access'}, null), {code: 'credential_origin'});
});
