import assert from 'node:assert/strict';
import test from 'node:test';
import {catalogue, defaultI18n, enUS} from '../../../packages/i18n/src';
import {createTheme, nativeType} from '../src-next/kit/theme';
import {stateSentenceParts} from '../src-next/kit/states/sentence-parts';
import {nativeServerHost} from '../src-next/shell/model';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node?.props ? [node, ...nodes(node.props.children)] : [];

const textOf = (node: any): string => Array.isArray(node)
  ? node.map(textOf).join('')
  : typeof node === 'string' || typeof node === 'number' ? String(node)
    : node?.props ? textOf(node.props.children) : '';

test('Settings › Profile & account offers Delete account for Portico Accounts: a web handoff on TV, the app\'s own steps on a phone or tablet', async () => {
  const h = hooks();
  let television = true;
  const {renderNativeSettingsPanel} = await screenModule(new URL('../src-next/pages/shared/settings/SettingsPanels.tsx', import.meta.url), {
    react: h.react, 'react-native': {},
    '../accounts/ProfilesRoutePage': {ProfilesRoutePage: 'ProfileRoute'},
    '../accounts/ServersRoutePage': {ServersRoutePage: 'ServersRoute'},
    './AccountSecurityPanel': {AccountSecurityPanel: 'AccountSecurityPanel'},
    '../../touch/settings/AccessTokensPanel': {AccessTokensPanel: 'AccessTokensPanel'},
    './HostedSignInPanel': {NativeHostedAccountDeletion: 'HostedAccountDeletion'}, './AboutLegalRows': {AboutLegalRows: 'AboutLegalRows'},
    '../../touch/settings/DeviceAboutRows': {DeviceAboutRows: 'DeviceAboutRows'},
    '../../tv/settings/AllowedDevicesRows': {AllowedDevicesRows: 'AllowedDevicesRows'},
    './ConnectionRows': {
      NativeConnectionStatusRow: 'NativeConnectionStatusRow',
      NativeConnectionAddressRow: 'NativeConnectionAddressRow',
      NativeTestConnectionRow: 'NativeTestConnectionRow',
      NativeInsecureConnectionsRow: 'NativeInsecureConnectionsRow',
    },
    '../../../../../../packages/client-core/src/installation': {installationIdentity: () => undefined},
    '../../../../../../packages/client-core/src/presentation/kit-model/text': {},
    '../../../kit/controls': {Button: 'Button'},
    '../../../../../../packages/client-core/src/freshness-actions': {},
    '../../../../../../packages/client-core/src/timer': {},
    '../../../../../../packages/client-core/src/playback-v1/http': {},
    '../../../../../../packages/client-core/src/playback-v1/local-http': {},
    '../../../../../../packages/client-core/src/playback-v1/sessions': {},
    '../../../../../../packages/client-core/src/playback-controls': {},
    '../../../../../../packages/client-core/src/server-admin/now-playing': {},
    '../../../kit/overlays': {Dialog: 'Dialog', Menu: 'Menu'},
    '../../../kit/overlays/surface': {OverlayFootRow: 'OverlayFootRow'},
    '../../../kit/settings/SettingsParts': {SettingsAccountDeletionCard: 'SettingsAccountDeletionCard'},
    '../../../platform/account-authority': {hostedUrl: 'https://web.getportico.tv'},
    '../../../kit/shell': {SettingsRow: 'SettingsRow'},
    '../../../kit/shell/visual': {},
    '../../../kit/theme': {useTheme: () => ({isTV: television})},
    '../../../shell/model': {nativeServerHost},
    '../../../../../../packages/i18n/src': {defaultI18n},
  });

  const renderPanel = (hostedAccountId?: string) => {
    const deps = {
      context: {account: {account: hostedAccountId ? {hostedAccountId} : {}}},
      t: defaultI18n.t,
      openRoute() {},
    };
    const element = renderNativeSettingsPanel('porticoAccount', deps, {});
    return h.render(() => element.type(element.props));
  };

  // TV + Portico Account: renders Delete account row and opens dialog pointing to web.getportico.tv/account?tab=security.
  const initial = renderPanel('acct_123');
  const deleteRow = nodes(initial).find(node => node.props?.testID === 'settings-panel-delete-account');
  assert.ok(deleteRow, 'TV Portico Account shows a dedicated Delete account row');
  assert.equal(deleteRow.props.destructive, true);
  assert.equal(deleteRow.props.label, 'Delete account');
  assert.equal(deleteRow.props.description, defaultI18n.t('next.account.delete.rowHelp'));
  const closedDialog = nodes(initial).find(node => node.props?.testID === 'settings-tv-delete-account-dialog');
  assert.equal(closedDialog.props.open, false);

  deleteRow.props.onPress();
  const opened = renderPanel('acct_123');
  const openDialog = nodes(opened).find(node => node.props?.testID === 'settings-tv-delete-account-dialog');
  assert.equal(openDialog.props.open, true);
  assert.equal(openDialog.props.title, 'Delete your Portico Account');
  const card = nodes(openDialog).find(node => node.type === 'SettingsAccountDeletionCard');
  assert.equal(card.props.url, 'https://web.getportico.tv/account?tab=security');

  const doneButton = nodes(openDialog.props.footer).find(node => node.type === 'Button');
  assert.equal(textOf(doneButton), 'Done');
  doneButton.props.onPress();
  const reopened = renderPanel('acct_123');
  assert.equal(nodes(reopened).find(node => node.props?.testID === 'settings-tv-delete-account-dialog').props.open, false);

  // TV + local account: does not show Delete account for a Portico Account.
  const localTree = renderPanel(undefined);
  assert.equal(nodes(localTree).some(node => node.props?.testID === 'settings-panel-delete-account'), false);

  // A phone or tablet: the app's own deletion steps start right here, with no TV handoff.
  television = false;
  const mobileTree = renderPanel('acct_123');
  assert.equal(nodes(mobileTree).filter(node => node.type === 'HostedAccountDeletion').length, 1);
  assert.equal(nodes(mobileTree).some(node => node.props?.testID === 'settings-tv-delete-account-dialog'), false);
  assert.equal(nodes(renderPanel(undefined)).some(node => node.type === 'HostedAccountDeletion'), false, 'a local account has no Portico Account to delete');
});

test('TV account deletion card validates and displays the Portico Account Security QR and browser URL', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const tvHandoff = await screenModule(new URL('../src-next/tv/auth/TVHandoff.tsx', import.meta.url), {
    react: h.react,
    'react-native': {View: 'View', Text: 'Text', BackHandler: {}},
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../packages/i18n/src': {catalogue, defaultI18n, enUS},
    '../../kit/controls': {Button: 'Button'},
    '../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region'},
    '../../kit/theme': {nativeType, useTheme: () => theme},
    '../../kit/states/sentence-parts': {stateSentenceParts},
    '../../platform/native-blur': {BlurView: 'Blur', glassRecipe: () => ({nativeBlur: false})},
    '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus() {}},
    '../../kit/frames/TVAuthLayout': {TVAuthLayout: 'Layout'},
    './entry-revision': {useTVBusyEntryRevision: () => 0},
    '../../platform/account-authority': {hostedUrl: 'https://web.getportico.tv'},
    '../../platform/forgot-pin-handoff': {forgotPINHandoff: () => ({url: 'https://web.getportico.tv', body: 'pin.forgot'})},
  });

  assert.deepEqual(tvHandoff.publicTVHandoffAddress('https://web.getportico.tv/account?tab=security'), {
    url: 'https://web.getportico.tv/account?tab=security',
    display: 'web.getportico.tv/account?tab=security',
    pathname: '/account',
    search: '?tab=security',
  });
  for (const invalid of [
    'https://web.getportico.tv/account?tab=other',
    'https://web.getportico.tv/account?tab=security&token=secret',
    'https://web.getportico.tv/account?code=private',
  ]) {
    assert.throws(() => tvHandoff.publicTVHandoffAddress(invalid));
  }

  const {SettingsAccountDeletionCard} = await screenModule(new URL('../src-next/kit/settings/SettingsParts.tsx', import.meta.url), {
    react: h.react,
    'react-native': {View: 'View', Text: 'Text'},
    'react-native-qrcode-svg': {default: 'QR'},
    '../../tv/auth/TVHandoff': tvHandoff,
    '../controls': {Focusable: 'Focusable'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../frames/metrics': {useFrameMetrics: () => ({form: 'tv', cardPadding: 28, cardRadius: 18, cardInset: 0, sectionGap: 24, headingGap: 12, rowTwoLine: 72})},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (color: string) => color},
    '../states/sentence-parts': {stateSentenceParts},
    '../theme': {fontFamilies: {600: 'Manrope-SemiBold'}, useTheme: () => theme},
  });

  const tree = h.render(() => SettingsAccountDeletionCard({
    url: 'https://web.getportico.tv/account?tab=security',
    t: defaultI18n.t,
  }));
  const qr = nodes(tree).find(node => node.type === 'QR');
  assert.equal(qr.props.value, 'https://web.getportico.tv/account?tab=security');
  assert.match(textOf(tree), /web\.getportico\.tv\/account\?tab=security/);
});
