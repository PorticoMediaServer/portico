import React from 'react';
import {porticoPublicLinks} from '../../../../../../packages/client-core/src/public-links';
import {SettingsRow} from '../../../kit/shell';
import {useTheme} from '../../../kit/theme';
import type {NativeSettingsPanelDeps} from '../../../screens/settings-live/settings-panel-deps';
import type {NativeShellRuntime} from '../../../shell/runtime';
// Named through pages/shared so the screen harness loads the hook for real when a test loads these rows.
import {usePublicLink} from '../../../pages/shared/settings/useDeviceAbout';

/** About › Terms and Privacy Policy as rows that open the pages. A TV has no browser to open, so there the note above them
 * gives the addresses to read elsewhere. */
export function AboutLegalRows(props: NativeSettingsPanelDeps & {runtime: NativeShellRuntime}) {
  const {t} = props, {isTV} = useTheme(), open = usePublicLink(props);
  if (isTV) return null;
  return <>
    <SettingsRow navigates testID="settings-about-terms" label={t('auth.terms')} onPress={() => open(porticoPublicLinks.terms)}/>
    <SettingsRow navigates testID="settings-about-privacy" label={t('auth.privacyPolicy')} onPress={() => open(porticoPublicLinks.privacy)}/>
  </>;
}
