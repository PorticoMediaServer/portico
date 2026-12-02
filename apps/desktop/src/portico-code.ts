import {porticoAccount, ServicesError, type Device} from '../../../packages/client-core/src/portico-account.ts';
import {heldFor} from '../../../packages/client-core/src/portico-services-native.ts';
import {routeBase64} from '../../../packages/client-core/src/route-identity.ts';
import type {PorticoCodeAccess, PorticoCodeChallenge} from '../../../web/src/platform/portico-code-sign-in.ts';
import type {Invoke} from './mpv-player.ts';

/** Portico Services, as the apps reach it (src-tauri/src/services.rs). */
export const SERVICES = 'https://web.getportico.tv';
type Answer = Readonly<{status: number; headers: [string, string][]; body: string}>;

/** `fetch` for Portico Services, through the app: Services doesn't answer the window's page. */
export function servicesFetch(invoke: Invoke): typeof fetch {
  return async (input, init) => {
    init?.signal?.throwIfAborted();
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== SERVICES) throw new TypeError('Only Portico Services is reached this way.');
    const answer = await invoke<Answer>('services_request', {request: {
      method: init?.method ?? 'GET', path: url.pathname + url.search, headers: [...new Headers(init?.headers).entries()],
      body: typeof init?.body === 'string' ? init.body : null,
    }});
    init?.signal?.throwIfAborted();
    return new Response([101, 204, 205, 304].includes(answer.status) || !answer.body ? null : answer.body, {status: answer.status, headers: answer.headers});
  };
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', stop, {once: true});
});

export type SignInWithCodeOptions = Readonly<{
  onCode?: (challenge: PorticoCodeChallenge) => void;
  random?: (bytes: number) => Uint8Array;
}>;

/**
 * Signs in with a Portico Account the TV apps' way: Services makes a code for this computer,
 * the verification code (`XXXX-XXXX`) is surfaced in the desktop UI while the person's browser
 * opens to approve it, and the app collects the sign-in once approved.
 *
 * The short-lived Services session is ended via `DELETE /v1/sessions/current` once the one-shot
 * server identity note is minted (or on cancellation/error) so 90-day Services sessions are never leaked.
 */
export async function signInWithCode(
  invoke: Invoke,
  openBrowser: (url: string) => unknown,
  device: Device,
  signal: AbortSignal,
  optionsOrRandom?: SignInWithCodeOptions | ((bytes: number) => Uint8Array),
): Promise<PorticoCodeAccess> {
  const options: SignInWithCodeOptions = typeof optionsOrRandom === 'function' ? {random: optionsOrRandom} : (optionsOrRandom ?? {});
  const random = options.random ?? (bytes => crypto.getRandomValues(new Uint8Array(bytes)));
  const fetcher = servicesFetch(invoke), anyone = porticoAccount(heldFor(''), SERVICES, {fetcher});
  const secret = routeBase64(random(32));
  const secretHash = routeBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
  const code = await anyone.createTV(device, secretHash, crypto.randomUUID(), signal);
  options.onCode?.(Object.freeze({
    code: code.code,
    verifyUrl: code.verifyUrl,
    verifyUrlWithCode: code.verifyUrlWithCode,
    expiresAt: code.expiresAt,
  }));
  // Launching the browser must not abort sign-in if the opener fails; the user still sees the code and URL.
  await Promise.resolve(openBrowser(code.verifyUrlWithCode)).catch(() => {});
  let pause = code.pollAfterMs;
  for (;;) {
    await wait(pause, signal);
    let answer: Awaited<ReturnType<typeof anyone.redeemTV>>;
    try {
      answer = await anyone.redeemTV(code.id, secret, signal);
    } catch (error) {
      if (error instanceof ServicesError && (error.status === 429 || error.status === 503) && !signal.aborted) {
        pause = error.retryAfterSeconds !== undefined
          ? Math.max(code.pollAfterMs, Math.ceil(error.retryAfterSeconds * 1000))
          : Math.min(60_000, Math.max(code.pollAfterMs, pause * 2));
        continue;
      }
      throw error;
    }
    if (answer.state === 'approved' && answer.tokens) {
      const held = porticoAccount(heldFor(answer.tokens.accessToken), SERVICES, {fetcher});
      let ended = false;
      const endSession = () => {
        if (ended) return Promise.resolve();
        ended = true;
        return held.signOut().catch(() => {});
      };
      const onAbort = () => { void endSession(); };
      signal.addEventListener('abort', onAbort, {once: true});
      let person: Awaited<ReturnType<typeof held.account>>;
      try {
        person = await held.account(signal);
      } catch (error) {
        signal.removeEventListener('abort', onAbort);
        await endSession();
        throw error;
      }
      const dispose = async () => {
        signal.removeEventListener('abort', onAbort);
        await endSession();
      };
      return Object.freeze({
        origin: SERVICES,
        accountId: person.id,
        isCurrent: () => !signal.aborted,
        observe: () => () => {},
        identity: async (serverId: string, challenge: string, given?: AbortSignal) => {
          try {
            return await held.serverIdentity(serverId, challenge, given);
          } finally {
            await dispose();
          }
        },
        dispose,
      });
    }
    pause = answer.pollAfterMs ?? code.pollAfterMs;
  }
}
