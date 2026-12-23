import type {ContentEntry} from '../../../../packages/client-core/src/library-content';
import type {HomeChannel, HomeCollection} from '../../../../packages/client-core/src/home';
import {TV_MINI_PLAYER_REGION, type FocusStart} from '../kit/focus/registry';
import {authorityKey, type ShellAuthority, type ShellDestination} from './model';

/** Public verification contract. Identity comes from the authority fence and real entities. */
export function tvFocusIds(authority: ShellAuthority) {
  const prefix = `tv.${authorityKey(authority)}`;
  const spotlight = `${prefix}.home.spotlight`, customize = `${prefix}.home.customize`, rail = `${prefix}.rail`;
  return {
    spotlight, customize, rail,
    row: (rowId: string) => `${prefix}.home.row.${JSON.stringify(rowId)}`,
    entry: (entry: Pick<ContentEntry, 'kind' | 'libraryId' | 'id'>) => JSON.stringify([entry.kind, entry.libraryId, entry.id]),
    channel: (channel: HomeChannel) => JSON.stringify(['channel', channel.channel.sourceId, channel.channel.id]),
    collection: (collection: HomeCollection) => JSON.stringify(['collection', collection.collection.libraryId, collection.collection.id]),
    destination: tvRailDestinationId,
    profile: `profile:${authority.profileId}`,
    profileMenu: `${prefix}.rail.profile-menu`,
    menu: (windowId: string, key: string) => `${prefix}.home.menu.${JSON.stringify([windowId, key])}`,
    page: (rowId: string, cursor: string) => JSON.stringify(['page', rowId, cursor]),
    surface: (kind: string) => `${prefix}.home.${kind}`,
    last: {regionId: customize, childId: 'customize'},
  };
}

/** Declarative region boundaries only. Native focus engines choose every move inside. */
/** `spotlightFocusable: false` (a hero with no buttons) makes the first row's top edge a stop: Up reaches the mini player
 * while something plays, and otherwise keeps focus where it is instead of dropping it to the rail.
 * `start`: where Home starts now, asked when a row and both its neighbours have gone. TV Home draws no spotlight button,
 * so there is no fixed control to name. */
export function tvHomeRegionMap(authority: ShellAuthority, rowIds: readonly string[], options: Readonly<{spotlightFocusable?: boolean; start?: FocusStart}> = {}) {
  const ids = tvFocusIds(authority), regions = rowIds.map(ids.row);
  const region = (id: string, previous?: string, next?: string): {id: string; neighbors: {previous?: string; next?: string}; screenStart?: FocusStart;
    edges: {left: string; up?: string; down?: string}; stops?: Readonly<{up?: boolean}>} => ({id, neighbors: {previous, next}, screenStart: options.start,
    edges: {left: ids.rail, up: previous, down: next}});
  return {
    spotlight: {...region(ids.spotlight, undefined, regions[0] ?? ids.customize), entry: 'play'},
    rows: new Map(rowIds.map((id, index) => {
      const row = region(regions[index], regions[index - 1] ?? ids.spotlight, regions[index + 1] ?? ids.customize);
      return [id, index === 0 && options.spotlightFocusable === false ? {...row, edges: {...row.edges, up: TV_MINI_PLAYER_REGION}, stops: {up: true}} : row];
    })),
    customize: {...region(ids.customize, regions.at(-1) ?? ids.spotlight), entry: 'customize', stops: {down: true, right: true}},
  };
}

export function tvRailDestinationId(destination: ShellDestination): string {
  return destination.kind === 'library' ? `library:${destination.libraryId}` : destination.kind;
}

export function sameDestination(a: ShellDestination, b: ShellDestination): boolean {
  return tvRailDestinationId(a) === tvRailDestinationId(b);
}

/** Whether pressing Back from TV Home content opens the left navigation rail before exiting the app.
 * Android TV and Fire TV / Vega OS open the rail first and exit on a second Back from the rail;
 * Apple tvOS keeps Apple's Menu-to-root-then-exit convention so Menu is never trapped at Home start. */
export function tvHomeBackOpensRail(platformOS: string | undefined): boolean {
  return platformOS === 'android' || platformOS === 'kepler';
}

export type TVHomeBackAction = 'open-rail' | 'close-rail' | 'yield';

/** Decide what Back does on the top-level TV Home page when no modal, overlay, or player is open. */
export function resolveTVHomeBackAction(platformOS: string | undefined, inRail: boolean): TVHomeBackAction {
  if (tvHomeBackOpensRail(platformOS)) return inRail ? 'yield' : 'open-rail';
  return inRail ? 'close-rail' : 'yield';
}

/** A page pushed over a rail page keeps the closed rail at its left edge: a title, an audiobook, an album or an artist
 * (`music`), a playlist or a collection. The reading pages name no start focus, so focus would land in the rail, and
 * are not wired to it yet; full-screen pages (the reader, players) and standalone ones keep the whole screen. */
export const tvRouteKeepsRail = (route: Readonly<{kind: string}>): boolean => ['title', 'person', 'collection',
  'home-see-all', 'search-genre', 'search-genres', 'saved-view', 'saved-destination',
  'book', 'audiobook', 'music'].includes(route.kind);
