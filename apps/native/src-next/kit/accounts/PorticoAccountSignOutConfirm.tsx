import React from 'react';
import {Text} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {deviceNoun} from '../../platform/device-platform';
import {TVAuthLayout} from '../frames/TVAuthLayout';
import {BottomSheet} from '../overlays';
import type {StateAction} from '../states';
import {useTheme} from '../theme';
import {ServerSignOutBody, ServerSignOutFooter, ServerSignOutText} from '../../kit/accounts/ServersRouteParts';

type SignOutAction = Pick<StateAction, 'id' | 'disabled' | 'loading'> & Readonly<{onPress: () => void}>;

/** Sign out of Portico Account, asked the same way everywhere it is offered: whose account it is and what leaves this
 * device, then Sign out and Cancel. A sheet over the page that asked on a phone or tablet; its own screen on a TV. */
export function PorticoAccountSignOutConfirm({open = true, name, error, testID, signOut, cancel}: {
  open?: boolean; name?: string; error?: React.ReactNode; testID: string; signOut: SignOutAction; cancel: SignOutAction;
}) {
  const theme = useTheme(), t = defaultI18n.t;
  const who = name ? t('web.chooser.signedInAs', {name}) : undefined, body = t('accounts.signOut.porticoBody', {device: t(deviceNoun)});
  if (theme.isTV) return open ? <TVAuthLayout testID={testID} title={t('accounts.signOut.porticoTitle')} eyebrow={who} body={body} beforeActions={error}
    primaryAction={{...signOut, label: t('action.signOut')}} secondaryAction={{...cancel, label: t('action.cancel')}}/> : null;
  const busy = !!signOut.disabled || !!signOut.loading;
  return <BottomSheet open={open} onOpenChange={next => {if (!next && !busy) cancel.onPress();}} testID={`${testID}-account-sign-out`} title={t('accounts.signOut.porticoTitle')}
    footer={<ServerSignOutFooter label={t('action.signOut')} busy={busy} onConfirm={signOut.onPress} cancelLabel={t('action.cancel')} onCancel={cancel.onPress}/>}>
    <ServerSignOutBody>
      {who && <Text style={[theme.type.bodyStrong, {color: theme.colors.text, marginBottom: theme.space.xs}]}>{who}</Text>}
      <ServerSignOutText body={body}/>
      {error}
    </ServerSignOutBody>
  </BottomSheet>;
}
