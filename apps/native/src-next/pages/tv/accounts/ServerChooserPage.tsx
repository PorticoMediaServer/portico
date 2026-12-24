import React from 'react';
import type {View} from 'react-native';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {Button} from '../../../kit/controls';
import {TVAccountRow, TVAccountRowColumn} from '../../../kit/controls/TVAccountRow';
import {FocusProvider, FocusRegion} from '../../../kit/focus';
import {TVAccountActionRow, TVAccountActions, TVAuthLayout} from '../../../kit/frames/TVAuthLayout';
import {AccountFields} from '../../../kit/accounts/AccountParts';
import {ServerGroup, TVSettingsChooserRegion} from '../../../kit/accounts/ServerChooserParts';
import {StateView} from '../../../kit/states';
import {serverRowDetail, type ServerRow, type Snapshot} from '../../shared/accounts/useServerChooser';
import {useTVServerChooser} from '../../shared/accounts/useTVServerChooser';

/** The Switch server Settings page's chooser region: Settings' rows enter through it (SettingsPreferences names it). */
export const TV_SERVER_SETTINGS_REGION = 'accounts.chooser';

/** Switch server, filling the screen. Presence is omitted until a real directory observation exists. */
export function TVServerChooserPage(props: ChooserProps) {
  return <FocusProvider><TVAuthLayout testID="tv-server-chooser" title={defaultI18n.t('web.servers.switchServer')}
    body={defaultI18n.t('web.chooser.lede')} onAccessibilityEscape={props.onBack}>
    <TVAccountRowColumn><Chooser {...props}/></TVAccountRowColumn>
  </TVAuthLayout></FocusProvider>;
}
/** A TV's Switch server Settings page draws the same chooser in Settings' page column, under the page's title
 * and line. Settings' list keeps focus when the page opens; Right enters the servers, Left from them returns to the list. */
export function TVServerSettingsPanel(props: ChooserProps) {
  return <TVAccountRowColumn><Chooser {...props} embedded/></TVAccountRowColumn>;
}
type ChooserProps = {
  snapshot?: Snapshot; busy: boolean; refreshing?: boolean; error?: React.ReactNode; owner: boolean; onBack?: () => void;
  onSelect: (row: ServerRow) => void; onSignOut: (row: ServerRow) => void; onForget: (row: ServerRow) => void;
  onRefresh: () => void; onAdd: () => void;
  /** Trusted certificates; given the chooser's binder and Refresh servers' handle, their links take part in its moves. */
  certificates?: React.ReactNode | ((bind: (id: string) => (view: View | null) => void, refresh?: number) => React.ReactNode);
  /** The foot (Sign out of Portico Account); given a binder, its controls can be named by the chooser's moves. */
  footer?: React.ReactNode | ((bind: (id: string) => (view: View | null) => void) => React.ReactNode);
};
/** Focus starts on the first server row; Down moves server to server, then Refresh
 * servers and Sign in directly to a server, then the footer's Sign out of Portico Account. The two actions sit side by side,
 * so Down from Refresh is pointed at Sign in directly to a server; Up from
 * either returns to the server rows. A server's Sign out (only while its sign-in is live) and Forget sit right
 * of its row (Right reaches them, Left returns) and are not on the vertical path. Back is the remote key. A pending switch,
 * sign-out or refresh detaches every control, so the chooser asks for that start again when the
 * run ends. */
function Chooser(props: ChooserProps & {embedded?: boolean}) {
  const {snapshot, busy, refreshing, error, owner, onSelect, onSignOut, onForget, onRefresh, onAdd, certificates, footer} = props;
  const embedded = props.embedded ?? false;
  const t = defaultI18n.t;
  const chooser = useTVServerChooser(snapshot, busy, embedded);
  const {selected, groups, preferred, serverOrder, addHandle, bindAdd, refreshHandle, bindRefresh, handles, bindHandle} = chooser;
  const connectedSelectable = !embedded && !!selected?.signedIn;
  const offeredOrder = groups.flatMap(group => group.rows).map(value => `server:${value.id}`);
  const firstOffered = offeredOrder[0];
  const lastServer = serverOrder.at(-1);
  const foot = typeof footer === 'function' ? footer(bindHandle) : footer;
  // In Settings every control is in one region whose Left goes to Settings' list, so the buttons beside a row point Left
  // along the row themselves (Forget to Sign out, Sign out to its row; an embedded connected row can't be chosen, so its
  // Sign out keeps the list). Outside Settings the connected signed-in row is selectable to return to Portico, and the same
  // within-row links keep horizontal traversal deterministic across TV platforms.
  const handle = (id: string | undefined) => id ? handles[id] : undefined;
  // TV focus engines move Up and Down by column alignment, and the buttons beside the connected row, the two actions,
  // and the footer links sit outside each other's horizontal span. Wire those vertical and within-row moves in both
  // embedded (Settings) and full-screen (Switch server) modes so focus is never trapped on Refresh servers when only
  // the connected server is present (or when 1+ other servers are listed). Trusted certificates, when present, sit
  // between the servers and the actions: the moves pass through their Refresh.
  const connectedTop = selected
    ? (connectedSelectable ? `server:${selected.id}` : selected.signedIn ? `signout:${selected.id}` : `forget:${selected.id}`)
    : undefined;
  const certificatesLink = handles['certificates-refresh'];
  const belowServers = certificatesLink ?? refreshHandle;
  const actionsUp = certificatesLink ?? handle(lastServer ?? connectedTop);
  const connectedDown = firstOffered ? handles[firstOffered] : belowServers;
  const hasRowTarget = serverOrder.length > 0 || connectedTop !== undefined;
  const certificatesNode = typeof certificates === 'function' ? certificates(bindHandle, refreshHandle) : certificates;
  const row = (value: ServerRow, connected = false) => {
    const serverId = `server:${value.id}`;
    const selectable = !connected || connectedSelectable;
    const orderIndex = serverOrder.indexOf(serverId);
    const prevServerId = orderIndex > 0 ? serverOrder[orderIndex - 1] : undefined;
    const nextServerId = orderIndex >= 0 && orderIndex < serverOrder.length - 1 ? serverOrder[orderIndex + 1] : undefined;
    const isFirstOffered = !connected && serverId === firstOffered;
    const isLast = serverId === lastServer;
    const rowUp = isFirstOffered ? handle(connectedTop) : handle(prevServerId);
    const rowDown = connected ? connectedDown : isLast ? belowServers : handle(nextServerId);
    const hasForget = value.saved !== false;
    const rowRight = value.signedIn ? `signout:${value.id}` : hasForget ? `forget:${value.id}` : undefined;
    return <TVAccountRow key={value.id} title={value.name} detail={serverRowDetail(value)}
      icon="i-server" active={connected} rowRef={selectable ? bindHandle(serverId) : undefined}
      focusId={serverId} disabled={busy || !selectable} preferredFocus={!embedded && selectable && value.id === preferred}
      // Up from the first offered server reaches the connected row (when selectable) or its Sign out / Forget;
      // Down from the connected row reaches the first offered server or Refresh servers;
      // Down from the last server reaches certificates' Refresh, else Refresh servers (by position it could hit Sign in directly to a server).
      nextFocusUp={rowUp}
      nextFocusDown={rowDown}
      nextFocusRight={selectable ? handle(rowRight) : undefined}
      accessibilityLabel={value.name} accessibilityState={{selected: connected}} onPress={() => onSelect(value)}
      badge={connected && owner ? t('accounts.settings.owner') : undefined}>
      {value.signedIn && <Button ref={bindHandle(`signout:${value.id}`)} focusId={`signout:${value.id}`}
        variant="glass" size="small" disabled={busy} nextFocusLeft={handle(selectable ? serverId : undefined)}
        nextFocusRight={hasForget ? handle(`forget:${value.id}`) : undefined} nextFocusDown={rowDown}
        accessibilityLabel={t('accounts.signOut.server', {server: value.name})} onPress={() => onSignOut(value)}>
        {t('action.signOut')}
      </Button>}
      {hasForget && <Button ref={bindHandle(`forget:${value.id}`)} focusId={`forget:${value.id}`} variant="glass"
        size="small" disabled={busy} nextFocusDown={rowDown}
        nextFocusLeft={handle(value.signedIn ? `signout:${value.id}` : selectable ? serverId : undefined)}
        accessibilityLabel={t('connection.identity.forget', {server: value.name})} onPress={() => onForget(value)}>
        {t('connection.identity.forgetAction')}
      </Button>}
    </TVAccountRow>;
  };
  const servers = <AccountFields>
    {selected && <ServerGroup title={t('servers.connectedTo')}>{row(selected, true)}</ServerGroup>}
    {groups.filter(group => group.rows.length).map(group => <ServerGroup key={group.id} title={group.title}>
      {group.rows.map(value => row(value))}
    </ServerGroup>)}
  </AccountFields>;
  const refresh = <Button ref={bindRefresh} focusId="refresh" variant="glass" preferredFocus={!embedded && !preferred}
    icon="i-refresh" disabled={busy} loading={refreshing} nextFocusUp={actionsUp} nextFocusRight={addHandle}
    onPress={onRefresh} nextFocusDown={addHandle}>{t('accounts.servers.refresh')}</Button>;
  // Left from Sign in directly to a server goes to Refresh servers beside it (and never past it to Settings' list);
  // Down reaches Sign out of Portico Account when the footer binds it.
  const add = <Button ref={bindAdd} focusId="add" variant="glass" disabled={busy} nextFocusLeft={refreshHandle}
    nextFocusUp={actionsUp} nextFocusDown={handles['sign-out-portico']} onPress={onAdd}>{t('accounts.signIn.local')}</Button>;
  if (embedded) {
    // In Settings every control is a stop of this one region, as This device's rows are: Right from the list enters the
    // first server (Refresh servers when there is none). Down runs server to server, then Refresh and Sign in directly to a server;
    // Sign out and Forget sit right of their row; the certificates' Refresh and Sign out of Portico Account are named by the moves above.
    return <TVSettingsChooserRegion id={TV_SERVER_SETTINGS_REGION} entry={preferred ? `server:${preferred}` : 'refresh'}
      order={[...serverOrder, 'refresh', 'add']} orientation="vertical" enabled={!busy}>
      <AccountFields>
        {error}
        {!snapshot && <StateView variant="inline" title={t('status.loading')}/>}
        {servers}
        {certificatesNode}
        <TVAccountActionRow>{refresh}{add}</TVAccountActionRow>
        {foot}
      </AccountFields>
    </TVSettingsChooserRegion>;
  }
  return <AccountFields>
    {error}
    {!snapshot && <StateView variant="inline" title={t('status.loading')}/>}
    <FocusRegion id="accounts.chooser.rows" entry={preferred ? `server:${preferred}` : connectedTop} order={serverOrder}
      orientation="vertical" edges={{down: 'accounts.chooser.actions'}} enabled={!busy}>
      {servers}
    </FocusRegion>
    {certificatesNode}
    <TVAccountActions id="accounts.chooser.actions" entry="refresh" order={['refresh', 'add']}
      edges={hasRowTarget ? {up: 'accounts.chooser.rows'} : undefined} enabled={!busy}>
      {refresh}{add}
    </TVAccountActions>
    {foot}
  </AccountFields>;
}
