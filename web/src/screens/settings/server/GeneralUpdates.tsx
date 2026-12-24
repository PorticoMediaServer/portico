import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '@i18n';
import {
  isUpdateApplyActive,
  latestVersionLine,
  updateApplyStatusText,
  updatePlatformHintKey,
  type UpdateChannel,
} from '@core/server-admin/server-updates.ts';
import {
  readGeneralUpdatePreferences,
  saveGeneralUpdatePreferences,
  type GeneralUpdatePreferences,
} from '@core/server-admin/general-settings.ts';
import {settingsSaveConflict, type SettingsDocumentAPI} from '@core/settings-document.ts';
import {Button, Switch} from '../../../kit/controls';
import {Segmented} from '../../../kit/controls/Choices';
import {SettingsRow} from '../../../kit/shell/SettingsSurfaces';
import {isFatalSettingsError} from '../controller';
import {isProfilePinManageError} from '../pin-manage';
import type {SettingsUpdatesSource} from './updates-source';
import styles from './server.module.css';

const t = defaultI18n.t;

/** General › Updates, row "Portico Server": the build this server runs. */
export function UpdatesCurrent({source}: {source: SettingsUpdatesSource}) {
  const state = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const report = state.report;
  if (!report) return <span className={styles.updatesValue}>{state.error === 'read' ? t('error.unavailable') : t('next.settings.loading')}</span>;
  return <span className={styles.updatesValue}>{report.version || '—'}</span>;
}

/** General › Updates, "Latest version" action block: status, Check now, and 1-click Install update with live progress. */
export function UpdatesCheckNow({source, label, disabled}: {source: SettingsUpdatesSource; label: string; disabled?: boolean}) {
  const state = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const report = state.report;
  const apply = report?.apply;
  const active = state.installing === true || isUpdateApplyActive(apply);
  const applyText = updateApplyStatusText(apply, t);
  const line = !report ? (state.error === 'read' ? t('error.unavailable') : '') : latestVersionLine(report, t);
  const checked = !active && report?.checkedAt ? t('web.servers.checked', {when: defaultI18n.dateTime(report.checkedAt)}) : '';
  const checkFailed = state.error === 'check' ? t('error.unavailable') : '';
  const installFailed = !active && (apply?.phase === 'failed' || state.error === 'install')
    ? (apply?.phase === 'failed' && apply.error ? apply.error : t('server.updates.failed'))
    : '';
  const showInstall = active || (report?.newer === true && report.canSelfUpdate === true);
  const downloadPercent = active && apply?.phase === 'downloading' && typeof apply.progress === 'number' ? apply.progress : undefined;

  return <div className={styles.updatesAction}>
    {!active && line ? <span className={styles.updatesValue}>{line}</span> : null}
    {checked ? <span className={styles.updatesValue}>{checked}</span> : null}
    {active && applyText ? <span className={styles.updatesValue} role="status">{applyText}</span> : null}
    {downloadPercent !== undefined
      ? <span className={styles.updatesProgress} role="progressbar" aria-valuenow={downloadPercent} aria-valuemin={0} aria-valuemax={100}>
        <i style={{width: `${downloadPercent}%`}} />
      </span>
      : null}
    {checkFailed ? <span className={styles.updatesError} role="alert">{checkFailed}</span> : null}
    {installFailed ? <span className={styles.updatesError} role="alert">{installFailed}</span> : null}
    {showInstall
      ? <Button size="small" variant="primary" loading={active} disabled={disabled || state.busy || active} onClick={() => {void source.install();}}>{t('server.updates.install')}</Button>
      : null}
    <Button size="small" variant="glass" loading={state.busy && !active} disabled={disabled || state.busy || active} onClick={() => {void source.check();}}>{label}</Button>
  </div>;
}

export type UpdatesSettingsRowsProps = Readonly<{
  source: SettingsUpdatesSource;
  api: SettingsDocumentAPI;
  isCurrent: () => boolean;
  reportError: (error: unknown) => void;
  onSettingsChanged?: () => void;
  updateCheck?: string;
  rowLabel: string;
  checkLabel: string;
  disabled?: boolean;
}>;

/** General › Updates rows: Release channel, automatic idle-gated installs, and Latest version check/install. */
export function UpdatesSettingsRows({
  source,
  api,
  isCurrent,
  reportError,
  onSettingsChanged,
  updateCheck,
  rowLabel,
  checkLabel,
  disabled,
}: UpdatesSettingsRowsProps) {
  const state = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const report = state.report;
  const active = state.installing === true || isUpdateApplyActive(report?.apply);
  const [prefs, setPrefs] = useState<GeneralUpdatePreferences>();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const alive = useRef(true);
  const lifeRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    alive.current = true;
    const life = new AbortController();
    lifeRef.current = life;
    void readGeneralUpdatePreferences(api, life.signal).then(
      next => {if (alive.current && !life.signal.aborted && isCurrent()) setPrefs(next);},
      () => {},
    );
    return () => {
      alive.current = false;
      life.abort();
      if (lifeRef.current === life) lifeRef.current = undefined;
    };
  }, [api, isCurrent, updateCheck]);

  const persist = async (change: Readonly<Partial<{updateChannel: UpdateChannel; autoInstall: boolean}>>) => {
    if (saving || !prefs || !isCurrent()) return;
    setSaving(true);
    setSaveFailed(false);
    const signal = lifeRef.current?.signal;
    try {
      try {
        await saveGeneralUpdatePreferences(api, prefs.etag, change, signal);
      } catch (error) {
        if (!settingsSaveConflict(error)) throw error;
        const fresh = await readGeneralUpdatePreferences(api, signal);
        await saveGeneralUpdatePreferences(api, fresh.etag, change, signal);
      }
      if (!alive.current || !isCurrent()) return;
      const confirmed = await readGeneralUpdatePreferences(api, signal);
      if (!alive.current || !isCurrent()) return;
      setPrefs(confirmed);
      onSettingsChanged?.();
      if (change.updateChannel !== undefined) void source.load();
    } catch (error) {
      if (!alive.current || !isCurrent()) return;
      if (isProfilePinManageError(error)) return;
      if (isFatalSettingsError(error)) {
        reportError(error);
        return;
      }
      setSaveFailed(true);
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  const channel: UpdateChannel = prefs?.updateChannel ?? report?.channel ?? 'stable';
  const autoInstall = prefs?.autoInstall ?? false;
  const selfUpdateBlocked = report?.canSelfUpdate === false;
  const channelDisabled = disabled === true || saving || active || !prefs || (updateCheck !== undefined && updateCheck !== 'auto');
  const autoInstallDisabled = disabled === true || saving || active || !prefs || selfUpdateBlocked;
  const autoInstallHelp = selfUpdateBlocked
    ? t(updatePlatformHintKey(report?.install) ?? 'server.updates.hintUnsupported')
    : t('server.updates.autoInstallHelp');

  return <div className={styles.updatesGroup}>
    <SettingsRow id="general.updateChannel" label={t('server.updates.channel')} help={t('server.updates.channelHelp')}>
      <Segmented
        aria-label={t('server.updates.channel')}
        value={channel}
        disabled={channelDisabled}
        onValueChange={value => {
          if (value === 'stable' || value === 'nightly') void persist({updateChannel: value});
        }}
        items={[
          {value: 'stable', label: t('server.updates.channelStable')},
          {value: 'nightly', label: t('server.updates.channelNightly')},
        ]}
      />
    </SettingsRow>
    <SettingsRow id="general.autoInstall" label={t('server.updates.autoInstall')} help={autoInstallHelp}>
      <Switch
        aria-label={t('server.updates.autoInstall')}
        checked={selfUpdateBlocked ? false : autoInstall}
        disabled={autoInstallDisabled}
        onCheckedChange={checked => {void persist({autoInstall: checked});}}
      />
    </SettingsRow>
    <SettingsRow label={rowLabel} help={saveFailed ? <span className={styles.updatesError} role="alert">{t('error.unavailable')}</span> : undefined}>
      <UpdatesCheckNow source={source} label={checkLabel} disabled={disabled} />
    </SettingsRow>
  </div>;
}
