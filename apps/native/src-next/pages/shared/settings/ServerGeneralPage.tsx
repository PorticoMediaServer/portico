import React from 'react';
import type {SettingsRow as SpecRow} from '../../../../../../packages/client-core/src/presentation/settings-spec';
import {Button, FormError} from '../../../kit/controls';
import {PanelBlock, SectionCard, SettingsPageFrame, StateRow} from '../../../kit/frames';
import {BottomSheet} from '../../../kit/overlays/BottomSheet';
import {OverlayFootRow} from '../../../kit/overlays/surface';
import {SettingsRow} from '../../../kit/shell';
import {DetailsPanel, StateView} from '../../../kit/states';
import {NativeAdvancedSection} from '../../../kit/settings/AdvancedSection';
import {GeneralUpdateRows} from '../../../kit/settings/GeneralUpdateRows';
import {ServerBroadcastSheet} from './ServerBroadcastSheet';
import {NativeSettingControl} from '../../../kit/settings/SettingControl';
import type {NativeSettingsLivePorts} from '../../../screens/settings-live/ports';
import type {NativeShellRuntime} from '../../../shell/runtime';
import {useServerGeneral} from './useServerGeneral';

type Frame = Pick<React.ComponentProps<typeof SettingsPageFrame>, 'back' | 'server'>;
type Group = ReturnType<typeof useServerGeneral>['main'][number];

export function ServerGeneralPage({ports, runtime, retry, ...frame}: Frame & {
  ports: NativeSettingsLivePorts; runtime: NativeShellRuntime; retry?: React.ReactNode;
}) {
  const general = useServerGeneral({ports, runtime}), {t} = general;

  const renderRow = (row: SpecRow, first: boolean): React.ReactNode => {
    switch (row.id) {
      case 'general.version': return general.updates || general.updateError !== undefined ? <React.Fragment key={row.id}>
        {general.updates && <SettingsRow first={first} label={t(row.label)} value={general.updates.version} description={general.versionFacts}/>}
        {general.updateError !== undefined && <StateView variant="inline" {...runtime.error(general.updateError.cause, () => general.loadUpdates(general.updateError?.check), 'server-console')}/>}
      </React.Fragment> : null;
      // Actions are rows: the spec's label (and help) with its controls at the end, preceded by
      // Release channel and Install updates automatically when the general document is loaded.
      case 'general.checkNow': {
        const updateChecks = general.value('general.updateChecks');
        const selfUpdateBlocked = general.updates?.canSelfUpdate === false;
        const showInstall = general.installing || (general.updates?.newer === true && general.updates.canSelfUpdate === true);
        const statusDescription = general.installing && general.applyStatus
          ? general.applyStatus
          : general.installFailed
            ? (general.updates?.apply?.phase === 'failed' && general.updates.apply.error
              ? general.updates.apply.error
              : t('server.updates.failed'))
            : undefined;
        return <GeneralUpdateRows
          key={row.id}
          t={t}
          first={first}
          showChannel={general.hasSetting('general.updateChannel')}
          channel={String(general.value('general.updateChannel') ?? 'stable')}
          channelDisabled={general.saving || general.installing || updateChecks !== 'auto'}
          onChannelChange={next => general.changeId('general.updateChannel', next)}
          showAutoInstall={general.hasSetting('general.autoInstall')}
          autoInstall={selfUpdateBlocked ? false : general.value('general.autoInstall') === true}
          autoInstallDisabled={general.saving || general.installing || updateChecks === 'never' || selfUpdateBlocked}
          autoInstallHint={general.autoInstallHint}
          onAutoInstallChange={checked => general.changeId('general.autoInstall', checked)}
          checkRowLabel={t(row.label)}
          checkButtonLabel={row.control.label ? t(row.control.label) : t('server.updates.check')}
          statusDescription={statusDescription}
          showInstall={showInstall}
          installing={general.installing}
          checking={general.checking}
          checkDisabled={!general.enabled(row)}
          onInstall={general.installUpdate}
          onCheck={() => general.loadUpdates(true)}
        />;
      }
      case 'general.pauseBackground': return <SettingsRow key={row.id} first={first} label={t(row.label)} description={row.help ? t(row.help) : undefined}
        control={<Button testID="server-general-pause" size="small" variant="glass" loading={general.busy} onPress={general.pause}>
          {t(general.paused ? 'server.background.resume' : row.control.label ?? 'settings.server.pauseBackground')}</Button>}/>;
      case 'general.message': return <SettingsRow key={row.id} first={first} testID="server-general-message" label={t('server.messageEveryone')}
        icon="i-mail" navigates onPress={() => general.setMessageOpen(true)}/>;
      case 'general.restart': return <SettingsRow key={row.id} first={first} label={t(row.label)} description={t('server.restart.body')}
        control={<Button testID="server-general-restart-open" size="small" variant="danger" disabled={general.busy}
          onPress={general.openRestart}>{row.control.label ? t(row.control.label) : t('web.maintenance.serverRestart')}</Button>}/>;
      case 'general.configFile': return general.configuration?.path
        ? <DetailsPanel key={row.id} compact audience="owner" facts={[{id: row.id, label: t(row.label), value: general.configuration.path}]}/> : null;
      case 'general.serverId': return <DetailsPanel key={row.id} compact audience="owner" facts={[{id: row.id, label: t(row.label), value: general.serverId}]}/>;
    }
    if (!general.hasSetting(row.id) || row.enableWhen?.hide && !general.enabled(row)) return null;
    return <NativeSettingControl key={row.id} row={row} value={general.value(row.id)} t={t} first={first} insetField
      disabled={general.saving || !general.enabled(row)} onChange={next => general.change(row, next)}
      onCustom={row.control.options?.some(option => option.value === 'custom') ? () => general.openCustom(row) : undefined}/>;
  };

  const renderGroup = (group: Group, index: number) => {
    const rows: React.ReactNode[] = [];
    for (const row of group.rows) {
      const node = renderRow(row, rows.length === 0);
      if (node) rows.push(node);
    }
    return rows.length ? <SectionCard key={index} label={group.title ? t(group.title) : undefined}>{rows}</SectionCard> : null;
  };
  const failure = !general.configuration && general.loadError !== undefined
    ? runtime.error(general.loadError, general.load, 'server-console') : undefined;
  const state = failure && {icon: failure.icon ?? 'i-alert' as const, tone: failure.tone,
    title: typeof failure.title === 'string' ? failure.title : t('action.tryAgain'),
    body: typeof failure.body === 'string' ? failure.body : undefined, primaryAction: failure.primaryAction,
    secondaryAction: failure.secondaryAction, help: failure.help, testID: failure.testID};

  return <>
    <SettingsPageFrame {...frame} title={t('settings.server.general')} testID="server-general" state={state}>
      {retry}
      {general.configuration ? general.main.map(renderGroup) : <SectionCard><StateRow kind="loading"/></SectionCard>}
      {general.configuration && general.extra.length > 0 && <NativeAdvancedSection testID="server-general-advanced" open={general.advanced}
        onOpenChange={general.setAdvanced} summary={general.advancedSummary}>{general.extra.map(renderGroup)}</NativeAdvancedSection>}
      {!general.restarting && general.problem && <PanelBlock><FormError placement="inline">{general.problem}</FormError></PanelBlock>}
      {general.hasDrafts && <SectionCard><OverlayFootRow layout="halves">
        <Button testID="server-general-discard" variant="glass" align="stretch" disabled={general.saving} onPress={general.discard}>{t('action.discard')}</Button>
        <Button testID="server-general-save" align="stretch" loading={general.saving} onPress={general.save}>{t('action.save')}</Button>
      </OverlayFootRow></SectionCard>}
      {general.saveError !== undefined && <StateView variant="inline" {...runtime.error(general.saveError, general.save, 'server-console')}/>}
    </SettingsPageFrame>
    <ServerBroadcastSheet ports={ports} runtime={runtime} open={general.messageOpen} onOpenChange={general.setMessageOpen}/>
    <BottomSheet open={general.restarting} onOpenChange={open => {if (!open && !general.busy) general.setRestarting(false);}} testID="server-general-restart" fitContent
      title={t('web.maintenance.serverRestart')} description={t('server.restart.body')}
      footer={<>
        <Button variant="glass" align="stretch" disabled={general.busy} onPress={() => general.setRestarting(false)}>{t('action.cancel')}</Button>
        <Button testID="server-general-restart-confirm" variant="danger" align="stretch" loading={general.busy} onPress={general.restart}>{t('web.maintenance.serverRestart')}</Button>
      </>}>
      {general.problem && <FormError placement="block" testID="server-general-restart-error">{general.problem}</FormError>}
    </BottomSheet>
  </>;
}
