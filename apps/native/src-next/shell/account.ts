import type {NativeShellPlaybackAdapter, NativeShellPlaybackSnapshot} from './playback';
import type {DockTransition} from '../../../../packages/player-core/src';
import {defaultI18n} from '../../../../packages/i18n/src';
import {effectiveServerRole, type DirectSnapshot} from '../../../../packages/client-core/src/profile-management';
import type {ProfileOption} from '../kit/artwork';
import type {IconName} from '../kit/Icon';
import {nativeShellRoutes} from './route-registry';
import type {NativeShellSnapshot} from './runtime';
import type {NativeShellRoute} from './routes';

type MenuEntry = Readonly<{id: string; label: string; icon: IconName; onPress: () => void; route: NativeShellRoute}>;

/** A route this build can render right now. An action that would open a blank
 * page is not offered: it is hidden until its screen registers. */
export function nativeMenuRouteAvailable(route: NativeShellRoute): boolean {
  return route.kind === 'shell' ? nativeShellRoutes.hasDestination(route.destination.kind) : nativeShellRoutes.hasRoute(route.kind);
}

/** All actions address the verified current account. No name, profile or role is fabricated.
 * The projection itself is pure; the shell passes the registered-route check. */
export function nativeAccountMenu(account: DirectSnapshot, open: (route: NativeShellRoute) => void, tv = false,
  available: (route: NativeShellRoute) => boolean = () => true, forgetRemembered?: () => void, currentProfileId?: string): NativeShellSnapshot['account'] {
  const t = defaultI18n.t;
  const effectiveRole = effectiveServerRole(account, currentProfileId !== undefined ? {profileId: currentProfileId} : undefined);
  const viewerRole = effectiveRole === 'admin' ? 'administrator' : effectiveRole;
  const profileList = Array.isArray(account.profiles) ? account.profiles : [];
  const entries: MenuEntry[] = [
    ...(!tv || profileList.length > 1 ? [{id: 'profiles', label: t('settings.switchProfile'), icon: 'i-switch' as const, route: {kind: 'profiles' as const}, onPress: () => open({kind: 'profiles'})}] : []),
    {id: 'servers', label: t('settings.switchServer'), icon: 'i-server' as const, route: {kind: 'servers' as const}, onPress: () => open({kind: 'servers'})},
    {id: 'notifications', label: t('notifications.title'), icon: 'i-bell' as const, route: {kind: 'notifications' as const}, onPress: () => open({kind: 'notifications'})},
    {id: 'together', label: t('entry.group.together'), icon: 'i-people' as const, route: {kind: 'together' as const}, onPress: () => open({kind: 'together'})},
    ...(!tv ? [{id: 'settings', label: t('settings.title'), icon: 'i-settings' as const, route: {kind: 'shell' as const, destination: {kind: 'settings' as const}}, onPress: () => open({kind: 'shell', destination: {kind: 'settings'}})}] : []),
  ];
  const dashboard: NativeShellRoute = tv ? {kind: 'server-settings'} : {kind: 'server-dashboard'};
  const tvProfiles: readonly ProfileOption[] = tv && profileList.length > 0 && available({kind: 'profiles'})
    ? Object.freeze(profileList.map(profile => Object.freeze({
      id: profile.id,
      name: profile.name,
      initial: [...profile.name.trim()][0] ?? '',
      color: profile.art,
      primary: profile.primary,
      pinRequired: profile.pinRequired,
    })))
    : [];
  return Object.freeze({accountLine: account.account.username, viewerRole,
    // Last in the list, where the drawn menu puts it (desktop-search.html, above Sign out): offered only while this device remembers the open profile.
    actions: Object.freeze([...entries.filter(entry => available(entry.route)).map(({route: _route, ...action}) => action),
      ...(forgetRemembered ? [{id: 'forget-remembered', label: t('web.direct.forgetRememberedProfile'), icon: 'i-x' as const, onPress: forgetRemembered}] : [])]),
    ...(tvProfiles.length > 0 ? {profiles: Object.freeze({
      profiles: tvProfiles,
      selectedId: currentProfileId ?? account.account.primaryProfileId ?? tvProfiles[0]!.id,
      onSelect: (profileId: string) => open({kind: 'profiles', profileId}),
      onManage: () => open({kind: 'profiles'}),
    })} : {}),
    ...((viewerRole === 'owner' || viewerRole === 'administrator') && available(dashboard) ? {serverAction: {id: 'server', label: t(tv ? 'next.shell.serverSettings' : 'settings.server.dashboard'), icon: 'i-server' as const, onPress: () => open(dashboard)}} : {}),
  });
}

/** W-9: an account destination (Switch profile, Switch server, notifications…) opened while the TV music or
 * audiobook player is expanded folds it away first, so the page opens on top and holds focus. TV video has no
 * collapsed state (its Back closes it) and phones keep their own dock, so neither is touched. */
export function nativeAccountOpenTransition(dock: NativeShellPlaybackAdapter['dock'], snapshot: Pick<NativeShellPlaybackSnapshot, 'fence' | 'dock'>, isTV: boolean): DockTransition | undefined {
  const local = snapshot.dock.local;
  if (!isTV || !snapshot.fence || !local?.expanded || local.kind === 'video' || local.kind === 'live') return undefined;
  return dock.collapse(snapshot.fence);
}
