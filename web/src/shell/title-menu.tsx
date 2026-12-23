import {Suspense, useEffect, useMemo, useSyncExternalStore, type ReactNode} from 'react';
import {lazy} from './lazy-part';
import {titleMenuGroups} from '@core/presentation/title-menu.ts';
import {Menu} from '../kit/overlays';
import type {ScreenContext} from '../screens/detail/context';
import {titleMenuEntries} from './title-menu-entries';
import {TitleMenuHost} from './title-menu-host';

export {menuIcons, titleMenuEntries, type TitleMenuEntryOptions} from './title-menu-entries';
export {RatingDialog, type RatingDialogProps} from './RatingDialog';
export type {TitleMenuSubject} from './title-menu-host';

const LazyRatingDialog = lazy(() => import('./RatingDialog').then(module => ({default: module.RatingDialog})));

/**
 * The one title action menu for every screen that is not Home: `open` at a card's ⋯ or hold, `menu`
 * wherever the screen draws overlays, `play` for a card with no play of its own. The fencing and the actions live in
 * `TitleMenuHost`; this draws what it says is live.
 */
export function useTitleMenu(context: ScreenContext) {
  const host = useMemo(() => new TitleMenuHost(context), [context]);
  useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot);
  // The screen's context, or this host leaving, retires everything it holds.
  useEffect(() => () => host.dispose(), [host]);
  // A screen that moves on while the menu is open takes the menu with it.
  useEffect(() => { host.sweep(); });
  const {menu, rating} = host.live();
  const entries = menu ? titleMenuEntries(titleMenuGroups(menu.caps), {
    rating: menu.caps.rating, loading: menu.phase === 'loading', onSelect: id => { void host.choose(menu, id); },
    ...(menu.subject.select ? {select: () => host.select(menu)} : {}),
  }) : [];
  const element: ReactNode = <>
    <Menu open={!!menu} onOpenChange={value => { if (!value && menu) host.close(menu); }} title={menu?.subject.title ?? ''} anchorRef={host.anchor} width={300} items={entries} />
    {rating && <Suspense fallback={null}><LazyRatingDialog title={rating.subject.title} phase={rating.phase} value={rating.value} error={rating.error} returnFocusRef={host.anchor}
      onClose={() => host.closeRating()} onValue={value => host.setRatingValue(rating, value)}
      onSave={() => { void host.saveRating(rating); }} onRetry={() => { void host.retryRating(rating); }} /></Suspense>}
  </>;
  return {open: host.show, menu: element, play: host.play};
}
