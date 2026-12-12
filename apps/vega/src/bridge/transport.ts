import {vegaControlHeaderEntries} from '../../../../packages/client-core/src/vega-control-transport';
import {failure} from './events';
import {checkResponse, forgetSession, jsonValue, onCredentialExposure, rememberCredentials, requestCredentials} from './credential-boundary';

/** Bounded SDK control transport. Redirects are detected after following, not prevented. */
export type WireResponse = {status: number; headers: Record<string, string>; body: string};
type Settle = {resolve(value: WireResponse): void; reject(error: Error): void};
type Pending = Settle & {identifier: string; domain: string; url: string; method: string; headers: Record<string, string>; body: string | null; limit: number; sensitive: boolean; xhr?: XMLHttpRequest; started: boolean; done: boolean; timer?: ReturnType<typeof setTimeout>};

const MAX_ACTIVE = 12, MAX_WAITING = 64, TIMEOUT_MS = 15000, PROGRESS_TIMEOUT_MS = 5000;
const PROGRESS = /\/v1\/playback\/sessions\/[^/?#]+\/progress(?:$|\?)/;
// Fast pre-check before parsing multi-MB API responses for credential binding:
// only ASCII-letter \u004x..\u007x escapes or literal secret key names can produce
// a key matched by credential-boundary's secretNames / accessToken checks.
const MAY_CONTAIN_CREDENTIAL = /accessToken|refreshToken|trustToken|profileProof|deviceCode|pairingToken|\\u00[4-7][0-9a-f]/i;
const requests = new Map<string, Pending>();
const waiting: Pending[] = [];
let active = 0;
let retiring = false;

export type Admission = {identifier: string; url: string; method: string; headers: unknown; body: string | null; limit: number; domain: string; busy: string};

export function submit(admission: Admission): Promise<WireResponse> {
  return new Promise((resolve, reject) => {
    const {identifier, domain} = admission;
    let sensitive: boolean;
    try { sensitive = requestCredentials(admission.url, admission.headers, admission.body); } catch (error) { reject(error as Error); return; }
    // A progress report never waits behind other requests: the next one replaces it. Queueing it
    // would only deliver a stale position late.
    const progress = admission.method === 'PUT' && PROGRESS.test(admission.url);
    if (requests.has(identifier) || (active >= MAX_ACTIVE && (progress || waiting.length >= MAX_WAITING))) { reject(failure(domain, admission.busy)); return; }
    const headers: Record<string, string> = {};
    if (admission.headers && typeof admission.headers === 'object') {
      for (const [key, value] of Object.entries(admission.headers as Record<string, unknown>)) if (typeof value === 'string') headers[key] = value;
    }
    const pending: Pending = {identifier, domain, url: admission.url, method: admission.method, headers, body: admission.body, limit: admission.limit, sensitive, resolve, reject, started: false, done: false};
    pending.timer = setTimeout(() => finish(pending, 'The queue request could not be confirmed.'), limitFor(pending.url));
    requests.set(identifier, pending);
    if (active < MAX_ACTIVE) start(pending); else waiting.push(pending);
  });
}

export function cancel(identifier: string): void {
  const pending = requests.get(identifier);
  if (pending) finish(pending, 'Queue request cancelled.');
}

/**
 * A request that asks the server to hold it (`waitMs`, the events long poll) is given that
 * long and a margin; every other request has the Apple module's 15 s. Without this each quiet
 * poll ended as a transport failure, which the player took for a lost route: it paused and
 * resumed whatever was playing, every 15 s.
 */
function limitFor(url: string): number {
  if (PROGRESS.test(url)) return PROGRESS_TIMEOUT_MS;
  const asked = /[?&]waitMs=(\d{1,5})(&|$)/.exec(url);
  return asked ? Math.max(TIMEOUT_MS, Number(asked[1]) + 10_000) : TIMEOUT_MS;
}

/** Bytes of `text` as UTF-8, without building the encoding. */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) < 0xe000) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

function detachXhr(xhr: XMLHttpRequest | undefined): void {
  if (!xhr) return;
  xhr.onreadystatechange = null;
  xhr.onprogress = null;
  xhr.onerror = null;
  xhr.ontimeout = null;
  xhr.onabort = null;
  xhr.onload = null;
}

function start(pending: Pending): void {
  try { requestCredentials(pending.url, pending.headers, pending.body); } catch (error) { finish(pending, undefined, undefined, error as Error); return; }
  pending.started = true;
  active++;
  try {
    const xhr = new XMLHttpRequest();
    pending.xhr = xhr;
    xhr.open(pending.method, pending.url);
    xhr.timeout = limitFor(pending.url);
    xhr.withCredentials = false;
    xhr.responseType = 'text';
    for (const [key, value] of vegaControlHeaderEntries(pending.headers)) xhr.setRequestHeader(key, value);
    let verifiedUrl: string | undefined;
    let verifiedStatus = -1;
    let contentLengthChecked = false;
    let contentLengthOver = false;
    const declaredOver = () => {
      if (!contentLengthChecked) {
        const raw = xhr.getResponseHeader('Content-Length');
        if (raw !== null) {
          contentLengthChecked = true;
          const declared = Number(raw);
          contentLengthOver = Number.isFinite(declared) && declared > pending.limit;
        }
      }
      return contentLengthOver;
    };
    const over = (loaded?: number) => {
      if (declaredOver()) return true;
      if (typeof loaded === 'number' && Number.isFinite(loaded) && loaded > 0) return loaded > pending.limit;
      return (xhr.responseText?.length ?? 0) > pending.limit;
    };
    const verify = () => {
      const answered = xhr.responseURL;
      if (verifiedUrl !== undefined && answered === verifiedUrl && xhr.status === verifiedStatus) return true;
      try { checkResponse(pending.url, answered, xhr.status, pending.sensitive); } catch (error) { finish(pending, undefined, undefined, error as Error); return false; }
      verifiedUrl = answered;
      verifiedStatus = xhr.status;
      return true;
    };
    xhr.onreadystatechange = () => {
      if (xhr.readyState >= 2 && xhr.status !== 0 && !pending.done) {
        // Kepler dispatches HEADERS_RECEIVED synchronously before assigning responseURL.
        // No response is adopted here; validate the actual URL on LOADING/DONE (and load),
        // where an absent or changed URL must still fail closed.
        if (xhr.readyState === 2 && !xhr.responseURL) return;
        if (!verify()) return;
        if (over()) finish(pending, 'Queue response exceeded its limit.');
      }
    };
    xhr.onprogress = event => { if (!pending.done && over((event as {loaded?: number} | undefined)?.loaded)) finish(pending, 'Queue response exceeded its limit.'); };
    xhr.onerror = () => finish(pending, 'The queue request could not be confirmed.');
    xhr.ontimeout = () => finish(pending, 'The queue request could not be confirmed.');
    xhr.onabort = () => finish(pending, 'Queue request cancelled.');
    xhr.onload = () => {
      if (pending.done) return;
      if (!verify()) return;
      const body = xhr.responseText ?? '';
      if (utf8Length(body) > pending.limit) { finish(pending, 'Queue response exceeded its limit.'); return; }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (pending.method === 'DELETE') {
          const path = new URL(pending.url).pathname;
          if (path === '/v1/sessions/current' || path === '/v1/auth/session') forgetSession(pending.url, pending.headers);
        }
        if (MAY_CONTAIN_CREDENTIAL.test(body)) {
          try { rememberCredentials(pending.url, jsonValue(body)); } catch (error) { finish(pending, undefined, undefined, error as Error); return; }
        }
      }
      finish(pending, undefined, {status: xhr.status, headers: parseHeaders(xhr.getAllResponseHeaders()), body});
    };
    xhr.send(pending.body ?? undefined);
  } catch { finish(pending, 'The queue request could not be confirmed.'); }
}

function finish(pending: Pending, problem?: string, response?: WireResponse, error?: Error): void {
  if (pending.done) return;
  pending.done = true;
  clearTimeout(pending.timer);
  pending.timer = undefined;
  const xhr = pending.xhr;
  pending.xhr = undefined;
  pending.body = null;
  detachXhr(xhr);
  if (requests.get(pending.identifier) === pending) requests.delete(pending.identifier);
  if (!pending.started) {
    const at = waiting.indexOf(pending);
    if (at >= 0) waiting.splice(at, 1);
  } else {
    active = Math.max(0, active - 1);
    if (problem || error) { try { xhr?.abort(); } catch { /* already finished */ } }
    while (!retiring && active < MAX_ACTIVE && waiting.length) start(waiting.shift()!);
  }
  if (error) pending.reject(error);
  else if (problem || !response) pending.reject(failure(pending.domain, problem ?? 'Invalid queue response.'));
  else pending.resolve(response);
}

export function parseHeaders(raw: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of (raw ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim(), value = line.slice(at + 1).trim();
    headers[key] = key in headers ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

// Retire queued and in-flight work before another credentialed request can be dispatched.
onCredentialExposure(({origin, origins = [origin]}) => {
  retiring = true;
  for (const pending of [...requests.values()]) if (origins.includes(new URL(pending.url).origin)) finish(pending, undefined, undefined, failure('credential_exposed', 'The connection disclosed a credential.'));
  retiring = false;
  while (active < MAX_ACTIVE && waiting.length) start(waiting.shift()!);
});
