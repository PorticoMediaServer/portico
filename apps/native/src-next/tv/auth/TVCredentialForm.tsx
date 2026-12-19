import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {findNodeHandle, Platform, TVFocusGuideView, View} from 'react-native';
import {tvAccountSpec} from '@portico/design';
import {defaultI18n, type MessageId} from '../../../../../packages/i18n/src';
import {Button, TextField} from '../../kit/controls';
import {FocusProvider, FocusRegion, useFocusRegistry} from '../../kit/focus';
import {useDestinationEntryFocus} from '../../screens/destinations/useEntryFocus';
import {useTVBusyEntryRevision} from './entry-revision';
import {TVAccountFields, TVAuthLayout} from '../../kit/frames/TVAuthLayout';

export type TVCredentialFormProps = Readonly<{
  username: string; password: string;
  onUsernameChange: (value: string) => void; onPasswordChange: (value: string) => void;
  busy: boolean; error?: React.ReactNode; onSubmit: () => void; onBack: () => void;
}> & Readonly<
  {kind: 'portico'; serverName?: string; usernamePlaceholder: MessageId} |
  {kind: 'local'; serverName: string; usernamePlaceholder?: never}
>;

function CredentialField({id, label, value, onChangeText, password, placeholder, busy, onSubmitEditing, focusRef, nextFocusDown, onFocus}: {
  id: string; label: string; value: string; onChangeText: (value: string) => void; password?: boolean;
  placeholder?: string; busy: boolean; onSubmitEditing: () => void;
  focusRef?: React.Ref<View>; nextFocusDown?: number; onFocus?: () => void;
}) {
  return <TextField focusId={id} focusRef={focusRef} nextFocusDown={nextFocusDown} onFocus={onFocus}
    label={label} accessibilityLabel={label} value={value} onChangeText={onChangeText} editable={!busy}
    secureTextEntry={password === true} textContentType={password ? 'password' : 'username'}
    autoComplete={password ? 'current-password' : 'username'} importantForAutofill="yes"
    autoCapitalize="none" autoCorrect={false} placeholder={placeholder} underlineColorAndroid="transparent"
    returnKeyType={password ? 'done' : 'next'} submitBehavior="blurAndSubmit" onSubmitEditing={onSubmitEditing}/>;
}

/** Presentation only. The account owner keeps credentials, transactions, error strings and Back target. */
export function TVCredentialForm(props: TVCredentialFormProps) {
  return <FocusProvider><CredentialForm {...props}/></FocusProvider>;
}
function CredentialForm(props: TVCredentialFormProps) {
  const {kind, username, password, busy} = props, registry = useFocusRegistry(), id = `tv.auth.${kind}.credentials`;
  const initial = useRef(!username ? 'username' : !password ? 'password' : 'submit');
  const entryRevision = useTVBusyEntryRevision(busy);
  useDestinationEntryFocus({visible: !busy, intent: 'enter', revision: entryRevision}, {regionId: id, childId: initial.current});
  const [passwordHost, setPasswordHost] = useState<View | null>(null);
  const [submitHost, setSubmitHost] = useState<View | null>(null);
  const submitReady = !busy && !!username && !!password;
  const handleOf = (host: View | null) => host && typeof findNodeHandle === 'function' ? findNodeHandle(host) ?? undefined : undefined;
  const passwordHandle = useMemo(() => handleOf(passwordHost), [passwordHost]);
  const submitHandle = useMemo(() => submitReady ? handleOf(submitHost) : undefined, [submitHost, submitReady]);
  // BUG-010: the wide fields sit over [Continue, Back] so Down from Password geometrically aligns closer to Back.
  // Aim both nextFocusDown (Android TV / Vega) and an autoFocus TVFocusGuideView (tvOS) at Continue while enabled.
  const actionAim = useMemo(() => submitHost && submitReady ? [submitHost] : [], [submitHost, submitReady]);
  const busyRef = useRef(busy); busyRef.current = busy;
  const focusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearFocusTimer = useCallback(() => {
    if (focusTimer.current !== undefined) {clearTimeout(focusTimer.current); focusTimer.current = undefined;}
  }, []);
  useEffect(() => {if (busy) clearFocusTimer();}, [busy, clearFocusTimer]);
  useEffect(() => clearFocusTimer, [clearFocusTimer]);
  const moveFocus = useCallback((childId: 'password' | 'submit') => {
    clearFocusTimer();
    registry.focus({regionId: id, childId});
    // BUG-010: on tvOS, the modal keyboard finishes dismissing asynchronously after onSubmitEditing, which
    // can overwrite a synchronous focus move back to Username. Re-assert once dismissal settles if needed.
    if (Platform?.OS === 'ios') {
      focusTimer.current = setTimeout(() => {
        focusTimer.current = undefined;
        if (!busyRef.current && registry.capture?.()?.childId !== childId) registry.focus({regionId: id, childId});
      }, 250);
    }
  }, [clearFocusTimer, id, registry]);
  const t = defaultI18n.t, submit = () => {if (!busy && username && password) props.onSubmit();};
  const actionStyle = {flexDirection: 'row', gap: tvAccountSpec.actionGap} as const;
  const actionButtons = <>
    <Button ref={setSubmitHost} focusId="submit" disabled={!submitReady} loading={busy ? true : undefined} onFocus={clearFocusTimer} onPress={submit}>{t(kind === 'portico' ? 'action.continue' : 'auth.signIn')}</Button>
    <Button focusId="back" variant="glass" disabled={busy} onFocus={clearFocusTimer} onPress={props.onBack}>{t('action.back')}</Button>
  </>;
  return <TVAuthLayout testID={`tv-${kind}-credentials`} portico={kind === 'portico'}
    title={props.kind === 'portico' ? t('auth.welcomeHome') : props.serverName}
    eyebrow={kind === 'local' ? t('accounts.signIn.to') : undefined}
    body={t(kind === 'portico' ? 'auth.accountLead' : 'auth.direct.lead')}>
    <FocusRegion id={id} entry={initial.current} order={['username', 'password', 'submit', 'back']} enabled={!busy}>
      {props.error && <View accessibilityRole="alert" style={{marginBottom: 16}}>{props.error}</View>}
      <TVAccountFields>
        <CredentialField id="username" label={t(kind === 'portico' ? 'auth.usernameOrEmail' : 'auth.username')} value={username}
          onChangeText={props.onUsernameChange} placeholder={props.kind === 'portico' ? t(props.usernamePlaceholder) : undefined} busy={busy}
          nextFocusDown={passwordHandle}
          onSubmitEditing={() => {moveFocus('password');}}/>
        <CredentialField id="password" focusRef={setPasswordHost} label={t('auth.password')} value={password} onChangeText={props.onPasswordChange} password busy={busy}
          nextFocusDown={submitHandle} onFocus={clearFocusTimer}
          onSubmitEditing={() => {moveFocus('submit');}}/>
      </TVAccountFields>
      {TVFocusGuideView
        ? <TVFocusGuideView autoFocus destinations={actionAim} style={actionStyle}>{actionButtons}</TVFocusGuideView>
        : <View style={actionStyle}>{actionButtons}</View>}
    </FocusRegion>
  </TVAuthLayout>;
}
