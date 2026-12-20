import type {ShellDestination} from './model';
import type {NativeShellRoute} from './routes';
import {nativeShellRoutes, type NativeRouteFactory, type NativeShellRouteRegistry} from './route-registry';
import {createAccountRoute} from './account-route';
import {createNativeDownloadsModule} from './downloads-route';
import {createNativeCollectionRenderer} from './collections-route';
import {createNativeHandheldLibraryModule} from './library-route';
import {createNativeLibraryOverviewModule} from './library-overview-route';
import {createNativeHandheldPinsModule} from './pins-route';
import {createNativeTVMusicRenderer} from './music-route';
import {createNativeBookRenderer} from './audiobooks-route';
import {createNativeReadModule} from './read-route';
import {createNativeReadBookRenderer, createNativeReadPeriodicalRenderer, createNativeReadSeriesRenderer} from './read-destinations';
import {createNativeReadingSettingsRenderer} from './reading-settings-route';
import {createNativePersonRenderer} from './people-route';
import {createNativeNotificationsRenderer} from './notifications-route';
import {createNativeRecordingsRenderer, createNativeServerFeedbackRenderer} from './notification-destinations';
import {createNativeSearchModule} from './search-route';
import {createNativeEqualizerSettingsRenderer, createNativeServerDashboardRenderer, createNativeSettingsRenderer, createNativeTVServerSettingsRenderer} from './settings-route';
import {createNativeLibrarySettingsRenderer} from './library-settings-route';
import {createNativeLicencesRenderer} from './licences-route';
import {createNativeHomeCustomizeRenderer} from './customize-route';
import {createNativeHomeSeeAllRenderer} from './see-all-route';
import {createNativeLiveRenderer} from './live-route';
import {createNativeTogetherRenderer} from './together-route';
import {createNativeSavedModule} from './saved-route';
import {createNativeTVSavedRenderer} from './saved-destination-route';
import {createNativeWatchBindings, registerNativeWatch} from '../screens/watch';

export type NativeDestinationRegistration = Readonly<{
  kind: ShellDestination['kind'];
  factory: NativeRouteFactory;
}>;

export type NativeRouteRegistration = Readonly<{
  kind: NativeShellRoute['kind'];
  factory: NativeRouteFactory;
}>;

/** Defers route-module evaluation under Metro inlineRequires until the route is first opened,
 * while keeping one stable factory identity per shared module for route-registry deduplication. */
const lazyRoute = (load: () => NativeRouteFactory): NativeRouteFactory => context => load()(context);

const lazyBookRoute = lazyRoute(() => createNativeBookRenderer);
const lazySavedRoute = lazyRoute(() => createNativeSavedModule);
const lazyPinsRoute = lazyRoute(() => createNativeHandheldPinsModule);

/** Shell destinations registered on both Touch and TV. */
export const NATIVE_SHARED_DESTINATIONS: readonly NativeDestinationRegistration[] = [
  {kind: 'library', factory: lazyRoute(() => createNativeHandheldLibraryModule)},
  {kind: 'libraries', factory: lazyRoute(() => createNativeLibraryOverviewModule)},
  {kind: 'search', factory: createNativeSearchModule},
  {kind: 'settings', factory: lazyRoute(() => createNativeSettingsRenderer)},
  {kind: 'live', factory: lazyRoute(() => createNativeLiveRenderer)},
];

/** Shell destinations registered only on Touch (Phone, Tablet, Foldable, Desktop). */
export const NATIVE_TOUCH_DESTINATIONS: readonly NativeDestinationRegistration[] = [
  {kind: 'saved', factory: lazySavedRoute},
];

/** Shell destinations registered only on TV. */
export const NATIVE_TV_DESTINATIONS: readonly NativeDestinationRegistration[] = [
  {kind: 'saved', factory: lazyRoute(() => createNativeTVSavedRenderer)},
];

/** Routes registered on both Touch and TV. */
export const NATIVE_SHARED_ROUTES: readonly NativeRouteRegistration[] = [
  {kind: 'profiles', factory: createAccountRoute},
  {kind: 'servers', factory: createAccountRoute},
  {kind: 'collection', factory: lazyRoute(() => createNativeCollectionRenderer)},
  {kind: 'music', factory: lazyRoute(() => createNativeTVMusicRenderer)},
  {kind: 'book', factory: lazyBookRoute},
  {kind: 'audiobook', factory: lazyBookRoute},
  {kind: 'person', factory: lazyRoute(() => createNativePersonRenderer)},
  {kind: 'search-genre', factory: createNativeSearchModule},
  {kind: 'search-genres', factory: createNativeSearchModule},
  {kind: 'server-dashboard', factory: lazyRoute(() => createNativeServerDashboardRenderer)},
  {kind: 'server-settings', factory: lazyRoute(() => createNativeTVServerSettingsRenderer)},
  {kind: 'settings-equalizer', factory: lazyRoute(() => createNativeEqualizerSettingsRenderer)},
  {kind: 'library-settings', factory: lazyRoute(() => createNativeLibrarySettingsRenderer)},
  {kind: 'licenses', factory: lazyRoute(() => createNativeLicencesRenderer)},
  {kind: 'home-customize', factory: lazyRoute(() => createNativeHomeCustomizeRenderer)},
  {kind: 'home-see-all', factory: lazyRoute(() => createNativeHomeSeeAllRenderer)},
  {kind: 'together', factory: lazyRoute(() => createNativeTogetherRenderer)},
  {kind: 'saved-view', factory: lazySavedRoute},
  {kind: 'saved-destination', factory: lazySavedRoute},
];

/** Routes registered only on Touch (Phone, Tablet, Foldable, Desktop). */
export const NATIVE_TOUCH_ROUTES: readonly NativeRouteRegistration[] = [
  {kind: 'downloads', factory: lazyRoute(() => createNativeDownloadsModule)},
  {kind: 'edit-pins', factory: lazyPinsRoute},
  {kind: 'library-edit-pins', factory: lazyPinsRoute},
  {kind: 'read', factory: lazyRoute(() => createNativeReadModule)},
  {kind: 'read-book', factory: lazyRoute(() => createNativeReadBookRenderer)},
  {kind: 'read-series', factory: lazyRoute(() => createNativeReadSeriesRenderer)},
  {kind: 'read-periodical', factory: lazyRoute(() => createNativeReadPeriodicalRenderer)},
  {kind: 'settings-page', factory: lazyRoute(() => createNativeReadingSettingsRenderer)},
  {kind: 'notifications', factory: lazyRoute(() => createNativeNotificationsRenderer)},
  {kind: 'recordings', factory: lazyRoute(() => createNativeRecordingsRenderer)},
  {kind: 'server-feedback', factory: lazyRoute(() => createNativeServerFeedbackRenderer)},
];

/** Explicitly and idempotently registers all shell destinations, routes, and watch outlets for Touch or TV. */
export function registerNativeRoutes(isTV: boolean, registry: NativeShellRouteRegistry = nativeShellRoutes): void {
  const destinations = [...NATIVE_SHARED_DESTINATIONS, ...(isTV ? NATIVE_TV_DESTINATIONS : NATIVE_TOUCH_DESTINATIONS)];
  for (const entry of destinations) {
    if (!registry.hasDestination(entry.kind)) registry.registerDestination(entry.kind, entry.factory);
  }
  const routes = [...NATIVE_SHARED_ROUTES, ...(isTV ? [] : NATIVE_TOUCH_ROUTES)];
  for (const entry of routes) {
    if (!registry.hasRoute(entry.kind)) registry.registerRoute(entry.kind, entry.factory);
  }
  if (!registry.hasWatch() && !registry.hasRoute('title') && !registry.hasRoute('channel')) {
    registerNativeWatch(createNativeWatchBindings, registry);
  }
}
