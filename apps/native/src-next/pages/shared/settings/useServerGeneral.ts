import {useCallback, useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {serverNow} from '../../../../../../packages/client-core/src/server-clock';
import {
  isUpdateApplyActive,
  latestVersionLine,
  updateApplyStatusText,
  updatePlatformHintKey,
} from '../../../../../../packages/client-core/src/server-admin/server-updates';
import {SettingsUpdatesSource} from '../../../../../../packages/client-core/src/server-admin/updates-source';
import {OwnerGeneralSettings, readBackgroundPause, setBackgroundPause} from '../../../../../../packages/client-core/src/server-admin/general-settings';
import {withGuardedRaw} from '../../../../../../packages/client-core/src/home-selection/list-destinations';
import {restartServer} from '../../../../../../packages/client-core/src/backups';
import type {SettingsConfiguration} from '../../../../../../packages/client-core/src/settings-configuration';
import {settingsSpec, type SettingsRow as SpecRow} from '../../../../../../packages/client-core/src/presentation/settings-spec';
import {presentError} from '../../../../../../packages/client-core/src/presentation/errors';
import {when} from '../../../../../../packages/client-core/src/server-admin/console-words';
import type {NativeSettingsLivePorts} from '../../../screens/settings-live/ports';
import type {NativeShellRuntime} from '../../../shell/runtime';
import {screenScopeEnded} from '../../../screens/settings-live/lifetime';
import {useSettingsRequestScope} from '../../../screens/settings-live/use-settings-request-scope';
import {settingsSummary} from '../../../screens/settings-live/server/settings-values';

const section = settingsSpec.find(value => value.scope === 'server' && value.id === 'general');
const main = section?.groups ?? [], extra = section?.advanced?.groups ?? [];
const extraSaveOrder = ['general.updateChannel', 'general.autoInstall'] as const;

export function useServerGeneral({ports, runtime}: {ports: NativeSettingsLivePorts; runtime: NativeShellRuntime}) {
  const {context} = ports, {t} = runtime.text;
  const {api, lifetime} = useSettingsRequestScope(context);
  // The documents' revisions travel in headers, so the reader takes the app's header-sending call; it ends with the page.
  const settings = useMemo(() => new OwnerGeneralSettings(withGuardedRaw(api, context.api, () => {if (!lifetime.current()) throw screenScopeEnded();})), [api, context, lifetime]);
  const [configuration, setConfiguration] = useState<SettingsConfiguration>(), [loadError, setLoadError] = useState<unknown>();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, unknown>>(new Map()), [saving, setSaving] = useState(false), [saveError, setSaveError] = useState<unknown>();
  const [pausedUntil, setPausedUntil] = useState<string>(), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string>();
  const [messageOpen, setMessageOpen] = useState(false), [restarting, setRestarting] = useState(false), [advanced, setAdvanced] = useState(false);

  const updatesSource = useMemo(() => new SettingsUpdatesSource(
    api,
    () => lifetime.current(),
    error => {if (lifetime.current()) runtime.reportError(error);},
  ), [api, lifetime, runtime]);
  useEffect(() => {void updatesSource.load(); return () => updatesSource.dispose();}, [updatesSource]);
  const updateSnapshot = useSyncExternalStore(updatesSource.subscribe, updatesSource.getSnapshot);
  const updates = updateSnapshot.report;
  const installing = updateSnapshot.installing === true || isUpdateApplyActive(updates?.apply);
  const checking = updateSnapshot.busy && !installing;

  const reread = useCallback(async () => {const next = await settings.readConfiguration(); if (lifetime.current()) setConfiguration(next);}, [settings, lifetime]);
  const load = useCallback(() => {
    void reread().then(() => {if (lifetime.current()) setLoadError(undefined);}, error => {if (lifetime.current()) setLoadError(error);});
    void readBackgroundPause(api).then(value => {if (lifetime.current()) setPausedUntil(value);}, () => {});
  }, [reread, api, lifetime]);
  useEffect(load, [load]);

  const loadUpdates = useCallback((check = false) => {
    if (!lifetime.current()) return;
    void (check ? updatesSource.check() : updatesSource.load());
  }, [updatesSource, lifetime]);

  const installUpdate = useCallback(() => {
    if (!lifetime.current()) return;
    void updatesSource.install();
  }, [updatesSource, lifetime]);

  const value = (id: string) => drafts.has(id) ? drafts.get(id) : settings.read(id)?.current;
  const enabled = (row: SpecRow) => {
    const rule = row.enableWhen; if (!rule) return true;
    const current = value(rule.id) as never;
    return (!rule.in || rule.in.includes(current)) && (!rule.notIn || !rule.notIn.includes(current));
  };
  const changeId = (id: string, next: unknown) => {
    if (!saving) {setSaveError(undefined); setDrafts(current => new Map(current).set(id, next));}
  };
  const change = (row: SpecRow, next: unknown) => changeId(row.id, next);

  // Spec order, so Heavy work's own choice is stored before its window, and each save reads the
  // documents again: the next row is saved against the revision this one made.
  const save = async () => {
    if (saving || !lifetime.current()) return;
    setSaving(true); setSaveError(undefined);
    let channelChanged = false;
    try {
      const order = [...[...main, ...extra].flatMap(group => group.rows.map(row => row.id)), ...extraSaveOrder];
      for (const id of order) {
        if (!drafts.has(id)) continue;
        await settings.save(id, drafts.get(id));
        if (id === 'general.updateChannel') channelChanged = true;
        await reread();
        if (lifetime.current()) setDrafts(current => {const next = new Map(current); next.delete(id); return next;});
      }
      if (channelChanged && lifetime.current()) void updatesSource.load();
    } catch (error) {
      if (lifetime.current()) setSaveError(error);
      await reread().catch(() => {});
    } finally {if (lifetime.current()) setSaving(false);}
  };

  const paused = !!pausedUntil && Date.parse(pausedUntil) > serverNow();
  const pause = () => {
    setBusy(true); setProblem(undefined);
    void setBackgroundPause(api, !paused).then(next => {if (lifetime.current()) setPausedUntil(next);}, error => {if (lifetime.current()) setProblem(presentError(error, 'server-console').body);}).finally(() => {if (lifetime.current()) setBusy(false);});
  };
  const restart = () => {
    setBusy(true); setProblem(undefined);
    void restartServer(api).then(() => {if (lifetime.current()) {setRestarting(false); setBusy(false);}}, error => {if (lifetime.current()) {setBusy(false); setProblem(presentError(error, 'server-console').body);}});
  };

  const applyStatus = updateApplyStatusText(updates?.apply, t as Parameters<typeof updateApplyStatusText>[1]);
  const installFailed = !installing && (updateSnapshot.error === 'install' || updates?.apply?.phase === 'failed');
  const autoInstallHint = updates?.canSelfUpdate === false
    ? t(updatePlatformHintKey(updates.install) ?? 'server.updates.hintUnsupported')
    : t('server.updates.autoInstallHelp');
  const versionFacts = updates && [
    installing && applyStatus ? applyStatus : latestVersionLine(updates, t),
    !installing && updates.checkedAt ? when(Date.parse(updates.checkedAt)) : '',
  ].filter(Boolean);
  const advancedSummary = settingsSummary(extra.flatMap(group => group.rows), row => {
    const fact = settings.read(row.id);
    return fact && {...fact, current: value(row.id)};
  }, t);

  return {
    t, main, extra, configuration, loadError, load, saving, saveError, save, hasDrafts: drafts.size > 0,
    discard: () => {setDrafts(new Map()); setSaveError(undefined);},
    updates, versionFacts, updateError: updateSnapshot.error === 'read' || updateSnapshot.error === 'check' ? {cause: updateSnapshot.errorCause, check: updateSnapshot.error === 'check'} : undefined,
    checking, installing, applyStatus, installFailed, autoInstallHint, loadUpdates, installUpdate,
    paused, busy, pause, problem,
    messageOpen, setMessageOpen, restarting, setRestarting, restart, openRestart: () => {setProblem(undefined); setRestarting(true);}, advanced, setAdvanced, advancedSummary,
    serverId: context.authority().serverId, value, change, changeId, enabled,
    hasSetting: (id: string) => settings.has(id) && settings.read(id) !== undefined,
    openCustom: (row: SpecRow) => {change(row, 'custom'); setAdvanced(true);},
  };
}
