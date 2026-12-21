import {useEffect, useMemo, useRef, useSyncExternalStore} from 'react';
import {DetailService, type DetailApi, type DetailScope, type PersonalIntent} from '../../../../../../packages/client-core/src/detail';
import {realArtworkUrl} from '../../../../../../packages/client-core/src/image-meta';
import type {ContentEntry} from '../../../../../../packages/client-core/src/library-content';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import type {ArtworkSource} from '../../../kit/artwork';
import {viewerQueriesFor} from '../../../shell/freshness';

/** Post-play end card for a finished title with nothing queued after it: reads the title's
 * details, rating, and related rows for `PlayerEndCard`. */
export type NativeWatchPostPlayProps = Readonly<{
  entry: ContentEntry;
  api: DetailApi;
  scope: DetailScope;
  requestId: () => Promise<string>;
  current: () => boolean;
  artwork: (path?: string) => ArtworkSource | undefined;
  onReplay: () => void;
  onClose: () => void;
  onOpen: (entry: ContentEntry) => void;
  reportError: (error: unknown) => void;
  /** Compact phone layout: facts on the left, narrower related cards on the right. */
  compact?: boolean;
  /** Respects Settings -> Appearance -> Show backdrops (defaults true). */
  showBackdrops?: boolean;
}>;

export function usePostPlay({entry, api, scope, requestId, current, artwork, onReplay, onClose, onOpen, reportError, compact = false, showBackdrops = true}: NativeWatchPostPlayProps) {
  const t = defaultI18n.t;
  const service = useMemo(() => new DetailService({queries: viewerQueriesFor(api, scope), api, scope, requestId}), [api, scope, requestId]);
  const snapshot = useSyncExternalStore(service.subscribe, service.getSnapshot);
  const callbacks = useRef({current, reportError});
  callbacks.current = {current, reportError};
  // Dispose DetailService only when the service identity changes or PostPlay unmounts; disposing
  // inside the entry-selection effect leaves the still-memoized service disposed on deep-link swaps.
  useEffect(() => () => service.dispose(), [service]);
  useEffect(() => {
    if (entry.libraryId) {
      void service.select({libraryId: entry.libraryId, itemId: entry.id}).catch(error => {
        if (callbacks.current.current()) callbacks.current.reportError(error);
      });
    } else {
      service.cancel?.();
    }
  }, [service, entry.libraryId, entry.id]);
  const detail = snapshot.data && snapshot.data.item.id === entry.id ? snapshot.data : undefined;
  const rating = detail?.personal.rating ?? null;
  const stars = rating === null ? 0 : Math.round(rating / 2);
  const rate = (value: number | null) => {
    if (!current() || !detail) return;
    const intent: PersonalIntent = {action: 'rating', value};
    void service.mutate(intent).catch(error => {if (current()) reportError(error);});
  };
  const related = detail?.related?.rows.flatMap(row => row.entries).filter((row, index, all) => all.findIndex(other => other.id === row.id) === index).slice(0, 12) ?? [];
  const hours = entry.duration && entry.duration >= 3600 ? Math.floor(entry.duration / 3600) : undefined;
  const minutes = entry.duration ? Math.round(entry.duration % 3600 / 60) : undefined;
  const runtime = entry.duration ? hours ? t('next.kit.duration.hoursMinutes', {hours, minutes}) : t('next.kit.duration.minutes', {minutes: Math.round(entry.duration / 60)}) : undefined;
  return {title: entry.displayTitle ?? entry.title, year: entry.year, runtime, backdrop: showBackdrops ? artwork(realArtworkUrl(entry, 'backdrop')) : undefined, compact, onReplay, onClose,
    rating: detail ? {stars, onRate: (star: number) => rate(star === stars ? null : star * 2)} : undefined,
    related: related.map(row => ({id: row.id, title: row.title, year: row.year, poster: artwork(row.posterUrl), onPress: () => {if (current()) onOpen(row);}}))};
}
