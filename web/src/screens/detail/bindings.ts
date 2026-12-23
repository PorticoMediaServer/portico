import {FileInfoSession} from '@core/file-info-session.ts';
import {DetailService, readCreditPage, type DetailProjection, type DetailTarget, type PersonalIntent} from '@core/detail.ts';
import type {FileInfoFileRow} from '@core/file-info-pages.ts';
import {readListeningSimilar} from '@core/library-content.ts';
import type {ListeningViewerScope} from '@core/listening.ts';
import {PlaybackOptionsClient} from '@core/playback-v1/options.ts';
import {localV1Http} from '@core/playback-v1/local-http.ts';
import {readTitleIdentity} from '../../platform/title-identity';
import {screenLifetime, type ScreenContext} from './context';
import {createRecommendations} from './recommendations';
import {deleteVersionFiles, previewVersionDeletion, type VersionDeletion} from '@core/administration.ts';
import {splitTitleVersion, canMergeTitles, mergeTitles, SPLITTABLE_KINDS} from '@core/title-identity.ts';
import {validateContentEntry, type ContentEntry} from '@core/library-content.ts';
import {editKept, sayEditKept} from './kept-edit';
import {titleView} from './view-state';
import {openGenre} from './genre-binding';
import type {PlaybackOptions} from '@core/playback-v1/types.ts';
import type {RefObject} from 'react';

/** A caller that already knows the real item can suppress movie-only embedded rows. */
export type WebDetailTarget = Readonly<{itemId: string; libraryId?: string; kind?: string}>;

/** Constructor is inert. Only select/openFileInfo/readVersions perform reads. */
export function createDetailBindings(context: ScreenContext) {
  const life = screenLifetime(context);
  const service = new DetailService({queries: context.queries, api: life.api, scope: context.scope, requestId: async () => { life.assert(); return crypto.randomUUID(); }});
  const options = new PlaybackOptionsClient(localV1Http(life.api));
  const versionReads = new WeakMap<PlaybackOptions, DetailProjection>();
  const recommendations = createRecommendations(context);
  const view = titleView('related', ['related', 'details', 'extras'], life.assert);
  let viewIdentity = '';
  let selected: DetailTarget | undefined, intent = 0, disposed = false;
  let related: 'all' | 'none' = 'all', embeddedFallback: DetailProjection | undefined;
  let subject: Readonly<{itemId: string; libraryId: string; title: string}> | undefined;
  const offSubject = service.subscribe(() => { const data = service.getSnapshot().data; if (data && service.getSnapshot().phase === 'ready') subject = {itemId: data.item.id, libraryId: data.scope.libraryId, title: data.item.title}; });
  /** Unmount cleanup may follow the route's dispose; it must never revive a retired read. */
  const cancel = () => { if (!disposed) {intent++; selected = undefined; recommendations.clear(); service.cancel();} };
  const previews = new WeakMap<VersionDeletion, string>();
  /** Deleting a version is the owner's alone (the server's routes are owner-only): an administrator is never asked. */
  const ownerCommand = (data: DetailProjection, signal?: AbortSignal) => {
    fileCommand(data, signal);
    const viewer = context.identity?.viewer;
    if (viewer?.role !== 'owner' || viewer.authority !== 'local') throw new DOMException('Only the owner deletes a version', 'AbortError');
  };
  const current = (data: DetailProjection) => {
    life.assert();
    if (service.getSnapshot().phase !== 'ready' || service.getSnapshot().data !== data) throw new DOMException('Title revision changed', 'AbortError');
  };
  /** The title is still the one open, whatever has been read about it since. A command the server has already answered,
   * or a page of a list, is about the title, not about one reading of it. */
  const open = (data: DetailProjection) => {
    life.assert();
    if (service.getSnapshot().target?.itemId !== data.item.id) throw new DOMException('Title changed', 'AbortError');
  };
  /** `fresh`: read the title from the server even when the viewer's cache holds it, for a check that gates an action (a play permission). */
  const select = async (target: WebDetailTarget, signal?: AbortSignal, options: Readonly<{fresh?: boolean}> = {}) => {
    life.assert(); const generation = ++intent;
    signal?.throwIfAborted();
    // A title already in the viewer's cache is shown at once by `select`; only an in-flight command is retired.
    if (service.getSnapshot().pending.length) service.cancel();
    recommendations.clear(); selected = undefined; embeddedFallback = undefined;
    // The title's own detail route supplies library identity for a bare /item/$itemId route; it
    // serves Reading titles too, which the timed-media item read does not.
    // A screen that has gone says so first, whatever the shared read answered.
    const item = target.libraryId !== undefined ? undefined
      : await readTitleIdentity(context.queries, target.itemId, signal).catch(error => { life.assert(); throw error; });
    if (item && item.id !== target.itemId) throw new Error('Title target changed');
    const libraryId = target.libraryId ?? item!.libraryId, kind = item?.kind ?? target.kind;
    life.assert(); if (generation !== intent) return;
    signal?.throwIfAborted();
    const identity = JSON.stringify([libraryId, target.itemId]);
    if (identity !== viewIdentity) { viewIdentity = identity; view.reset(); }
    selected = {libraryId, itemId: target.itemId};
    related = kind === 'movie' ? 'none' : 'all';
    const cancel = () => { if (generation === intent) service.cancel(); }; signal?.addEventListener('abort', cancel, {once: true});
    try {
      await service.select(selected, {related, fresh: options.fresh === true}); signal?.throwIfAborted();
      const data = service.getSnapshot().data;
      // A hint is an optimization, never permission to drop a nonmovie's rows
      // when the actual detail disagrees with the caller's captured kind.
      if (generation === intent && data && related === 'none' && data.item.kind !== 'movie') {
        related = 'all';await service.select(selected, {related});signal?.throwIfAborted();
      }
    } finally { signal?.removeEventListener('abort', cancel); }
  };
  const readRecommendations = async (data: DetailProjection) => {
    const generation = intent;
    const isCurrent = () => !disposed && generation === intent && life.current() && service.getSnapshot().phase === 'ready' && service.getSnapshot().data === data;
    if (!isCurrent() || data.item.kind !== 'movie' || data === embeddedFallback) return;
    await recommendations.select(data, isCurrent);
    const needsFallback = () => isCurrent() && recommendations.getSnapshot().phase === 'error' && related === 'none';
    if (!needsFallback() || !selected) return;
    // Reselecting retires the service's command queue. Wait for explicit command
    // settlement instead; a replacement projection gets its own recommendation read.
    if (service.getSnapshot().pending.length) await new Promise<void>(resolve => {
      const signal = life.signal();
      let off = () => {};
      const done = () => {off();signal.removeEventListener('abort', done);resolve();};
      const changed = () => {if (!isCurrent() || !service.getSnapshot().pending.length) done();};
      off = service.subscribe(changed);signal.addEventListener('abort', done, {once: true});changed();
    });
    if (!needsFallback() || !selected) return;
    // Only the failed full read pays for the embedded computation. Retain its
    // original target and authority; the fallback projection must not start a loop.
    related = 'all';
    await service.select(selected, {related});
    if (!disposed && generation === intent && life.current()) embeddedFallback = service.getSnapshot().data ?? undefined;
  };
  /** One File info opening, for the title the page shows. A later reading of the same title leaves it open; another
   * title is another opening. Retire it with its panel. */
  const openFileInfo = (data: DetailProjection, signal?: AbortSignal) => {
    current(data);
    return new FileInfoSession({api: life.api, itemId: data.item.id, role: context.identity?.viewer.role ?? 'member',
      isCurrent: () => life.current() && service.getSnapshot().target?.itemId === data.item.id, signal: life.signal(signal)});
  };
  const fileCommand = (data: DetailProjection, signal?: AbortSignal) => {current(data); signal?.throwIfAborted();};
  const commandApi = (signal?: AbortSignal) => ({request: <T,>(path: string, method?: string, body?: unknown) => life.api.request<T>(path, method, body, signal)});
  const resolveEntry = async (itemId: string, signal?: AbortSignal) => {
    const item = await readTitleIdentity(context.queries, itemId, signal); life.assert();
    return validateContentEntry({id: item.id, libraryId: item.libraryId, kind: item.kind, title: item.title, posterUrl: item.posterUrl, backdropUrl: item.backdropUrl, navigation: {view: 'item', entityId: item.id}});
  };
  /** The album's own More like this, ranked by sound when the server has
   * analyzed it and by today's rule otherwise. The same captured page, api and revisions. */
  const similar = async (data: DetailProjection, signal?: AbortSignal) => {
    current(data);
    const viewer = context.identity?.viewer;
    if (!viewer || (viewer.authority !== 'local' && viewer.authority !== 'hosted')) throw new DOMException('Title authority changed', 'AbortError');
    const scope: ListeningViewerScope = {serverId: context.scope.serverId, authority: viewer.authority, accountId: viewer.accountId, profileId: viewer.profileId};
    const value = await readListeningSimilar(life.api, scope, data.item.id, {limit: 12, by: 'sound', signal: life.signal(signal)});
    current(data);
    if (value.itemId !== data.item.id || value.libraryId !== data.item.libraryId) throw new DOMException('Title recommendations changed', 'AbortError');
    // The scope continues the row (SimilarTitleRow).
    return {value, scope};
  };
  const versions = async (data: DetailProjection, signal?: AbortSignal) => {
    current(data); const value = await options.options(data.item.id, {}, life.signal(signal)); current(data);
    if (value.itemId !== data.item.id) throw new Error('Playback options target mismatch');
    versionReads.set(value, data);
    return value;
  };
  const binding = {
    context, service, select, current, recommendations, readRecommendations, view,
    subject() { const target = service.getSnapshot().target; return life.current() && target?.itemId === subject?.itemId && target?.libraryId === subject?.libraryId ? subject?.title : undefined; },
    openFileInfo, readVersions: versions, readSimilar: similar,
    async chooseVersion(data: DetailProjection, captured: PlaybackOptions, signal: AbortSignal, returnFocusRef?: RefObject<HTMLElement | null>): Promise<void> {
      current(data);signal.throwIfAborted();
      const action = data.actions.find(value => value.enabled && value.playback?.itemId === data.item.id && value.id !== 'start_over');
      if (!context.effects.chooseVersion || !action || versionReads.get(captured) !== data || captured.itemId !== data.item.id || captured.versions.length < 2) throw new DOMException('Version choice unavailable', 'AbortError');
      const isCurrent = () => {try {current(data);return !signal.aborted;} catch {return false;}};
      await context.effects.chooseVersion({subject: {libraryId: data.scope.libraryId, itemId: data.item.id, title: data.item.title}, options: captured,
        signal: life.signal(signal), isCurrent, returnFocusRef,
        playVersion: (versionId, active) => binding.play(data, action.id, versionId, active)});
    },
    browseGenre(data: DetailProjection, genre: string) {
      current(data);
      if (!data.metadata.genres.some(value => value.name === genre)) throw new DOMException('Title genre changed', 'AbortError');
      return openGenre(context, life.api, data.scope.libraryId, genre, () => current(data), life.signal());
    },
    /** What deleting this whole version takes. Asked once per press of Delete: the server runs the deletion as a dry run. */
    async previewDelete(data: DetailProjection, file: FileInfoFileRow, signal?: AbortSignal) {
      ownerCommand(data, signal);
      const preview = await previewVersionDeletion(commandApi(signal), file.id, signal);
      open(data); signal?.throwIfAborted();
      previews.set(preview, data.item.id); return preview;
    },
    async deleteVersion(data: DetailProjection, preview: VersionDeletion, signal?: AbortSignal) {
      if (previews.get(preview) !== data.item.id) throw new DOMException('Delete preview changed', 'AbortError');
      ownerCommand(data, signal);
      const result = await deleteVersionFiles(commandApi(signal), preview, signal);
      open(data); signal?.throwIfAborted(); return result;
    },
    /** Split the selected whole version; the server does not accept a file occurrence. */
    async splitVersion(data: DetailProjection, versionId: string, signal?: AbortSignal) {
      fileCommand(data, signal);
      if (!SPLITTABLE_KINDS.includes(data.item.kind)) throw new Error('Title cannot be split');
      const itemId = await splitTitleVersion(commandApi(signal), versionId);
      open(data); signal?.throwIfAborted(); return resolveEntry(itemId, signal);
    },
    /** Keep either title's details while merging all the versions. */
    async mergeTitle(data: DetailProjection, candidate: ContentEntry, keepId: string, signal?: AbortSignal) {
      fileCommand(data, signal);
      if (!canMergeTitles(data.item, candidate) || ![data.item.id, candidate.id].includes(keepId) || candidate.libraryId !== data.scope.libraryId) throw new Error('Merge target changed');
      const fresh = await resolveEntry(candidate.id, signal); open(data);
      if (!canMergeTitles(data.item, fresh) || fresh.libraryId !== data.scope.libraryId) throw new Error('Merge target changed');
      const fromId = keepId === data.item.id ? candidate.id : data.item.id;
      const itemId = await mergeTitles(commandApi(signal), fromId, keepId);
      open(data); signal?.throwIfAborted(); return resolveEntry(itemId, signal);
    },
    async readCredits(data: DetailProjection, group: 'cast' | 'crew', cursor?: string, signal?: AbortSignal) {
      open(data);
      const page = await readCreditPage(life.api, data.item.id, group, {limit: 40, cursor}, signal);
      open(data);
      return page;
    },
    mutate: async (data: DetailProjection, action: PersonalIntent) => {
      current(data); await service.mutate(action);
      // Kept for later is settled, not failed: it is said once, and the page is left with nothing to try again.
      if (!disposed && editKept(service.getSnapshot().mutationError)) { service.dismissMutation(); sayEditKept(context); }
    },
    play: async (data: DetailProjection, actionId: string, versionId?: string, signal?: AbortSignal) => {
      current(data); signal?.throwIfAborted();
      const action = data.actions.find(value => value.id === actionId && value.enabled && value.playback);
      if (!action?.playback || action.playback.itemId !== data.item.id) throw new Error('Title playback action unavailable');
      let startSeconds = action.playback.startSeconds;
      if (versionId) {
        const offered = await versions(data, signal);
        if (!offered.versions.some(value => value.id === versionId)) throw new Error('Version no longer available');
        const positionMs = offered.resume?.positionMs ?? 0;
        if (!Number.isFinite(positionMs) || positionMs < 0) throw new Error('Unreadable title resume position');
        startSeconds = positionMs / 1000;
      }
      current(data);
      await context.effects.play({...action.playback, startSeconds, libraryId: data.scope.libraryId, ...(versionId ? {versionId} : {})}, life.signal(signal),
        () => life.current() && service.getSnapshot().phase === 'ready' && service.getSnapshot().data === data);
    },
    dispose() { if (disposed) return; disposed = true; intent++; selected = undefined; subject = undefined; offSubject(); viewIdentity = ''; life.dispose(); view.dispose(); recommendations.dispose(); service.cancel(); service.dispose(); },
  };
  return {...binding, cancel};
}
export type DetailBindings = ReturnType<typeof createDetailBindings>;
