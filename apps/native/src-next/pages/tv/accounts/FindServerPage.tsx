import React, {useRef} from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {TVNearbyServers, TVNearbyServersNote, TVNearbyServerList} from '../../../kit/accounts/TVNearbyServers';
import {Button, TextField} from '../../../kit/controls';
import {TVAccountRow} from '../../../kit/controls/TVAccountRow';
import {FocusProvider, useFocusRegistry, useRefusedMove, FocusRegion} from '../../../kit/focus';
import {useKeyboardMove} from '../../../kit/focus/useKeyboardMove';
import {TVAccountActions, TVAccountFields, TVAuthLayout} from '../../../kit/frames/TVAuthLayout';
import {useDestinationEntryFocus} from '../../../screens/destinations/useEntryFocus';
import {useTVBusyEntryRevision} from '../../../tv/auth/entry-revision';
import {TVCodeCard} from '../../../tv/auth/TVCodePresenter';

const t = defaultI18n.t;
const regions = {fields: 'accounts.address', actions: 'accounts.address.actions', nearby: 'accounts.address.nearby'} as const;
const fieldOrder = ['address', 'username', 'password'] as const;
type Field = typeof fieldOrder[number];

export type TVFindServerProps = Readonly<{
  address: string; username: string; password: string;
  onAddressChange: (value: string) => void; onUsernameChange: (value: string) => void; onPasswordChange: (value: string) => void;
  busy: boolean; error?: React.ReactNode; /** The server refused these credentials: the password field is drawn in red. */ passwordInvalid?: boolean;
  found: readonly Readonly<{origin: string; name: string; host: string; setupRequired: boolean}>[];
  searching: boolean; failed: boolean;
  onSignIn: () => void; /** Shows this server's own code for another device to approve. */ onCode: () => void;
  onChoose: (origin: string) => void; onSearchAgain: () => void; onBack: () => void;
}>;

/** Signing in to a server directly on a TV, in one screen: its address, a username and a password on the left, the servers
 * on this network on the right. Choosing one of those fills its address in. */
export function TVFindServerPage(props: TVFindServerProps) {
  return <FocusProvider><FindServer {...props}/></FocusProvider>;
}

/** Fire TV drops a move aimed at a control that only just became able to take focus, so a press it refused asks again. */
function useMoveRight(field: Field, enabled: boolean, enter: () => boolean) {
  useRefusedMove('right', enabled ? {regionId: regions.fields, childId: field} : undefined, enter);
}

function FindServer(props: TVFindServerProps) {
  const {address, username, password, busy, error, passwordInvalid = false, found, searching, failed, onSignIn, onCode, onChoose, onSearchAgain, onBack} = props;
  const registry = useFocusRegistry(), revision = useTVBusyEntryRevision(busy), keyboard = useKeyboardMove(registry, busy);
  const addressed = !!address.trim(), ready = !busy && addressed && !!username.trim() && !!password;
  const missing: Field | undefined = !addressed ? 'address' : !username.trim() ? 'username' : !password ? 'password' : undefined;
  // The page starts on the first field still to be filled in. After a server answered, it returns to what has to change: the
  // password it refused, otherwise the address. Read once per visit, so typing never moves focus.
  const start = useRef<{revision: number; child: Field} | undefined>(undefined);
  if (!busy && start.current?.revision !== revision) start.current = {revision, child: passwordInvalid ? 'password' : error ? 'address' : missing ?? 'address'};
  useDestinationEntryFocus({visible: !busy, intent: 'enter', revision}, {regionId: regions.fields, childId: start.current?.child ?? 'address'});

  const go = (childId: Field) => {registry.focus({regionId: regions.fields, childId});};
  // Down from the password reaches Sign in as soon as it can be pressed, and the next thing that can be pressed until then.
  const action = ready ? 'sign-in' : addressed ? 'code' : 'back';
  const firstNearby = found.length ? `server:${found[0].origin}` : 'search-again';
  const enterNearby = () => registry.focus({regionId: regions.nearby, childId: firstNearby});
  useRefusedMove('down', busy ? undefined : {regionId: regions.fields, childId: 'password'}, () => registry.focus({regionId: regions.actions, childId: action}));
  useMoveRight('address', !busy, enterNearby); useMoveRight('username', !busy, enterNearby); useMoveRight('password', !busy, enterNearby);

  const field = (id: Field, value: string, onChangeText: (value: string) => void, next: () => void) => <TextField key={id} focusId={id}
    testID={`accounts-entry-${id}`} label={t(id === 'address' ? 'accounts.signIn.address' : id === 'username' ? 'auth.username' : 'auth.password')}
    value={value} onChangeText={onChangeText} editable={!busy} onFocus={() => keyboard.arrived(id)}
    invalid={id === 'password' && passwordInvalid} secureTextEntry={id === 'password'}
    keyboardType={id === 'address' ? 'url' : undefined} placeholder={id === 'address' ? '192.168.1.20:32500' : undefined}
    textContentType={id === 'address' ? 'URL' : id} autoComplete={id === 'address' ? 'off' : id === 'username' ? 'username' : 'current-password'}
    autoCapitalize="none" autoCorrect={false} returnKeyType={id === 'password' ? 'done' : 'next'} submitBehavior="blurAndSubmit" onSubmitEditing={next}/>;
  const on = (childId: Field, from: Field) => () => keyboard.move({regionId: regions.fields, childId}, from);

  return <TVAuthLayout testID="accounts-entry" title={t('auth.signInDirectly')} aside={<TVCodeCard>
    <TVNearbyServers title={t('playOn.onThisNetwork')} searching={searching} id={regions.nearby} entry={firstNearby} entryPolicy="entry" order={[...found.map(value => `server:${value.origin}`), 'search-again']} enabled={!busy}
      orientation="vertical" edges={{left: regions.fields}} stops={{up: true, down: true, right: true}}>
      {found.length > 0 && <TVNearbyServerList>{found.map(value => <TVAccountRow key={value.origin} focusId={`server:${value.origin}`}
        icon="i-server" title={value.name} detail={value.setupRequired ? t('accounts.find.newServer') : value.host}
        badge={value.setupRequired ? t('accounts.find.setUp') : undefined} disabled={busy}
        accessibilityLabel={`${value.name}, ${value.setupRequired ? t('accounts.find.newServer') : value.host}`}
        onPress={() => {onChoose(value.origin); if (!value.setupRequired) go('username');}}/>)}</TVNearbyServerList>}
      {!found.length && <TVNearbyServersNote alert={failed}>{t(searching ? 'connection.discovery.searching' : failed ? 'connection.discovery.failed' : 'connection.discovery.empty')}</TVNearbyServersNote>}
      <Button focusId="search-again" testID="accounts-entry-search-again" variant="glass" icon="i-refresh" align="stretch"
        disabled={busy || searching} focusableWhenDisabled={searching} onPress={onSearchAgain}>{t('connection.discovery.searchAgain')}</Button>
    </TVNearbyServers>
  </TVCodeCard>}>
    {error}
    <FocusRegion id={regions.fields} entry={start.current?.child ?? 'address'} order={fieldOrder} enabled={!busy} orientation="vertical"
      edges={{down: regions.actions, right: regions.nearby}} stops={{up: true, left: true}}>
      <TVAccountFields>
        {field('address', address, props.onAddressChange, on('username', 'address'))}
        {field('username', username, props.onUsernameChange, on('password', 'username'))}
        {field('password', password, props.onPasswordChange, () => {
          if (ready) keyboard.move({regionId: regions.actions, childId: 'sign-in'}, 'password'); else keyboard.move({regionId: regions.fields, childId: missing ?? 'password'}, 'password');
        })}
      </TVAccountFields>
    </FocusRegion>
    <TVAccountActions id={regions.actions} entry={action} entryPolicy="entry" order={['sign-in', 'code', 'back']} enabled={!busy} orientation="horizontal"
      edges={{up: regions.fields, right: regions.nearby}} stops={{down: true, left: true}}>
      <Button focusId="sign-in" testID="accounts-entry-sign-in" disabled={!ready} loading={busy ? true : undefined} onFocus={keyboard.cancel} onPress={() => {if (ready) onSignIn();}}>{t('auth.signIn')}</Button>
      <Button focusId="code" testID="accounts-entry-code" variant="glass" disabled={busy || !addressed} onPress={onCode}>{t('auth.useCodeFromAnotherDevice')}</Button>
      <Button focusId="back" testID="accounts-entry-back" variant="glass" disabled={busy} onPress={onBack}>{t('action.back')}</Button>
    </TVAccountActions>
  </TVAuthLayout>;
}
