import {randomId} from '../random-id.ts';
import {resendableRefusal, retryWriterCapacity} from '../writer-capacity.ts';
import {serverNow} from '../server-clock.ts';
/**
 * The HTTP seam for playback. Modules speak in `V1Request`/`V1Response` so the same code runs
 * against the real server (an adapter over `HttpLocalApi`/`fetch`) and test fakes. Non-2xx
 * responses become `PlaybackApiError` with the server's error fields: `code`, whether a resend
 * may work (`retry`), and `Retry-After` or `retryAfterMs`.
 */
export type V1Request = Readonly<{method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; headers?: Readonly<Record<string, string>>; body?: unknown; signal?: AbortSignal;
  /** Give up after this long (default: the transport's own deadline). */
  deadlineMs?: number;
  /** Send once: no token renewal and resend on a 401, no other retry. A playback observation
   * is replaced by the next one a second later, so resending an old one only adds load. */
  singleAttempt?: boolean}>;
export type V1Response = Readonly<{status: number; headers: Readonly<Record<string, string>>; body?: unknown}>;
export interface V1Http {
  /** Resolves with any HTTP response; rejects only when there is no response (offline, aborted). */
  send(request: V1Request): Promise<V1Response>;
}

export type RetryClass = 'never' | 'same_request' | 'after_refresh' | 'after_reauth';

export class PlaybackApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retry: RetryClass;
  readonly retryAfterMs?: number;
  /** The resource's current representation, when the server sends it (412, some 409s). */
  readonly current?: unknown;
  /** The server's machine reason, when it gives one: for `connection_too_slow`, the widest fixed
   * quality the connection carries ("720p"). */
  readonly reason?: string;
  get streamLimit(): Readonly<{scope: 'account'; limit: number; playing: number}> | undefined {
   const v=this.current as Record<string,unknown>|undefined;
   return this.code==='stream_limit_reached'&&v?.scope==='account'&&Number.isSafeInteger(v.limit)&&Number(v.limit)>0&&Number.isSafeInteger(v.playing)&&Number(v.playing)>=0?Object.freeze({scope:'account',limit:v.limit as number,playing:v.playing as number}):undefined;
  }
  /** The server's own words for the refusal, when it sends them ("Every tuner is busy: A recording."). */
  readonly serverMessage?: string;
  constructor(status: number, code: string, retry: RetryClass, current?: unknown, retryAfterMs?: number, reason?: string, serverMessage?: string) {
    super(code);
    if (serverMessage) this.serverMessage = serverMessage;
    this.name = 'PlaybackApiError';
    this.status = status;
    this.code = code;
    this.retry = retry;
    this.current = current;
    this.retryAfterMs = retryAfterMs;
    if (reason) this.reason = reason;
  }
}

/** Case-insensitive header read. */
export function header(r: V1Response, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(r.headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

function retryAfter(r: V1Response, body: {retryAfterMs?: unknown} | undefined): number | undefined {
  const h = header(r, 'Retry-After')?.trim();
  if (h && /^\d+$/.test(h)) return Number(h) * 1000;
  // The other legal form (RFC 9110) is an HTTP-date; a proxy in front of the server may answer with one.
  const at = h ? Date.parse(h) : NaN;
  const clock = serverNow();
  if (Number.isFinite(at) && at > clock) return Math.ceil((at - clock) / 1000) * 1000;
  return typeof body?.retryAfterMs === 'number' && Number.isSafeInteger(body.retryAfterMs) && body.retryAfterMs > 0 ? body.retryAfterMs : undefined;
}

const defaultRetry = (status: number): RetryClass => (status === 412 || status === 409 ? 'after_refresh' : status === 401 ? 'after_reauth' : status >= 500 || status === 429 ? 'same_request' : 'never');

/**
 * Send and require one of `ok` statuses (default 2xx); anything else throws `PlaybackApiError`. A
 * change the writer refused before it began (`writer_capacity`) is resent after its Retry-After,
 * with the same Idempotency-Key, rather than dropped (`writer-capacity.ts`).
 */
export function call(http: V1Http, request: V1Request, ok?: readonly number[]): Promise<V1Response> {
  return retryWriterCapacity(
    () => callOnce(http, request, ok),
    error => error instanceof PlaybackApiError && resendableRefusal(error.code) && error.retry === 'same_request' ? {retryAfterMs: error.retryAfterMs} : undefined,
    request.signal,
  );
}

/** `call` without the writer-capacity resend: for requests that must never be sent twice. */
export async function callOnce(http: V1Http, request: V1Request, ok?: readonly number[]): Promise<V1Response> {
  const r = await http.send(request);
  const good = ok ? ok.includes(r.status) : r.status >= 200 && r.status < 300;
  if (good) return r;
  const e = (r.body as {error?: {code?: unknown; message?: unknown; retry?: unknown; current?: unknown; retryAfterMs?: unknown; reason?: unknown}} | undefined)?.error;
  const code = typeof e?.code === 'string' ? e.code : r.status === 404 ? 'not_found' : 'request_failed';
  // The server says only whether sending the same request again may work.
  const retry: RetryClass = e?.retry === true ? 'same_request' : e?.retry === false && r.status !== 401 ? 'never' : defaultRetry(r.status);
  const reason = typeof e?.reason === 'string' && e.reason.length <= 128 ? e.reason : undefined;
  const message = typeof e?.message === 'string' && e.message.length <= 300 ? e.message : undefined;
  throw new PlaybackApiError(r.status, code, retry, e?.current, retryAfter(r, e), reason, message);
}

/** A fresh `Idempotency-Key` (16–128 chars, `[A-Za-z0-9_-]`, style guide §4.7.3). */
export function idempotencyKey(random: () => string = () => randomId()): string {
  return random().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128).padEnd(16, '0');
}

export const enc = encodeURIComponent;

export type MediaProbeInit = Readonly<{
  method: 'GET';
  credentials: 'omit';
  cache: 'no-store';
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}>;
export type MediaProbeResponse = Readonly<{status: number; body?: {cancel?: () => unknown} | null}>;
export type MediaProbeTransport = (url: string, init: MediaProbeInit) => Promise<MediaProbeResponse>;

/** Performs one unauthenticated diagnostic GET against a media/playlist URL to disambiguate
 * HTMLMediaElement MEDIA_ERR_SRC_NOT_SUPPORTED (code 4) from HTTP 401/403/404/410/5xx faults. */
export async function probeMediaStatus(
  url: string,
  options: Readonly<{isPlaylist: boolean; signal?: AbortSignal; transport?: MediaProbeTransport}>,
): Promise<number> {
  const transport = options.transport ?? (typeof fetch === 'function' ? (u, init) => fetch(u, init) : undefined);
  if (!transport) throw new Error('fetch unavailable');
  const init: MediaProbeInit = {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    ...(options.isPlaylist ? {} : {headers: {Range: 'bytes=0-1'}}),
    ...(options.signal ? {signal: options.signal} : {}),
  };
  const response = await transport(url, init);
  try { void response.body?.cancel?.(); } catch { /* ignore body cancel errors */ }
  return response.status;
}
