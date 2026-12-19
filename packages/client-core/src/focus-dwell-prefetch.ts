import type {QueryKey} from '@tanstack/query-core';
import type {ContentEntryKind} from './library-content.ts';
import {itemDetailQuery} from './detail.ts';
import {showWorkspaceQuery} from './show-workspace.ts';
import type {ViewerQueries} from './query/viewer-queries.ts';

/** Default focus dwell before warming Title Detail into the shared viewer query cache. */
export const DEFAULT_FOCUS_DWELL_PREFETCH_MS = 250;

export type FocusDwellTarget = Readonly<{
  id: string;
  kind: ContentEntryKind | string;
  libraryId?: string;
  showId?: string;
  seasonId?: string;
}>;

export type FocusDwellPrefetchOptions = Readonly<{
  queries: ViewerQueries;
  dwellMs?: number;
  isCurrent?: () => boolean;
}>;

export type FocusDwellPrefetch = Readonly<{
  /** Schedule or cancel prefetch for the currently focused TV card. Rapid D-pad repeats suppress prefetch. */
  schedule(target: FocusDwellTarget | undefined, options?: Readonly<{repeating?: boolean}>): void;
  /** Cancel any pending dwell timer and abort an unobserved in-flight prefetch. */
  cancel(): void;
  /** Permanently stop all timers and unobserved in-flight prefetches. */
  dispose(): void;
}>;

function prefetchPlan(queries: ViewerQueries, target: FocusDwellTarget): Readonly<{
  key: string;
  queryKey: QueryKey;
  run: () => Promise<void>;
}> | undefined {
  if (!target.id || !target.libraryId) return undefined;
  if (target.kind === 'show') {
    const route = {libraryId: target.libraryId, showId: target.id};
    const options = showWorkspaceQuery(queries, route, null, null);
    return {
      key: `show:${target.libraryId}:${target.id}`,
      queryKey: options.queryKey,
      run: () => queries.client.prefetchQuery(options),
    };
  }
  if (target.kind === 'episode') {
    const route = {libraryId: target.libraryId, episodeId: target.id};
    const options = showWorkspaceQuery(queries, route, null, null);
    return {
      key: `episode:${target.libraryId}:${target.id}`,
      queryKey: options.queryKey,
      run: () => queries.client.prefetchQuery(options),
    };
  }
  if (target.kind === 'movie') {
    const options = itemDetailQuery(queries, target.id, 'none');
    return {
      key: `movie:${target.libraryId}:${target.id}`,
      queryKey: options.queryKey,
      run: () => queries.client.prefetchQuery(options),
    };
  }
  return undefined;
}

/**
 * Lightweight cancellable focus-dwell prefetch for TV Home / Library cards.
 * When a card holds focus for >= 250 ms without rapid D-pad repeats, silently warms
 * `GET /v1/items/{id}?include=seasons,episodes` (for shows/episodes) or `GET /v1/items/{id}`
 * (for movies) into `ViewerQueries`. Moving focus, blurring, or unmounting cancels pending
 * timers and aborts unobserved prefetches without ever cancelling an already-opened Detail view.
 */
export function createFocusDwellPrefetch(options: FocusDwellPrefetchOptions): FocusDwellPrefetch {
  const {queries, isCurrent} = options;
  const dwellMs = Number.isFinite(options.dwellMs) && (options.dwellMs ?? 0) >= 0
    ? options.dwellMs!
    : DEFAULT_FOCUS_DWELL_PREFETCH_MS;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeKey = '';
  let inFlightKey: QueryKey | undefined;

  const cancelInFlight = () => {
    const queryKey = inFlightKey;
    inFlightKey = undefined;
    if (!queryKey || queries.isDisposed()) return;
    const query = queries.client.getQueryCache().find({queryKey, exact: true});
    // Never cancel a query that an opened Title Detail screen is actively observing.
    if (query && query.getObserversCount() === 0 && query.state.fetchStatus === 'fetching') {
      void query.cancel({revert: true, silent: true}).catch(() => undefined);
    }
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const cancel = () => {
    clearTimer();
    activeKey = '';
    cancelInFlight();
  };

  const schedule = (target: FocusDwellTarget | undefined, state?: Readonly<{repeating?: boolean}>) => {
    if (disposed || queries.isDisposed()) return;
    if (!target || state?.repeating || (isCurrent && !isCurrent())) {
      cancel();
      return;
    }
    const plan = prefetchPlan(queries, target);
    if (!plan) {
      cancel();
      return;
    }
    if (plan.key === activeKey) return;
    clearTimer();
    cancelInFlight();
    activeKey = plan.key;

    // Skip scheduling if the document is already cached and fresh.
    const existing = queries.client.getQueryData(plan.queryKey);
    if (existing !== undefined && queries.documentFor(plan.queryKey)?.getState().stale !== true) {
      return;
    }

    const scheduledKey = plan.key;
    const handle = setTimeout(() => {
      if (timer === handle) timer = undefined;
      if (disposed || queries.isDisposed() || activeKey !== scheduledKey) return;
      if (isCurrent && !isCurrent()) return;
      const cached = queries.client.getQueryData(plan.queryKey);
      if (cached !== undefined && queries.documentFor(plan.queryKey)?.getState().stale !== true) return;
      inFlightKey = plan.queryKey;
      void plan.run().catch(() => undefined).finally(() => {
        if (inFlightKey === plan.queryKey) inFlightKey = undefined;
      });
    }, dwellMs);
    (handle as {unref?: () => void}).unref?.();
    timer = handle;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancel();
  };

  return Object.freeze({schedule, cancel, dispose});
}
