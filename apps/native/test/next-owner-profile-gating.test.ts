import assert from 'node:assert/strict';
import test from 'node:test';
import type {LocalSession} from '../../../packages/client-core/src';
import type {PreferenceSnapshot} from '../../../packages/client-core/src/preferences';
import {parseDirectSnapshot, type DirectSnapshot} from '../../../packages/client-core/src/profile-management';
import * as settingsStructureModule from '../../../packages/client-core/src/presentation/settings-structure';
import {nativeSettingsContext} from '../src-next/screens/settings-live/settings-context';
import * as settingsIcon from '../src-next/screens/settings-live/settings-icon';
import * as tvSettingsFocus from '../src-next/screens/settings-live/tv-settings-focus';
import {hooks} from './helpers/screen-harness.mjs';
import {settingsFixture, settingsFixtureChildren} from './helpers/settings-fixture.mjs';

const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree && typeof tree === 'object' ? [tree, ...nodes(settingsFixtureChildren(tree)), ...nodes(tree.props?.headerContent)] : [];

const preferences = {
  deviceClass: 'mobile',
  registry: {revision: 'r1', fields: [
    {key: 'playback.autoplayNext', type: 'boolean', default: true, scopes: ['profile-server'], group: 'playback', labelKey: 'settings.row.autoplayNext'},
    {key: 'region.locale', type: 'string', default: 'en-US', scopes: ['profile-server'], group: 'region', labelKey: 'settings.row.language'},
  ]},
  documents: [], effective: {}, effectiveSource: {}, clampedFields: [], registryRevision: 'r1',
} as unknown as PreferenceSnapshot;

function buildSnapshot(accountRole: 'owner' | 'admin' | 'member', isPrimary: boolean): {account: DirectSnapshot; session: LocalSession} {
  const sessionRole = isPrimary ? accountRole : 'member';
  const profileId = isPrimary ? 'profile-main' : 'profile-kids';
  const account = parseDirectSnapshot({
    me: {
      account: {id: 'account-1', username: 'qaweekend', role: accountRole},
      role: sessionRole,
      canManageAccount: isPrimary,
      rememberProfiles: true,
      pinRememberDays: -1,
    },
    profiles: {
      items: [
        {id: 'profile-main', name: 'Main', color: 'blue', isPrimary: true, pinRequired: false},
        {id: 'profile-kids', name: 'Kids', color: 'mint', isPrimary: false, pinRequired: false},
      ],
    },
  }, {serverId: 'server-1'});
  const session = {
    sessionFamilyId: 'family-1', accessToken: 'test-only', expiresAt: '2030-01-01T00:00:00Z',
    tokenGeneration: '1', authorizationHorizon: 'h',
    viewer: {serverId: 'server-1', accountId: 'account-1', profileId, role: sessionRole, authority: 'local'},
  } as LocalSession;
  return {account, session};
}

async function renderSettings(accountRole: 'owner' | 'admin' | 'member', isPrimary: boolean, form: 'phone' | 'tablet' | 'tv') {
  const host = hooks(), pending: (() => void)[] = [], effects = new Set<{cleanup?: () => void}>();
  const useLayoutEffect = (fn: () => void | (() => void), deps: any[]) => {
    const slot = host.react.useRef(undefined);
    if (!slot.current || deps.some((value, index) => value !== slot.current.deps[index])) {
      const before = slot.current, next = {deps, cleanup: undefined as (() => void) | undefined}; slot.current = next; effects.add(next);
      pending.push(() => {before?.cleanup?.(); next.cleanup = fn() || undefined;});
    }
  };
  Object.assign(host.react, {useLayoutEffect}); Object.assign(host.react.default, {useLayoutEffect});

  const {account, session} = buildSnapshot(accountRole, isPrimary);
  const navigation = {revision: 1, route: {kind: 'shell', destination: {kind: 'settings'}}};
  const authority = {serverId: 'server-1', accountId: 'account-1', profileId: session.viewer.profileId, epoch: 'epoch', viewerFence: 'fence'};
  const context: any = {
    current: () => true,
    account,
    preferences: () => preferences,
    session: () => session,
    authority: () => authority,
    api: {request: async () => ({})},
    navigation: {subscribe: () => () => {}, getSnapshot: () => navigation, isCurrent: () => true, back: () => {}, open: () => {}},
  };
  const isTV = form === 'tv', width = form === 'phone' ? 390 : form === 'tablet' ? 900 : 1920;
  const theme: any = {isTV, width, platform: form, colors: new Proxy({}, {get: (_t, key) => String(key)})};
  const {NativeSettingsScreen} = await settingsFixture({
    '../../../../../packages/client-core/src/home-selection/list-destinations': {withGuardedRaw: (api: unknown) => api},
    '../../platform/keyboard': {FormScrollView: 'ScrollView', KeyboardProvider: ({children}: {children: unknown}) => children, useKeyboardHeight: () => 0, touchKeyboard: () => true},
    './tv-settings-focus': tvSettingsFocus,
    react: host.react,
    'react-native': {AppState: {addEventListener: () => ({remove() {}})}, BackHandler: {addEventListener: () => ({remove() {}})}, Dimensions: {get: () => ({width, height: 844})}, NativeModules: {}, Platform: {OS: 'android'}, ScrollView: 'ScrollView', StatusBar: {}, Text: 'Text', View: 'View'},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, left: 0, right: 0, bottom: 0})},
    'react-native-qrcode-svg': {default: 'QRCode'},
    '../../../../../packages/client-core/src/presentation/settings-structure': settingsStructureModule,
    '../../../../../packages/client-core/src/presentation/language-list': {},
    '../../../../../packages/client-core/src/presentation/region-choices': {},
    '../../../../../packages/i18n/src': {defaultI18n: {number: String}},
    '../../../../../packages/client-core/src/recommendation-feedback': {},
    './settings-icon': settingsIcon,
    '../../../../../packages/design/src/next-icons': {nextIcons: {}},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable', Select: 'Select', Switch: 'Switch', TextField: 'TextField'},
    '../../kit/focus': {FocusRegion: 'FocusRegion', useRefusedMove: () => {}, useFocusRegistry: () => ({capture: () => undefined, focus: () => true, child: () => undefined, entryAddress: () => undefined, subscribe: () => () => {}, getSnapshot: () => 0}), useCovered: () => false},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/shell': {SettingsRowTargetContext: {Provider: 'TargetProvider'}, SettingsRow: 'SettingsRow', SettingsSheet: 'SettingsSheet', SettingsSearchResults: 'SettingsSearchResults', LanguageList: 'LanguageList', ShortcutTiles: 'ShortcutTiles', SettingsSectionLabel: 'SettingsSectionLabel'},
    '../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfileFace: 'ProfileFace'},
    '../../kit/shell/visual': {shellType: () => ({}), alpha: (value: string) => value},
    '../../kit/theme': {useTheme: () => theme},
    '../../kit/states': {StateView: 'StateView'},
    '../../kit/states/sentence-parts': {},
    '../../kit/overlays': {Dialog: 'Dialog', Menu: 'Menu'},
    '../../shell/tv-focus': {tvFocusIds: () => ({surface: (id: string) => id, rail: 'rail'})},
    '../destinations': {NativeTVKeyboard: 'NativeTVKeyboard'},
    '../destinations/useEntryFocus': {useDestinationEntryFocus: () => {}},
    '../../shell/chrome': {setNativeScreenChromeHidden() {}},
    '../../kit/layout/Screen': {Screen: 'Screen', useScreenBack() {}, useScreenEntry() {}},
    './settings-actions': {},
    '../../../../../packages/contracts/src/routes': {},
    '../../../../../packages/client-core/src/settings-configuration': {},
    '../../../../../packages/client-core/src/presentation/settings-bindings': {},
    '../../../../../packages/client-core/src/presentation/settings-spec': {settingsSpec: [{id: 'signin', scope: 'server', title: 'signin', icon: 'settings'}]},
    './owner-libraries/OwnerLibrariesPanel': {NativeOwnerLibrariesPanel: 'Libraries'},
    '../../kit/shell/ServerIdentity': {ServerBand: 'ServerBand', ServerHeader: 'ServerHeader'},
    './LiveOwnerScreen': {NativeLiveOwnerScreen: 'LiveOwner'},
    './live-owner-controller': {NativeLiveOwnerController: class {dispose() {}}},
    './recordings-controller': {createNativeRecordingsController: () => ({dispose() {}})},
    '../../platform/server-connections': {nativeRouteCrypto: {}},
    './server/TroubleshootingPage': {NativeServerTroubleshooting: 'Troubleshooting'},
    '../../touch/settings/ServerStoragePage': {ServerStoragePage: 'Storage'},
    '../../touch/settings/ServerIntegrationsPage': {ServerIntegrationsPage: 'Integrations'},
    './ServerGeneralPage': {ServerGeneralPage: 'General'},
    './ServerRemoteAccessPage': {ServerRemoteAccessPage: 'RemoteAccess'},
    '../../touch/settings/ServerStreamingPage': {ServerStreamingPage: 'Streaming'},
    '../../touch/settings/ServerSegmentsPage': {ServerSegmentsPage: 'Segments'},
    '../../touch/settings/ServerPeoplePage': {ServerPeoplePage: 'People'},
    '../../touch/settings/ServerSignInPage': {ServerSignInPage: 'SignIn'},
    '../../touch/settings/ServerMetadataPage': {ServerMetadataPage: 'Metadata'},
    '../../touch/settings/ServerHistoryPage': {ServerHistoryPage: 'History'},
    './server/PhoneServerPageHeader': {PhoneServerPageHeader: 'PhoneHeader'},
    '../../../kit/settings/remote-sources/NativeRemoteSourcesScreen': {NativeRemoteSourcesScreen: 'RemoteSources'},
    '../../pages/touch/dashboard/ServerDashboardPage': {ServerDashboardPage: 'Dashboard'},
    '../../platform/playback/equalizer': {},
    '../../tv/auth/TVHandoff': {},
    './use-tv-voice-search': {useTVVoiceSearch: () => ({})},
    '../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../platform/playback/passthrough-formats': {},
    './NativeDynamicRangeRow': {},
    '../../platform/playback/dynamic-range-matching': {},
    './NativeApplePassthroughRow': {},
    '../../kit/settings/DeviceCapabilityRows': {},
    './NativeFrameRateRow': {},
    './NativePassthroughRow': {},
    './NativeLossNoticesRow': {},
    '../../pages/shared/settings/ServerOfflineNoticeRow': {},
    './NativeSafeModeRow': {},
  });
  const runtime: any = {
    text: {t: (id: string) => id},
    subscribe: () => () => {},
    getSnapshot: () => ({profile: {name: isPrimary ? 'Main' : 'Kids', pinRequired: false}, account: {actions: []}}),
  };
  const platform = isTV ? 'tv' : 'phone';
  const props = {
    runtime,
    ports: {
      context,
      settingsContext: () => nativeSettingsContext(context, platform),
      serverName: () => 'Portico Demo',
    },
    controller: {subscribe: () => () => {}, getSnapshot: () => ({}), lifetime: {authority, current: () => true, request: async () => ({})}},
    devicePreferences: {},
  };
  const tree = host.render(() => NativeSettingsScreen(props));
  for (const effect of pending.splice(0)) effect();
  const all = nodes(tree);
  for (const effect of effects) effect.cleanup?.();
  return all;
}

test('native Settings renders Server Dashboard and Server Settings for Owner primary profile, and hides them cleanly for Kids/non-primary and Member profiles', async () => {
  const serverIds = ['settings-page-general', 'settings-page-libraries', 'settings-page-people', 'settings-page-remote', 'settings-page-signin', 'settings-page-history'];

  // Phone: Owner + primary profile sees Dashboard card + Server header + Server Settings rows.
  const phoneOwnerPrimary = await renderSettings('owner', true, 'phone');
  assert.ok(phoneOwnerPrimary.some(node => node.props?.testID === 'settings-dashboard-card'), 'phone owner primary sees Dashboard card');
  assert.ok(phoneOwnerPrimary.some(node => node.type === 'ServerHeader'), 'phone owner primary sees ServerHeader');
  for (const id of serverIds) assert.ok(phoneOwnerPrimary.some(node => node.props?.testID === id), `phone owner primary sees ${id}`);

  // Tablet: Owner + primary profile sees Dashboard link + Server header + Server Settings rows.
  const tabletOwnerPrimary = await renderSettings('owner', true, 'tablet');
  assert.ok(tabletOwnerPrimary.some(node => node.props?.testID === 'settings-page-dashboard'), 'tablet owner primary sees Dashboard link');
  assert.ok(tabletOwnerPrimary.some(node => node.type === 'ServerHeader'), 'tablet owner primary sees ServerHeader');
  for (const id of serverIds) assert.ok(tabletOwnerPrimary.some(node => node.props?.testID === id), `tablet owner primary sees ${id}`);

  // Phone, Tablet, and TV: Owner + Kids (non-primary) profile hides Dashboard card, ServerHeader, and EVERY Server Settings row.
  for (const form of ['phone', 'tablet', 'tv'] as const) {
    const kidsNodes = await renderSettings('owner', false, form);
    assert.equal(kidsNodes.some(node => node.props?.testID === 'settings-dashboard-card'), false, `${form} owner Kids hides Dashboard card`);
    assert.equal(kidsNodes.some(node => node.props?.testID === 'settings-page-dashboard'), false, `${form} owner Kids hides Dashboard link`);
    assert.equal(kidsNodes.some(node => node.type === 'ServerHeader'), false, `${form} owner Kids hides ServerHeader`);
    for (const id of serverIds) assert.equal(kidsNodes.some(node => node.props?.testID === id), false, `${form} owner Kids hides ${id}`);
    assert.ok(kidsNodes.some(node => node.props?.testID === 'settings-page-playback'), `${form} owner Kids keeps Account Settings`);

    // Non-owner member account (even on its primary profile) also hides Dashboard and Server Settings.
    const memberNodes = await renderSettings('member', true, form);
    assert.equal(memberNodes.some(node => node.props?.testID === 'settings-dashboard-card'), false, `${form} member hides Dashboard card`);
    assert.equal(memberNodes.some(node => node.props?.testID === 'settings-page-dashboard'), false, `${form} member hides Dashboard link`);
    assert.equal(memberNodes.some(node => node.type === 'ServerHeader'), false, `${form} member hides ServerHeader`);
    for (const id of serverIds) assert.equal(memberNodes.some(node => node.props?.testID === id), false, `${form} member hides ${id}`);
  }
});
