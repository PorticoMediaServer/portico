import test from 'node:test';
import assert from 'node:assert/strict';
import {entrySubject, itemSubject, queueSeedSubject, refineSubject} from '../src/platform/playback/subject.ts';
import {selectSource} from '../src/platform/playback/runtime-queue.ts';
import {playbackIdentity} from '@core/presentation/kit-model/index.ts';
import {defaultI18n} from '../../packages/i18n/src/index.ts';

const env = {t: defaultI18n.t, locale: 'en-US'};

test('web playback subject builders share canonical numbering modes and refine monotonically', () => {
  const datedEntry = entrySubject({
    id: 'ep_date', kind: 'episode', title: 'November Broadcast',
    show: {id: 'sh_1', name: 'The Daily Hour'}, dateBased: true, airDate: '2026-11-22',
  });
  const datedIdentity = playbackIdentity(datedEntry, 'full', env);
  assert.equal(datedIdentity.title, 'The Daily Hour');
  assert.deepEqual(datedIdentity.subtitle.map(p => p.text), ['Nov 22, 2026', 'November Broadcast']);

  const animeEntry = entrySubject({
    id: 'ep_anime', kind: 'episode', title: 'Gear Five',
    show: {id: 'sh_op', name: 'One Piece'}, seasonNumber: 20, episodeNumber: 180, absoluteNumber: 1071,
  });
  const hydratedItem = itemSubject({
    id: 'ep_anime', kind: 'episode', title: 'Gear Five',
    episode: {showId: 'sh_op', showTitle: 'One Piece', seasonNumber: 20, number: 180, numbering: ''},
  } as never);
  const refined = refineSubject(animeEntry, hydratedItem);
  assert.equal(playbackIdentity(refined, 'full', env).title, 'One Piece');
  assert.deepEqual(playbackIdentity(refined, 'full', env).subtitle.map(p => p.text), ['Episode 1071', 'Gear Five']);

  const queuedEp = queueSeedSubject({
    itemId: 'ep_2', kind: 'episode', title: 'Second Episode',
    showId: 'sh_1', showTitle: 'Severance', episode: {seasonNumber: 1, number: 2},
  });
  assert.ok(queuedEp);
  assert.equal(playbackIdentity(queuedEp, 'full', env).title, 'Severance');
  assert.deepEqual(playbackIdentity(queuedEp, 'full', env).subtitle.map(p => p.text), ['S1 E2', 'Second Episode']);
});

test('selectSource replaces stale previous episode subject immediately on advance so autoplay never flashes old title', async () => {
  const ep1 = entrySubject({
    id: 'ep_1', kind: 'episode', title: 'Pilot',
    show: {id: 'sh_1', name: 'Severance'}, seasonNumber: 1, episodeNumber: 1,
  });
  let resolveItem!: (value: any) => void;
  const itemPromise = new Promise<any>(resolve => {resolveItem = resolve;});

  const stack: any = {
    sessionKey: '1:s1:1',
    itemId: 'ep_1',
    metadataItemId: 'ep_1',
    libraryId: 'lib_tv',
    subject: ep1,
    showId: 'sh_1',
    seasonId: 'se_1',
    life: new AbortController(),
    placed: true,
    expanded: true,
    queue: {
      getSnapshot: () => ({
        view: {
          queue: {currentEntryId: 'qe_2'},
          items: [
            {entryId: 'qe_1', itemId: 'ep_1', kind: 'episode', title: 'Pilot', showId: 'sh_1', showTitle: 'Severance', episode: {seasonNumber: 1, number: 1}},
            {entryId: 'qe_2', itemId: 'ep_2', kind: 'episode', title: 'Half Loop', showId: 'sh_1', showTitle: 'Severance', episode: {seasonNumber: 1, number: 2}, libraryId: 'lib_tv'},
          ],
        },
      }),
    },
    offers: {select: async () => {}, getSnapshot: () => ({data: null})},
    optionsClient: {options: async () => ({itemId: 'ep_2', versions: []})},
    service: {getSnapshot: () => ({})},
  };

  const host: any = {
    current: () => true,
    clearSourceResources: () => {stack.sessionKey = undefined;},
    readItemBounded: () => itemPromise,
    source: () => ({api: {}}),
    authority: () => ({serverId: 'srv_1'}),
    offers: () => null,
    bindSubtitles: () => {},
    sync: () => {},
    recordRuntimeProblem: () => {},
  };

  selectSource(
    host,
    stack,
    {intentId: 2, itemId: 'ep_2', playbackRun: 2, session: {id: 's2', generation: 1}} as any,
    {id: 's2', itemId: 'ep_2', versionId: 'v1', presentation: {generation: 1}} as any,
  );

  // Synchronously, before readItemBounded resolves, stack.subject already reflects ep_2, NEVER ep_1!
  assert.ok(stack.subject);
  assert.equal(stack.subject.item.id, 'ep_2');
  const midAdvance = playbackIdentity(stack.subject, 'full', env);
  assert.equal(midAdvance.title, 'Severance');
  assert.deepEqual(midAdvance.subtitle.map(p => p.text), ['S1 E2', 'Half Loop']);

  // Also test when queue window doesn't have the next entry: stale ep_1 subject is cleared rather than flashed.
  const noQueueStack: any = {
    ...stack,
    sessionKey: '1:s1:1',
    itemId: 'ep_1',
    metadataItemId: 'ep_1',
    subject: ep1,
    queue: {getSnapshot: () => ({view: null})},
  };
  selectSource(
    host,
    noQueueStack,
    {intentId: 3, itemId: 'ep_3', playbackRun: 3, session: {id: 's3', generation: 1}} as any,
    {id: 's3', itemId: 'ep_3', versionId: 'v1', presentation: {generation: 1}} as any,
  );
  assert.equal(noQueueStack.subject, undefined, 'stale previous episode subject must be cleared when queue seed is absent');

  // Clean up pending promise.
  stack.metadataAbort?.abort();
  noQueueStack.metadataAbort?.abort();
  resolveItem(undefined);
});
