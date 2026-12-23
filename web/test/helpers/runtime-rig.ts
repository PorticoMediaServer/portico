/** The shell's whole playback runtime over a stand-in server and a stand-in `<video>`: what a tab does between the
 * viewer's buttons and the wire. Every request the tab sends is kept, so a test can say what must not be sent. */
import {noAudioEffects} from '@core/audio-effects.ts';
import {HttpLocalApi, type LocalSession} from '@core/http.ts';
import type {OutboxEntry} from '@core/outbox.ts';
import {EventsClient} from '@core/playback-v1/events.ts';
import {FakePlaybackServer} from '@core/playback-v1/testing/fake-server.ts';
import {WebShellPlaybackRuntime} from '../../src/platform/playback/runtime.ts';
import {pageRig, settle} from './player-ports.ts';

export type Sent = Readonly<{method: string; path: string; body?: Record<string, unknown>}>;
const viewer = {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile'} as const;

export function runtimeRig(options: Readonly<{progressToken?: string; now?: () => number}> = {}) {
  const server = new FakePlaybackServer(options.now ? {now: options.now} : {}), sent: Sent[] = [], kept = new Map<string, OutboxEntry>();
  let page = pageRig(() => 'https://server.test');
  let online = true;
  const api = new HttpLocalApi('https://server.test', 'token', async (input, init) => {
    const url = new URL(String(input), 'https://server.test'), path = url.pathname + url.search, method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    sent.push({method, path, ...(body ? {body} : {})});
    if (!online) throw new TypeError('Failed to fetch');
    const item = /^\/v1\/items\/([^/]+)$/.exec(url.pathname);
    if (item) return Response.json({id: item[1], kind: 'movie', title: 'Film ' + item[1], libraryId: 'library', available: true, images: {}});
    const answer = await server.handle({method, path, headers: Object.fromEntries(new Headers(init?.headers).entries()), body});
    let result = answer.body as {presentation?: object; id?: string} | undefined;
    // Every title is a file the page plays itself, and the session carries the receipt a late stop needs.
    if (result?.presentation) result = {...result, presentation: {...result.presentation, mode: 'direct', url: `/v1/media/${result.id}`},
      ...(options.progressToken ? {progressToken: options.progressToken} : {})} as typeof result;
    if (answer.status === 204) return new Response(null, {status: 204});
    return Response.json(result ?? null, {status: answer.status, headers: answer.headers});
  });
  api.setOutboxSession({accessToken: 'token', expiresAt: '2099-01-01T00:00:00Z', authorizationHorizon: '2099-01-02T00:00:00Z', tokenGeneration: '1',
    sessionFamilyId: 'family', viewer: {...viewer, role: 'member'}} as LocalSession);
  const outbox = api.configureOutbox({list: async () => [...kept.values()], put: async entry => { kept.set(entry.id, structuredClone(entry)); }, delete: async id => { kept.delete(id); }});
  const events = new EventsClient({openStream: server.openStream});
  const runtime = new WebShellPlaybackRuntime({api, authority: {...viewer, epoch: 1}, contentScope: {serverId: 'server', viewerId: 'account:profile'}, events, isCurrent: () => true,
    settings: {videoSpeed: () => 1, audiobookSpeed: () => 1, skipModes: () => ({}), audioEffects: () => noAudioEffects, webVolume: () => true}},
  {createPlayer: () => (page = pageRig(() => 'https://server.test')).player, createRender: null, subtitleSurface: false});
  events.start();
  // The app keeps the watch-together service attached for the whole session, with no room open.
  runtime.bindGroup({getSnapshot: () => ({phase: 'idle'}), subscribe: () => () => {}} as never, () => true, () => {});
  runtime.mount({volume: 1, muted: false, addEventListener() {}, removeEventListener() {}, pause() {}} as never);
  return {
    server, api, runtime, sent, kept, outbox, events,
    /** The player of what plays now: every start has a player of its own. */
    page: () => page,
    snapshot: () => runtime.getSnapshot(),
    fence: () => runtime.getSnapshot().fence!,
    sessionId: () => runtime.getSnapshot().playback.session!.id,
    offline(on: boolean) { online = !on; },
    async play(itemId: string, seconds: number) { await runtime.play(itemId, 0); await settle(); await page.open(); await page.at(seconds * 1000); (page.player as {tick?(): void}).tick?.(); await settle(); },
    since(mark: number) { return sent.slice(mark); },
    dispose() { runtime.dispose(); outbox.dispose(); events.stop(); },
  };
}
export {settle};
