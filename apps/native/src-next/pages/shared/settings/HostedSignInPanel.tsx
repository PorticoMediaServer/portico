import React, {useLayoutEffect, useState} from 'react';
import {Button} from '../../../kit/controls';
import {SettingsRow} from '../../../kit/shell';
import {HostedMoreSignIn, HostedSignInFailure} from '../../../kit/settings/HostedSignInParts';
import type {NativeAccountSecurityKind} from '../../../platform/account-security';
import type {NativeShellRuntime} from '../../../shell/runtime';
import {AccountSecuritySheet, PasswordResetSheet} from '../../touch/accounts/AccountSecurityPage';
import type {NativeSettingsPanelDeps} from '../../../screens/settings-live/settings-panel-deps';
// Named through pages/shared so the screen harness loads the hook for real when a test loads this panel.
import {useHostedSignIn} from '../../../pages/shared/settings/useHostedSignIn';

/** The failure of a Portico Account row, always with a way to try again. */
function RowFailure({view, id, t}: {view: ReturnType<typeof useHostedSignIn>; id: string; t: NativeSettingsPanelDeps['t']}) {
  return view.failure ? <HostedSignInFailure message={view.failure}
    retry={<Button testID={`account-security-retry-${id}`} variant="glass" size="compact" onPress={view.retry}>{t('action.tryAgain')}</Button>}/> : null;
}

/** Settings › Password or Two-step for a Portico Account. The whole row is the control: it opens the change once the account
 * has been read, says Loading until then, and otherwise reads again; it is never a row that ignores a press. A Google- or
 * Apple-only account finds Add a password behind More sign-in options. Every action is the hook's. */
export function NativeHostedSignInPanel({kind, context, lifetime, t, runtime}: NativeSettingsPanelDeps & {kind: 'password' | 'twoStep'; runtime: NativeShellRuntime}) {
  const view = useHostedSignIn({kind, context, lifetime, runtime}), {ready, security} = view;
  if (!view.shown) return null;
  if (view.elsewhere) return kind !== 'password' ? null : <>
    <SettingsRow first testID="settings-panel-portico-account" label={t('settings.row.porticoAccount')} description={view.username}
      control={<Button testID="settings-manage-portico-account" variant="glass" size="compact" onPress={view.manage}>{t('web.signIn.manage')}</Button>}/>
    {view.failure && <HostedSignInFailure message={view.failure}/>}
  </>;
  const failure = <RowFailure view={view} id={kind} t={t}/>;
  const resetSheet = <PasswordResetSheet source={ready} open={view.resetAsk} onClose={view.closeReset} onFinished={view.refreshNow}/>;
  const securitySheet = security && <AccountSecuritySheet security={security} source={ready} onFinished={view.refreshNow}/>;
  if (view.providerOnly && !view.moreSignIn) return <>
    <HostedMoreSignIn label={t('web.hostedSecurity.moreSignInOptions')} onPress={view.showMoreSignIn}/>
    {failure}{securitySheet}{resetSheet}
  </>;
  // Without a password both rows lead to Add a password, the hosted reset page: Two-step needs one first.
  const press = (task: NativeAccountSecurityKind) => security?.hasPassword ? () => view.open(task) : view.askReset;
  const row = !security ? {value: view.loading ? t('status.loading') : t('action.tryAgain'), onPress: view.loading ? undefined : view.retry}
    : kind === 'password' ? {navigates: true, onPress: press('password'),
      value: t(view.providerOnly ? 'web.hostedSecurity.notSet' : security.hasPassword ? 'web.hostedSecurity.change' : 'account.setPassword')}
    : {navigates: true, onPress: press(security.mfaEnabled ? 'mfa-off' : 'mfa-on'), value: t(security.mfaEnabled ? 'web.hostedSecurity.on' : 'web.hostedSecurity.off'),
      description: security.hasPassword ? undefined : t('account.security.passwordNeeded')};
  return <>
    <SettingsRow first testID={`settings-panel-${kind}`} label={t(kind === 'password' ? 'settings.row.password' : 'settings.row.twoStep')} {...row}/>
    {kind === 'twoStep' && security?.mfaEnabled && security.hasPassword && <SettingsRow navigates testID="settings-panel-recovery-codes"
      label={t('web.hostedSecurity.recoveryCodes')} value={t('web.hostedSecurity.makeCodes')} onPress={press('codes')}/>}
    {failure}{securitySheet}{resetSheet}
  </>;
}

/** Settings › Delete account for a Portico Account on a phone or tablet: the app's own deletion steps, over Settings. The account is
 * read only once the row is pressed. When this app isn't signed in to that account, the row opens its Security page in the browser. */
export function NativeHostedAccountDeletion({context, lifetime, t, runtime}: NativeSettingsPanelDeps & {runtime: NativeShellRuntime}) {
  const [asked, setAsked] = useState(false), [wanted, setWanted] = useState(false);
  const view = useHostedSignIn({kind: 'deletion', context, lifetime, runtime, wanted}), {ready, security} = view;
  useLayoutEffect(() => {if (asked && ready?.current()) {setAsked(false); ready.open('delete');}}, [asked, ready]);
  if (!view.shown) return null;
  const loading = asked && view.loading;
  const press = () => {
    if (view.elsewhere) {view.manage(); return;}
    setAsked(true); setWanted(true);
    // A read that failed or was retired starts again; the first press starts it through `wanted`.
    if (wanted && !ready) view.retry();
  };
  return <>
    <SettingsRow destructive navigates={!loading} testID="settings-panel-delete-account" label={t('web.deleteAccount.row')}
      description={t('next.account.delete.rowHelp')} value={loading ? t('status.loading') : undefined} onPress={loading ? undefined : press}/>
    <RowFailure view={view.elsewhere ? {...view, retry: view.manage} : view} id="deletion" t={t}/>
    {security && <AccountSecuritySheet security={security} source={ready} onFinished={view.refreshNow}/>}
  </>;
}
