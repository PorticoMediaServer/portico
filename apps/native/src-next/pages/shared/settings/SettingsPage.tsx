import React from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import type {SettingsPage as Setting} from '../../../../../../packages/client-core/src/presentation/settings-structure';
import {FocusRegion} from '../../../kit/focus';
import {SettingsListFrame, SettingsPageFrame} from '../../../kit/frames';
import {SettingsSectionLabel, SettingsRowTargetContext, SettingsSheet, ShortcutTiles} from '../../../kit/shell';
import {SettingsProfileCard} from '../../../kit/shell/SettingsProfileCard';
import {ServerHeader} from '../../../kit/shell/ServerIdentity';
import {StateView} from '../../../kit/states';
import {PhoneDashboardCard, SettingsKeyHints, SettingsNavigationGroup, SettingsNotificationCount, SettingsPageLink} from '../../../kit/settings/SettingsParts';
import {nativeSettingsIcon} from '../../../screens/settings-live/settings-icon';
import {ServerLibrariesPage} from '../../touch/settings/ServerLibrariesPage';
import {LiveOwnerPage} from '../../touch/live/LiveOwnerPage';
import {ServerTroubleshootingPage} from '../../touch/settings/ServerTroubleshootingPage';
import {ServerStoragePage} from '../../touch/settings/ServerStoragePage';
import {ServerIntegrationsPage} from '../../touch/settings/ServerIntegrationsPage';
import {ServerGeneralPage} from './ServerGeneralPage';
import {ServerRemoteAccessPage} from './ServerRemoteAccessPage';
import {ServerStreamingPage} from '../../touch/settings/ServerStreamingPage';
import {ServerSegmentsPage} from '../../touch/settings/ServerSegmentsPage';
import {ServerPeoplePage} from '../../touch/settings/ServerPeoplePage';
import {ServerSignInPage} from '../../touch/settings/ServerSignInPage';
import {ServerMetadataPage} from '../../touch/settings/ServerMetadataPage';
import {ServerHistoryPage} from '../../touch/settings/ServerHistoryPage';
import {NativeRemoteSourcesScreen} from '../../../kit/settings/remote-sources/NativeRemoteSourcesScreen';
import {ServerDashboardPage} from '../../touch/dashboard/ServerDashboardPage';
import {useSettingsPage, type SettingsProps} from './useSettingsPage';
import {SettingsPreferences} from './SettingsPreferences';

export function NativeSettingsPage(props: SettingsProps) {
  const {ports, controller, runtime, devicePreferences, dashboard, initialChannelId} = props;
  const {theme, t, shell, state, ids, page, compact, pushed, rows, column,
    selectPage, choose, enterRows, tvMoreLinks, openTVLink, sheetShortcuts, unreadNotifications, accountGroups, serverGroups,
    orderedPages, enter,
    sheetChanged, closing, closeSettings, finishClose, phoneBack, signedIn,
    serverPage, viewerRole, dashboardCard, dashboardDenied, openDashboard, openServerPage, updatePending, leaveServerPage, setRemoteBack, setSegmentBack,
    librariesPage, livePage, troubleshootingPage, storagePage, integrationsPage, generalPage, streamingPage, segmentsPage, peoplePage,
    signInPage, metadataPage, historyPage, remoteSourcesPage, remoteAccessPage, dashboardPage, customPage, liveControllers,
    pageScroll, pageScrollLayout, rowTargeting, aimed, reportedOutputs, awayLimitLabel} = useSettingsPage(props);
  const tv = theme.isTV;
  const title = t('next.shell.settings');
  const audience = viewerRole === 'administrator' ? 'administrators' : 'owner';
  const serverHeader = <ServerHeader serverName={ports.serverName()} viewerRole={viewerRole} audience={audience}
    variant={compact ? 'phone' : undefined}/>;
  const retry = state.error !== undefined && <StateView {...runtime.error(state.error, () => {void controller.refresh();}, 'settings')}/>;
  const row = (value: Setting, server = false) => <SettingsPageLink key={value.id} id={value.id} title={t(value.title)}
    icon={nativeSettingsIcon(value.icon)} selected={value.id === page.id} server={server}
    onFocus={tv ? () => selectPage(value.id) : undefined} onPress={() => {if (server) openServerPage(value.id); else if (!(tv && value.id === page.id && enterRows())) choose(value.id);}}/>;
  const list = <>
    <FocusRegion id={column} entry={orderedPages[0]?.id} orientation="vertical"
      order={[...orderedPages.map(value => value.id), ...tvMoreLinks.map(link => link.id)]}
      edges={{left: ids.rail, right: rows}} stops={{up: true, down: true}} onLayout={enter}>
      <SettingsSectionLabel label={t('settings.heading.account')} first={!compact}/>
      {accountGroups.map(group => <React.Fragment key={group[0]?.id}>
        {/* On TV, Switch server and the two linked pages sit under their own More heading. */}
        {tv && group[0]?.id === 'servers' && <SettingsSectionLabel label={t('settings.more')}/>}
        <SettingsNavigationGroup>
          {group.map(value => row(value))}
          {tv && group[0]?.id === 'servers' && tvMoreLinks.map(link => <SettingsPageLink key={link.id} id={link.id}
            title={t(link.title)} icon={link.icon} selected={false} onPress={() => openTVLink(link.route)}/>)}
        </SettingsNavigationGroup>
      </React.Fragment>)}
    </FocusRegion>
    {/* The hints follow the last row inside the list's own scroll: pinned under it, they took the room the last rows need on a
        1080-line screen and cut Watch Together in half. */}
    {tv && <SettingsKeyHints t={t}/>}
    {!tv && serverGroups.length > 0 && <SettingsNavigationGroup server>
      {serverHeader}
      {serverGroups.map(group => <SettingsNavigationGroup key={group[0]?.id}>{group.map(value => row(value, true))}</SettingsNavigationGroup>)}
    </SettingsNavigationGroup>}
  </>;
  const profile = compact && <SettingsProfileCard testID="settings-profile-card" profile={shell.profile} locked={shell.profile.pinRequired} description={signedIn} onPress={() => choose('profile')}/>;
  const shortcuts = compact && <>
    {dashboardCard && <PhoneDashboardCard t={t} update={updatePending} onPress={openDashboard}/>}
    {!!sheetShortcuts.length && <ShortcutTiles testID="settings-shortcuts" actions={sheetShortcuts.map(action => action.id === 'notifications' && unreadNotifications > 0
      ? {...action, trailing: <SettingsNotificationCount count={defaultI18n.number(unreadNotifications)}/>} : action)}/>}
  </>;
  const custom = dashboardPage ? <ServerDashboardPage controller={dashboard!} ports={ports} runtime={runtime} inline onDenied={dashboardDenied} deniedFallback={null}/>
    : remoteSourcesPage ? <NativeRemoteSourcesScreen ports={ports} runtime={runtime} onBackHandlerChange={setRemoteBack}/>
    : undefined;
  // On TV, the Switch server page explains itself in one line under its title.
  const switchServerLede = tv && page.id === 'servers' ? t('settings.switchServerLede') : undefined;
  const intro = page.id === 'playback' ? t('settings.playback.deviceIntro') : switchServerLede;
  const preferenceProps = {ports, controller, runtime, devicePreferences, reportedOutputs, awayLimitLabel,
    onStreaming: () => choose('streaming'), onQuality: () => choose('quality')};
  const settingsPage = (!compact || pushed) && (signInPage ? <ServerSignInPage ports={ports} runtime={runtime} server={serverHeader} retry={retry} onOpenPage={choose}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : generalPage ? <ServerGeneralPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : remoteAccessPage ? <ServerRemoteAccessPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : streamingPage ? <ServerStreamingPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : historyPage ? <ServerHistoryPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : integrationsPage ? <ServerIntegrationsPage ports={ports} runtime={runtime} compact={compact} server={serverHeader} retry={retry}
    back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : segmentsPage ? <ServerSegmentsPage lifetime={controller.lifetime} ports={ports} runtime={runtime} server={serverHeader} retry={retry} onBackHandlerChange={setSegmentBack}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : metadataPage ? <ServerMetadataPage ports={ports} runtime={runtime} server={serverHeader} retry={retry} onLibraries={() => choose('libraries')}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : storagePage ? <ServerStoragePage ports={ports} runtime={runtime} server={serverHeader} retry={retry} onOpenPage={choose}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : troubleshootingPage ? <ServerTroubleshootingPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : librariesPage ? <ServerLibrariesPage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/>
    : livePage ? <LiveOwnerPage controller={liveControllers!.owner} recordings={liveControllers!.recordings} ports={ports} runtime={runtime}
      onClose={leaveServerPage} initialChannelId={initialChannelId}/>
    : peoplePage ? <ServerPeoplePage ports={ports} runtime={runtime} server={serverHeader} retry={retry}
      back={compact ? {label: title, onPress: phoneBack} : undefined}/> : <SettingsPageFrame title={t(page.title)}
    back={compact ? {label: title, onPress: phoneBack} : undefined}
    server={compact && serverPage ? serverHeader : undefined} hideHeader={customPage && !compact}
    intro={intro}
    scrollRef={pageScroll} onScrollLayout={pageScrollLayout}
    panel={custom ? <>{retry}{custom}</> : undefined}>
    {!custom && retry}
    {!custom && <SettingsRowTargetContext.Provider value={rowTargeting}>
      <SettingsPreferences key={page.id} {...preferenceProps} page={page} region={rows} column={column} aimedRow={aimed}/>
    </SettingsRowTargetContext.Provider>}
  </SettingsPageFrame>);
  const content = <SettingsListFrame bar={{title, action: {label: t('action.done'), onPress: closeSettings, testID: 'settings-sheet-done'}}}
    profile={profile} shortcuts={shortcuts} list={list} page={settingsPage || undefined} closing={closing}/>;
  return tv ? content : <SettingsSheet open={!closing} onExited={finishClose} host="inline" presentation={compact ? 'sheet' : 'page'}
    profile={null} shortcuts={null} scrollable={false} contentClearsBottom testID="settings-sheet" showGrabber={compact} headerContent={null}
    onOpenChange={sheetChanged}>{content}</SettingsSheet>;
}
