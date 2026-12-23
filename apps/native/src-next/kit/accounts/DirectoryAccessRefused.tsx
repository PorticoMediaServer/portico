import React from 'react';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {StateLayout} from '../states';

/** The server refused this account: trying the same connection or signing in again would only be refused again. */
export function DirectoryAccessRefused({serverName, avatar, busy, onOther, onRefresh}: Readonly<{
  serverName: string; avatar?: React.ReactNode; busy: boolean; onOther: () => void; onRefresh: () => void;
}>) {
  const t = defaultI18n.t;
  return <StateLayout standalone avatar={avatar} testID="accounts-server-refused" icon="i-userx" tone="error"
    title={t('web.chooser.refusedTitle', {server: serverName})} body={t('web.chooser.refusedBody')}
    // Choose another server goes back to the list and holds the starting focus.
    primaryAction={{id: 'choose-another', label: t('web.chooser.otherServer'), disabled: busy, preferredFocus: true, onPress: onOther}}
    secondaryAction={{id: 'refresh-servers', label: t('accounts.servers.refresh'), loading: busy, disabled: busy, onPress: onRefresh}}/>;
}
