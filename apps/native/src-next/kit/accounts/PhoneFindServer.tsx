import React, {useRef, useState} from 'react';
import {Text, View, type TextInput} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {Button, TextField} from '../controls';
import {SettingsGroup, SettingsRow, SettingsSectionLabel} from '../shell';
import {useTheme} from '../theme';
import {AccountEntryPasswordToggle} from './AccountEntryParts';
import {AccountForm} from './AccountForm';
import {AccountFields, AccountLinks} from './AccountParts';

export type FoundServer = Readonly<{origin: string; name: string; host: string; setupRequired: boolean}>;

/** Signing in to a server directly, in one screen: the servers on this network (choosing one fills its address in), then the
 * address, a username and a password, and under them the server's other ways in and the way back to a Portico Account.
 * Rows are the shared settings rows; the form is the shared phone account form. */
export function PhoneFindServer({busy, error, passwordInvalid = false, address, username, password, found, searching, failed, localNetworkNote,
  onAddressChange, onUsernameChange, onPasswordChange, onSignIn, onCode, onForgot, onChoose, onSearchAgain, onPortico, onInvitation, onBack}: {
  busy: boolean; error?: React.ReactNode; /** The server refused these credentials: the password field is drawn in red. */ passwordInvalid?: boolean;
  address: string; username: string; password: string; found: readonly FoundServer[]; searching: boolean; failed: boolean;
  /** iPhone and iPad ask for Local Network access before they can look. */
  localNetworkNote: boolean;
  onAddressChange: (value: string) => void; onUsernameChange: (value: string) => void; onPasswordChange: (value: string) => void;
  onSignIn: () => void; /** Shows a code for another device to approve. */ onCode: () => void; onForgot: () => void;
  onChoose: (origin: string) => void; onSearchAgain: () => void; onPortico: () => void; onInvitation: () => void; onBack: () => void;
}) {
  const theme = useTheme(), t = defaultI18n.t;
  const addressField = useRef<TextInput>(null), usernameField = useRef<TextInput>(null), passwordField = useRef<TextInput>(null);
  const [shown, setShown] = useState(false), [addressNeeded, setAddressNeeded] = useState(false);
  const ready = !busy && !!address.trim() && !!username.trim() && !!password;
  const quiet = [theme.type.accountQuiet, {color: theme.colors.textTertiary}];
  const changeAddress = (value: string) => {setAddressNeeded(false); onAddressChange(value);};
  const choose = (server: FoundServer) => {
    setAddressNeeded(false); onChoose(server.origin);
    if (!server.setupRequired) usernameField.current?.focus();
  };
  // Both links are about one server, so without an address they ask for it.
  const withAddress = (go: () => void) => () => {if (address.trim()) go(); else {setAddressNeeded(true); addressField.current?.focus();}};
  return <AccountForm testID="accounts-find-server" title={t('auth.signInDirectly')}
    detailsAction={{id: 'back', label: t('action.back'), disabled: busy, onPress: onBack}}
    primaryAction={{id: 'local-sign-in', label: t('auth.signIn'), disabled: !ready, loading: busy, onPress: () => {if (ready) onSignIn();}}}
    beforeActions={<>
      {error}
      <View>
        <SettingsSectionLabel label={t('playOn.onThisNetwork')} busy={searching} first inset={2}/>
        {found.length > 0 && <SettingsGroup testID="accounts-find-nearby">{found.map((server, index) => <SettingsRow key={server.origin} first={index === 0}
          testID={`accounts-find-${server.host}`} icon="i-server" label={server.name} description={server.setupRequired ? t('accounts.find.newServer') : server.host}
          onPress={server.setupRequired || busy ? undefined : () => choose(server)}
          control={server.setupRequired ? <Button variant="glass" size="small" disabled={busy} onPress={() => choose(server)}>{t('accounts.find.setUp')}</Button> : undefined}/>)}
        </SettingsGroup>}
        {!searching && found.length === 0 && <>
          <Text style={quiet}>{t(failed ? 'connection.discovery.failed' : 'connection.discovery.empty')}</Text>
          <Button testID="accounts-find-again" variant="link" size="compact" disabled={busy} style={{alignSelf: 'flex-start', marginTop: 4}} onPress={onSearchAgain}>{t('web.chooser.tryAgain')}</Button>
        </>}
      </View>
      <AccountFields>
        <TextField ref={addressField} appearance="auth" testID="accounts-find-address" label={t('accounts.signIn.address')} value={address} onChangeText={changeAddress}
          editable={!busy} error={addressNeeded ? t('accounts.signIn.addressNeeded') : undefined} placeholder="192.168.1.20:32500"
          autoCapitalize="none" autoCorrect={false} keyboardType="url" returnKeyType="next" submitBehavior="submit"
          onSubmitEditing={() => usernameField.current?.focus()}/>
        <TextField ref={usernameField} appearance="auth" testID="accounts-find-username" label={t('auth.username')} value={username} onChangeText={onUsernameChange}
          editable={!busy} textContentType="username" autoComplete="username" autoCapitalize="none" autoCorrect={false} returnKeyType="next" submitBehavior="submit"
          onSubmitEditing={() => passwordField.current?.focus()}/>
        <TextField ref={passwordField} appearance="auth" testID="accounts-find-password" label={t('auth.password')} value={password} onChangeText={onPasswordChange}
          editable={!busy} invalid={passwordInvalid} secureTextEntry={!shown} textContentType="password" autoComplete="current-password" autoCapitalize="none" autoCorrect={false}
          returnKeyType="go" onSubmitEditing={() => {if (ready) onSignIn();}}
          trailing={<AccountEntryPasswordToggle shown={shown} label={t(shown ? 'accounts.signIn.hidePassword' : 'accounts.signIn.showPassword')}
            disabled={busy} onPress={() => setShown(value => !value)}/>}/>
      </AccountFields>
    </>}
    details={<>
      <AccountLinks>
        <Button testID="accounts-find-forgot" variant="link" size="compact" disabled={busy} onPress={withAddress(onForgot)}>{t('auth.forgotPassword')}</Button>
        <Button testID="accounts-find-code" variant="link" size="compact" disabled={busy} onPress={withAddress(onCode)}>{t('auth.useCodeFromAnotherDevice')}</Button>
        <Button testID="accounts-find-invitation" variant="link" size="compact" disabled={busy} onPress={onInvitation}>{t('accounts.signIn.haveInvitation')}</Button>
      </AccountLinks>
      <View>
        <SettingsSectionLabel label={t('accounts.find.withAccount')} inset={2}/>
        <SettingsGroup><SettingsRow first testID="accounts-find-portico" icon="i-user" label={t('accounts.find.everyServer')}
          navigates onPress={busy ? undefined : onPortico}/></SettingsGroup>
        {localNetworkNote && <Text style={[quiet, {marginTop: 14}]}>{t('accounts.find.permission')}</Text>}
      </View>
    </>}/>;
}
