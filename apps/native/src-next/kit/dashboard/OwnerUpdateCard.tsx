import React from 'react';
import {Text, View} from 'react-native';
import Svg, {Defs, LinearGradient, Rect, Stop} from 'react-native-svg';
import {
  isUpdateApplyActive,
  updateApplyStatusText,
  updatePlatformHintKey,
  type UpdateApplyStatus,
} from '../../../../../packages/client-core/src/server-admin/server-updates';
import type {UpdatesSnapshot} from '../../../../../packages/client-core/src/server-admin/updates-source';
import {Button} from '../controls';
import {Icon} from '../Icon';
import {useTheme} from '../theme';
import {alpha, shellType} from '../shell/visual';
import type {Translate} from '../../screens/settings-live/owner-dashboard/model';

/**
 * Projection for the owner update card shown at the end of Alerts while a newer build is
 * reported or an in-place update is actively applying.
 */
export type OwnerUpdateView = Readonly<{
  latest: string;
  current: string;
  notesURL?: string;
  checking: boolean;
  checkFailed: boolean;
  canSelfUpdate?: boolean;
  installKind?: string;
  apply?: UpdateApplyStatus;
  installing?: boolean;
  installFailed?: boolean;
}>;

/** Release notes open only an https page the server's report names; anything else leaves the button off. */
export function ownerUpdateView(snapshot: UpdatesSnapshot): OwnerUpdateView | undefined {
  const report = snapshot.report;
  const active = snapshot.installing === true || isUpdateApplyActive(report?.apply);
  if (!report) return undefined;
  const latest = report.newest?.version ?? report.apply?.targetVersion;
  if ((!report.newer || !latest) && !active) return undefined;
  const url = report.newest?.url ?? '', notes = /^https:\/\/[^\s]+$/i.test(url) ? url : undefined;
  const installFailed = !active && (snapshot.error === 'install' || report.apply?.phase === 'failed');
  return Object.freeze({
    latest: latest ?? report.version,
    current: report.version,
    ...(notes ? {notesURL: notes} : {}),
    checking: snapshot.busy && !active,
    checkFailed: snapshot.error === 'check',
    ...(report.canSelfUpdate !== undefined ? {canSelfUpdate: report.canSelfUpdate} : {}),
    ...(report.install ? {installKind: report.install} : {}),
    ...(report.apply ? {apply: report.apply} : {}),
    ...(active ? {installing: true} : {}),
    ...(installFailed ? {installFailed: true} : {}),
  });
}

/** Tinted update card at the end of Alerts with 1-click verified installation on supported installs. */
export function OwnerUpdateCard({update, t, onReleaseNotes, onCheck, onInstall}: {
  update: OwnerUpdateView;
  t: Translate;
  onReleaseNotes: () => void;
  onCheck: () => void;
  onInstall?: () => void;
}) {
  const theme = useTheme();
  const active = update.installing === true || isUpdateApplyActive(update.apply);
  const applyLine = updateApplyStatusText(update.apply, t as Parameters<typeof updateApplyStatusText>[1]);
  const downloadPercent = active && update.apply?.phase === 'downloading' && typeof update.apply.progress === 'number'
    ? update.apply.progress
    : undefined;
  const hintKey = update.canSelfUpdate === false ? updatePlatformHintKey(update.installKind) : undefined;
  const body = active && applyLine
    ? applyLine
    : update.installFailed
      ? (update.apply?.phase === 'failed' && update.apply.error ? update.apply.error : t('server.updates.failed'))
      : update.canSelfUpdate === true
        ? t('server.updates.canInstallLede')
        : t(hintKey ?? 'web.maintenance.updatesLede');
  const showInstall = !!onInstall && (active || update.canSelfUpdate === true);

  return <View testID="owner-update-card" accessibilityLabel={t('next.shell.updateAvailable')} style={{padding: 16, borderRadius: 14, overflow: 'hidden', backgroundColor: theme.colors.raised, borderWidth: 1, borderColor: alpha(theme.colors.accentStrong, .28)}}>
    <Svg pointerEvents="none" style={{position: 'absolute', left: 0, top: 0, right: 0, bottom: 0}} width="100%" height="100%">
      <Defs><LinearGradient id="owner-update-tint" x1="0%" y1="0%" x2="100%" y2="58%"><Stop offset="0" stopColor={theme.colors.accent} stopOpacity=".24"/><Stop offset="0.72" stopColor={theme.colors.accent} stopOpacity=".05"/></LinearGradient></Defs>
      <Rect width="100%" height="100%" fill="url(#owner-update-tint)"/>
    </Svg>
    <View style={{flexDirection: 'row', gap: 14}}>
      <View style={{width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: alpha(theme.colors.accent, .2)}}><Icon name="i-arrow-up" size={20} color={theme.colors.accentStrong}/></View>
      <View style={{flex: 1, minWidth: 0}}>
        <Text accessibilityRole="header" style={[shellType(15.5, 700, 20.2), {color: theme.colors.text, marginTop: 1}]}>{t('next.shell.updateAvailable')}</Text>
        <Text style={[shellType(13.5, 400, 19), {color: theme.colors.textSecondary, marginTop: 3}]}>{[t('next.shell.version', {version: update.latest}), t('next.shell.youHaveVersion', {version: update.current})].join(' · ')}</Text>
        <Text style={[shellType(13.5, 400, 19.6), {color: update.installFailed ? theme.colors.danger : theme.colors.textTertiary, marginTop: 6}]}>{body}</Text>
        {downloadPercent !== undefined
          ? <View testID="owner-update-progress" accessibilityRole="progressbar" accessibilityValue={{min: 0, max: 100, now: downloadPercent}}
            style={{height: 4, borderRadius: 4, marginTop: 8, overflow: 'hidden', backgroundColor: alpha(theme.colors.text, .12)}}>
            <View style={{height: '100%', width: `${downloadPercent}%`, borderRadius: 4, backgroundColor: theme.colors.accentStrong}}/>
          </View>
          : null}
      </View>
    </View>
    <View style={{flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 12}}>
      {showInstall
        ? <Button testID="owner-update-install" focusId="owner-update-install" variant="primary" size="xs" loading={active} disabled={active || update.checking} onPress={onInstall}>{t('server.updates.install')}</Button>
        : null}
      {update.notesURL ? <Button testID="owner-update-notes" focusId="owner-update-notes" variant="glass" size="xs" icon="i-ext" onPress={onReleaseNotes}>{t('web.maintenance.releaseNotes')}</Button> : null}
      <Button testID="owner-update-check" focusId="owner-update-check" variant="text" size="xs" loading={update.checking && !active} disabled={update.checking || active} onPress={onCheck}>{t('server.updates.check')}</Button>
    </View>
  </View>;
}
