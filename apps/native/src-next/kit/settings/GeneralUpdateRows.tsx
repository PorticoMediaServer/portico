import React from 'react';
import {View} from 'react-native';
import type {defaultI18n} from '../../../../../packages/i18n/src';
import {Button, Select, Switch} from '../controls';
import {SettingsRow} from '../shell';

export type GeneralUpdateRowsProps = Readonly<{
  t: typeof defaultI18n.t;
  first: boolean;
  showChannel: boolean;
  channel: string;
  channelDisabled: boolean;
  onChannelChange: (channel: string) => void;
  showAutoInstall: boolean;
  autoInstall: boolean;
  autoInstallDisabled: boolean;
  autoInstallHint: string;
  onAutoInstallChange: (checked: boolean) => void;
  checkRowLabel: string;
  checkButtonLabel: string;
  statusDescription?: string;
  showInstall: boolean;
  installing: boolean;
  checking: boolean;
  checkDisabled: boolean;
  onInstall: () => void;
  onCheck: () => void;
}>;

/** Kit rows for Server › General › Updates: release channel, automatic idle-gated installs, and check/install actions. */
export function GeneralUpdateRows({
  t,
  first,
  showChannel,
  channel,
  channelDisabled,
  onChannelChange,
  showAutoInstall,
  autoInstall,
  autoInstallDisabled,
  autoInstallHint,
  onAutoInstallChange,
  checkRowLabel,
  checkButtonLabel,
  statusDescription,
  showInstall,
  installing,
  checking,
  checkDisabled,
  onInstall,
  onCheck,
}: GeneralUpdateRowsProps) {
  return <>
    {showChannel && <SettingsRow first={first} label={t('server.updates.channel')} description={t('server.updates.channelHelp')}
      control={<Select testID="general.updateChannel" accessibilityLabel={t('server.updates.channel')}
        value={channel}
        disabled={channelDisabled}
        options={[
          {value: 'stable', label: t('server.updates.channelStable')},
          {value: 'nightly', label: t('server.updates.channelNightly')},
        ]}
        onValueChange={onChannelChange}/>}/>}
    {showAutoInstall && <SettingsRow first={!showChannel && first} label={t('server.updates.autoInstall')} description={autoInstallHint}
      control={<Switch testID="general.autoInstall" focusId="general.autoInstall" accessibilityLabel={t('server.updates.autoInstall')}
        checked={autoInstall}
        disabled={autoInstallDisabled}
        onCheckedChange={onAutoInstallChange}/>}/>}
    <SettingsRow first={!showChannel && !showAutoInstall && first}
      label={checkRowLabel} description={statusDescription}
      control={<View style={{flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8}}>
        {showInstall && <Button testID="server-general-install" focusId="server-general-install" size="small" variant="primary"
          loading={installing} disabled={checkDisabled || installing || checking}
          onPress={onInstall}>{t('server.updates.install')}</Button>}
        <Button testID="server-general-check" focusId="server-general-check" size="small" variant="glass"
          loading={checking} disabled={checkDisabled || installing}
          onPress={onCheck}>{checkButtonLabel}</Button>
      </View>}/>
  </>;
}
