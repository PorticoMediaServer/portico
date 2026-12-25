import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {HttpLocalApi, type LocalSession} from '../src/http.ts';
import {DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES, DEFAULT_ETAG_CACHE_MAX_TOTAL_BYTES, WeakETagCache} from '../src/etag-cache.ts';

const KiB = 1024, MiB = 1024 * KiB;
const origin = 'https://server.test';

function session(role = 'member', accessToken = 'token'): LocalSession {
  return {
    accessToken,
    expiresAt: '2030-01-01T00:00:00Z',
    viewer: {accountId: 'account', profileId: 'profile', serverId: 'server', authority: 'local', role},
    sessionFamilyId: 'family',
    tokenGeneration: '1',
    authorizationHorizon: '2030-01-01T00:00:00Z',
  };
}

/** A JSON document of exactly `chars` characters. */
function documentOf(chars: number): string {
  const text = JSON.stringify({rows: [{id: 'row', title: ''}]});
  return text.replace('"title":""', `"title":"${'x'.repeat(chars - text.length)}"`);
}

type Seen = {path: string; ifNoneMatch: string | null; status: number; bodyChars: number};

/** Answers every GET with its document, or 304 when the request names the current tag. */
function server(documents: Record<string, string>, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname, text = documents[path]!, ETag = `W/"${path}"`;
    const ifNoneMatch = new Headers(init?.headers).get('If-None-Match'), same = ifNoneMatch === ETag;
    seen.push({path, ifNoneMatch, status: same ? 304 : 200, bodyChars: same ? 0 : text.length});
    return new Response(same ? null : text, {status: same ? 304 : 200, headers: {ETag, 'Content-Type': 'application/json', ...headers}});
  };
  return {seen, fetcher};
}

function signedIn(fetcher: typeof fetch): HttpLocalApi {
  const api = new HttpLocalApi(origin, 'token', fetcher);
  api.setOutboxSession(session());
  return api;
}

/** Runs `work` and counts the values encoded to JSON while it ran. */
async function countingStringify(work: () => Promise<void>): Promise<number> {
  const original = JSON.stringify;
  let calls = 0;
  JSON.stringify = ((...args: Parameters<typeof original>) => { calls++; return original(...args); }) as typeof original;
  try { await work(); } finally { JSON.stringify = original; }
  return calls;
}

test('a large Home with no Content-Length is downloaded once, then revalidated, and is never encoded to measure it', async () => {
  const text = documentOf(180 * KiB), {seen, fetcher} = server({'/v1/home': text});
  const api = signedIn(fetcher);
  // The runtime's own fetch classes encode a value once as they load; load them before counting.
  new Request(origin);
  await new Response('{}').text();
  const answers: unknown[] = [];
  const calls = await countingStringify(async () => {
    for (let read = 0; read < 5; read++) answers.push(await api.request('/v1/home'));
  });
  assert.deepEqual(seen.map(s => s.status), [200, 304, 304, 304, 304]);
  assert.deepEqual(seen.map(s => s.ifNoneMatch), [null, ...Array(4).fill('W/"/v1/home"')]);
  assert.equal(seen.reduce((sum, s) => sum + s.bodyChars, 0), text.length, 'five reads cost one body');
  assert.deepEqual(answers[0], JSON.parse(text));
  for (const answer of answers) assert.strictEqual(answer, answers[0], 'a 304 reuses the parsed answer');
  assert.equal(calls, 0);
});

test('an answer over the entry limit is still read, but never kept', async () => {
  const {seen, fetcher} = server({'/v1/fits': documentOf(512 * KiB), '/v1/over': documentOf(512 * KiB + 1)});
  const api = signedIn(fetcher);
  for (const path of ['/v1/fits', '/v1/fits', '/v1/over', '/v1/over']) assert.ok(await api.request(path));
  assert.deepEqual(seen.map(s => [s.path, s.status]), [['/v1/fits', 200], ['/v1/fits', 304], ['/v1/over', 200], ['/v1/over', 200]]);
});

test('a compressed Content-Length never stands in for the size of the decoded answer', async () => {
  const text = documentOf(600 * KiB);
  const {seen, fetcher} = server({'/v1/home': text}, {'Content-Encoding': 'gzip', 'Content-Length': String(gzipSync(text).length)});
  const api = signedIn(fetcher);
  await api.request('/v1/home');
  await api.request('/v1/home');
  assert.deepEqual(seen.map(s => s.status), [200, 200], '1.2 MiB decoded is over the entry limit however small it was on the wire');
});

test('the total stays at 4 MiB: large answers push out the least recently used', async () => {
  assert.equal(DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES, MiB);
  assert.equal(DEFAULT_ETAG_CACHE_MAX_TOTAL_BYTES, 4 * MiB);
  const lru = new WeakETagCache();
  for (let i = 0; i < 12; i++) {
    lru.set(`home-${i}`, `W/"${i}"`, {i}, 900 * KiB);
    assert.ok(lru.bytes <= 4 * MiB);
  }
  assert.equal(lru.size, 4);
  assert.equal(lru.get('home-7'), undefined);
  assert.deepEqual(lru.get('home-11')?.value, {i: 11});

  // The same through the client: the fifth 1 MiB answer evicts the first, and only the first.
  const paths = [1, 2, 3, 4, 5].map(i => `/v1/items/${i}`);
  const {seen, fetcher} = server(Object.fromEntries(paths.map(path => [path, documentOf(512 * KiB)])));
  const api = signedIn(fetcher);
  for (const path of paths) await api.request(path);
  seen.length = 0;
  for (const path of [...paths.slice(1), paths[0]!]) await api.request(path);
  assert.deepEqual(seen.map(s => s.status), [304, 304, 304, 304, 200]);
});

test('a minimal response with json() and no text() is still read, kept and revalidated', async () => {
  const value = {rows: [{id: 'row'}]}, sent: Array<string | null> = [];
  const api = signedIn(async (_input, init) => {
    const ifNoneMatch = new Headers(init?.headers).get('If-None-Match');
    sent.push(ifNoneMatch);
    return {ok: !ifNoneMatch, status: ifNoneMatch ? 304 : 200, headers: new Headers({ETag: 'W/"1"'}), json: async () => value} as unknown as Response;
  });
  assert.deepEqual(await api.request('/v1/home'), value);
  assert.strictEqual(await api.request('/v1/home'), value);
  assert.deepEqual(sent, [null, 'W/"1"']);
});

test('a changed role never sends the earlier role\'s tag or receives its answer', async () => {
  let role = 'owner';
  const sent: Array<string | null> = [];
  // One tag for both roles, so only the client's own scope can keep the answers apart.
  const api = new HttpLocalApi(origin, 'token', async (_input, init) => {
    const ifNoneMatch = new Headers(init?.headers).get('If-None-Match');
    sent.push(ifNoneMatch);
    return ifNoneMatch ? new Response(null, {status: 304, headers: {ETag: 'W/"1"'}}) : Response.json({role}, {headers: {ETag: 'W/"1"'}});
  });
  api.setOutboxSession(session('owner'));
  assert.deepEqual(await api.request('/v1/home'), {role: 'owner'});
  role = 'member';
  api.setOutboxSession(session('member'));
  assert.deepEqual(await api.request('/v1/home'), {role: 'member'});
  assert.deepEqual(sent, [null, null]);

  // A renewed token for the same viewer and role keeps the cache.
  api.setOutboxSession(session('member', 'renewed'));
  assert.deepEqual(await api.request('/v1/home'), {role: 'member'});
  assert.equal(sent[2], 'W/"1"');
});

test('an answer still in flight when the role changes is not kept for the new role', async () => {
  const sent: Array<string | null> = [];
  let release!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  const api = new HttpLocalApi(origin, 'token', async (_input, init) => {
    sent.push(new Headers(init?.headers).get('If-None-Match'));
    return sent.length === 1 ? held : Response.json({role: 'member'}, {headers: {ETag: 'W/"1"'}});
  });
  api.setOutboxSession(session('owner'));
  const first = api.request('/v1/home');
  await new Promise<void>(resolve => setImmediate(resolve));
  api.setOutboxSession(session('member'));
  release(Response.json({role: 'owner'}, {headers: {ETag: 'W/"1"'}}));
  await first;
  assert.deepEqual(await api.request('/v1/home'), {role: 'member'});
  assert.deepEqual(sent, [null, null]);
});
