import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement, type ReactElement} from 'react';
import {lazy, PartLoadError, renewFailedParts} from '../src/shell/lazy-part.ts';
import {appWasUpdated} from '../src/shell/app-update.ts';
import {joinPlaybackTurns} from '../src/platform/playback/turns.ts';

type Loaded = Readonly<{_init(payload: unknown): unknown; _payload: unknown}>;
/** What React does with a lazy element: ask for it, wait for the answer, ask again. */
async function open(Part: (props: object) => ReactElement) {
  const type = Part({}).type as unknown as Loaded;
  try { return type._init(type._payload); } catch (waiting) {
    if (waiting instanceof Error) throw waiting;
    await (waiting as Promise<unknown>).catch(() => {});
    return type._init(type._payload);
  }
}

test('a part that did not arrive is asked for again only after its failure was shown', async () => {
  const Page = () => createElement('p'); let asks = 0, online = false;
  const Part = lazy(async () => {asks++; if (!online) throw new TypeError('Failed to fetch'); return {default: Page};});
  await assert.rejects(open(Part), PartLoadError);
  await assert.rejects(open(Part), PartLoadError);
  assert.equal(asks, 1, 'a load that keeps failing never repeats by itself');
  online = true; renewFailedParts();
  assert.equal(await open(Part), Page); assert.equal(asks, 2);
});

test('an upgrade is told from an outage: only a page that names another build counts', async () => {
  const page = (entry: string) => `<script type="module" crossorigin src="${entry}"></script>`;
  const ask = (answer: () => Promise<Response>, entry: string | undefined = '/assets/app-1.js') => appWasUpdated(new AbortController().signal, {fetch: answer as typeof fetch, entry});
  assert.equal(await ask(async () => new Response(page('/assets/app-2.js'))), true);
  assert.equal(await ask(async () => new Response(page('/assets/app-1.js'))), false);
  assert.equal(await ask(async () => new Response(page('/assets/app-2.js'), {status: 503})), false);
  assert.equal(await ask(async () => new Response('Sign in to this network')), false, 'a captive page is not a build');
  assert.equal(await ask(async () => {throw new TypeError('Failed to fetch');}), false);
});

test('one thing plays at a time, whichever player starts', () => {
  const paused: string[] = [];
  const app = joinPlaybackTurns(() => paused.push('app')), local = joinPlaybackTurns(() => {paused.push('local'); throw new Error('already closed');});
  const third = joinPlaybackTurns(() => paused.push('third'));
  app.take(); assert.deepEqual(paused.splice(0), ['local', 'third'], 'a player that is closing does not stop the rest');
  third.leave(); local.take(); assert.deepEqual(paused, ['app']);
  app.leave(); local.leave();
});
