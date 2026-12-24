import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '../../../packages/i18n/src';
import {rowSpec, tvAccountSpec} from '@portico/design';
import {screenModule} from './helpers/screen-harness.mjs';
import {tvFocusKit} from './helpers/tv-focus-kit.mjs';
import * as destinationEntry from '../src-next/kit/focus/destination-entry.ts';

const src = (path: string) => new URL(`../src-next/${path}`, import.meta.url);

/**
 * Mounts the real TVServerChooserPage / TVServerSettingsPanel with the real FocusRegion,
 * Focusable, TVAccountRow, and useTVServerChooser against the fake native focus engine
 * (both Android TV and tvOS) using realistic 1920x1080 column geometry where the connected
 * server's Sign out / Forget sit at the far right while Refresh servers, Sign in directly to a server,
 * and Link a TV sit at the left.
 */
async function mountChooserHarness(platform: 'android' | 'ios') {
  const kit = await tvFocusKit({platform});
  const {engine, React, e, focus, Focusable} = kit;
  const react = {...React, default: React};
  const {View, Text, ScrollView} = engine.native;
  const theme = {
    ...kit.theme,
    gutter: 96,
    column: 'tv' as const,
    textScale: 1,
    fontScale: 1,
    space: {xs: 8, sm: 12, md: 16, lg: 24, hairline: 1, controlGap: 20},
    radii: {artwork: 16},
    baseRadii: {control: 12},
    layout: {gutter: {tvAuth: 120}},
    colors: {
      ...kit.theme.colors,
      textSecondary: '#aaa',
      textTertiary: '#888',
      raised: '#16202a',
      raisedBright: '#1f2d3a',
      lineSoft: '#223',
      lineStrong: '#334',
      accentDeep: '#135',
      generatedGreen: '#164',
    },
    type: {
      captionStrong: {fontSize: 18},
      bodyStrong: {fontSize: 22},
      body: {fontSize: 20},
      rowSubtitle: {fontSize: 18},
      button: {fontSize: 22},
    },
  };

  // Realistic TV button geometry: left-aligned content width matching its variant/size so
  // horizontal alignment matches real Android TV / tvOS layout (Refresh [0..260], Add [280..560],
  // Sign out [660..770], Forget [786..880], Link a TV [0..160], Sign out of Portico Account [0..340]).
  const TestButton = React.forwardRef(function TestButton(
    {children, size = 'hero', variant = 'primary', ...props}: any,
    ref: any,
  ) {
    const label = typeof children === 'string' ? children : '';
    const width = size === 'small' ? 104 : variant === 'link' ? Math.max(150, label.length * 12) : Math.max(220, label.length * 14);
    const height = size === 'small' ? 48 : variant === 'link' ? 44 : 64;
    return e(Focusable, {...props, ref, testID: props.testID ?? props.focusId, style: {width, height}}, null);
  });

  const common = {
    react,
    'react-native': engine.native,
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/i18n/src': {defaultI18n},
  };
  const {useDestinationEntryFocus} = await screenModule(src('kit/focus/useDestinationEntryFocus.ts'), {
    react,
    './FocusRegion': focus,
    './destination-entry': destinationEntry,
  });
  const entryRevision = await screenModule(src('tv/auth/entry-revision.ts'), {react});
  const useTVServerChooser = await screenModule(src('pages/shared/accounts/useTVServerChooser.ts'), {
    ...common,
    '../../../screens/destinations/useEntryFocus': {useDestinationEntryFocus},
    '../../../tv/auth/entry-revision': entryRevision,
  });
  const {TVAccountRow, TVAccountRowColumn} = await screenModule(src('kit/controls/TVAccountRow.tsx'), {
    react,
    'react-native': engine.native,
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {rowSpec, tvAccountSpec},
    './Focusable': {Focusable},
    '../Icon': {Icon: () => null},
    '../theme': {useTheme: () => theme},
  });
  const TVAuthLayout = ({children, testID}: any) => e(View, {testID, style: {width: 1920, height: 1080}},
    e(ScrollView, {style: {position: 'absolute', left: 0, top: 0, width: 120 * 2 + tvAccountSpec.column, height: 1080},
      contentContainerStyle: {paddingHorizontal: 120, paddingTop: 160}}, children));
  const TVAccountActions = (props: any) => e(focus.FocusRegion, {
    ...props,
    style: {flexDirection: 'row', gap: tvAccountSpec.actionGap, width: tvAccountSpec.column},
  });
  const TVAccountActionRow = ({children}: any) => e(View, {
    style: {flexDirection: 'row', gap: tvAccountSpec.actionGap, width: tvAccountSpec.column},
  }, children);
  const AccountFields = ({children}: any) => e(View, {style: {width: tvAccountSpec.column, gap: 20}}, children);
  const ServerGroup = ({title, children}: any) => e(View, {style: {width: tvAccountSpec.column, gap: 8}},
    e(Text, {style: {height: 24}}, title),
    e(View, {style: {width: tvAccountSpec.column}}, children));
  const TVSettingsChooserRegion = ({children, ...props}: any) => e(focus.FocusRegion, {
    ...props,
    style: {width: tvAccountSpec.column, minHeight: tvAccountSpec.settingsPanelMinHeight},
  }, children);
  const ServersFooter = ({children}: any) => e(View, {style: {width: tvAccountSpec.column, gap: 8, marginTop: 10}}, children);

  const {TVServerChooserPage, TVServerSettingsPanel, TV_SERVER_SETTINGS_REGION} = await screenModule(
    src('pages/tv/accounts/ServerChooserPage.tsx'),
    {
      ...common,
      '../../shared/accounts/useTVServerChooser': useTVServerChooser,
      '../../shared/accounts/useServerChooser': {serverRowDetail: (server: any) => defaultI18n.t(server.labelKey)},
      '../../../kit/controls': {Button: TestButton},
      '../../../kit/controls/TVAccountRow': {TVAccountRow, TVAccountRowColumn},
      '../../../kit/focus': focus,
      '../../../kit/frames/TVAuthLayout': {TVAuthLayout, TVAccountActions, TVAccountActionRow},
      '../../../kit/accounts/AccountParts': {AccountFields},
      '../../../kit/accounts/ServerChooserParts': {ServerGroup, TVSettingsChooserRegion},
      '../../../kit/states': {StateView: () => null},
    },
  );

  const footer = (bind: (id: string) => any, accountHeld = true) => e(ServersFooter, null,
    e(TestButton, {ref: bind('link-tv'), focusId: 'link-tv', testID: 'link-tv', variant: 'link', onPress() {}}, defaultI18n.t('settings.linkTV')),
    accountHeld && e(TestButton, {focusId: 'sign-out-portico', testID: 'sign-out-portico', variant: 'link', onPress() {}}, defaultI18n.t('accounts.signOut.portico')));

  const certificates = (bind: (id: string) => any, refreshServers?: number) => e(View, {style: {width: tvAccountSpec.column, gap: 12}},
    e(TestButton, {ref: bind('certificates-refresh'), focusId: 'certificates-refresh', testID: 'certificates-refresh', variant: 'link', nextFocusDown: refreshServers, onPress() {}},
      defaultI18n.t('accounts.servers.refresh')));

  return {engine, React, e, focus, TestButton, TVServerChooserPage, TVServerSettingsPanel, TV_SERVER_SETTINGS_REGION, footer, certificates};
}

const focusIdOf = (focused: string | undefined) => {
  if (!focused) return undefined;
  if (focused.startsWith('portico.focus.')) return decodeURIComponent(focused.split('.').slice(3).join('.'));
  return focused;
};

const noopProps = {busy: false, owner: true, onSelect() {}, onSignOut() {}, onForget() {}, onRefresh() {}, onAdd() {}};

test('BUG-011 & BUG-044: full-screen TVServerChooserPage with 0 other servers keeps connected server selectable and never traps focus on Android TV or tvOS', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const h = await mountChooserHarness(platform);
    const snapshot = {
      selectedServerId: 'living-room',
      servers: [{id: 'living-room', name: 'Living room', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true}],
    };
    try {
      await h.engine.render(h.e(h.TVServerChooserPage, {...noopProps, snapshot, footer: (bind: any) => h.footer(bind, true)}));
      assert.equal(focusIdOf(h.engine.focused), 'server:living-room', `${platform}: focus lands on selectable connected server when no other server is offered`);

      // Right reaches Sign out -> Forget; Left returns to Sign out -> connected server row.
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'signout:living-room', `${platform}: Right from connected server reaches Sign out`);
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'forget:living-room', `${platform}: Right from Sign out reaches Forget`);
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'signout:living-room', `${platform}: Left from Forget returns to Sign out`);
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'server:living-room', `${platform}: Left from Sign out returns to connected server`);

      // Down from connected server, Sign out, and Forget all reach Refresh servers; Up returns to connected server.
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from connected server reaches Refresh servers`);
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'server:living-room', `${platform}: Up from Refresh servers returns to connected server`);
      await h.engine.press('right');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from Sign out returns to Refresh servers`);
      await h.engine.press('up');
      await h.engine.press('right');
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'forget:living-room');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from Forget returns to Refresh servers`);

      // Right and Down from Refresh servers reach Sign in directly to a server; Left returns to Refresh servers.
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'add', `${platform}: Right from Refresh servers reaches Sign in directly to a server`);
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Left from Sign in directly to a server returns to Refresh servers`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'add', `${platform}: Down from Refresh servers reaches Sign in directly to a server`);

      // Up from Sign in directly to a server reaches connected server row.
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'server:living-room', `${platform}: Up from Sign in directly to a server reaches connected server`);
      await h.engine.press('down');
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'add');

      // Down from Sign in directly to a server reaches Link a TV, then Sign out of Portico Account, and Up returns cleanly.
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'link-tv', `${platform}: Down from Sign in directly to a server reaches Link a TV`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'sign-out-portico', `${platform}: Down from Link a TV reaches Sign out of Portico Account`);
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'link-tv', `${platform}: Up from Sign out of Portico Account returns to Link a TV`);
      await h.engine.press('up');
      assert.ok(['refresh', 'add'].includes(focusIdOf(h.engine.focused)!), `${platform}: Up from Link a TV returns to chooser actions (got ${h.engine.focused})`);
    } finally {
      await h.engine.unmount();
    }
  }
});

test('BUG-011: full-screen TVServerChooserPage with signed-out connected server (Forget-only) and optional certificates routes Up/Down cleanly', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const h = await mountChooserHarness(platform);
    const snapshot = {
      selectedServerId: 'living-room',
      servers: [{id: 'living-room', name: 'Living room', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: false}],
    };
    try {
      await h.engine.render(h.e(h.TVServerChooserPage, {...noopProps, snapshot, footer: (bind: any) => h.footer(bind, false)}));
      assert.equal(focusIdOf(h.engine.focused), 'refresh');
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'forget:living-room', `${platform}: Up reaches Forget when connected server is signed out`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from Forget returns to Refresh servers`);

      // With trusted certificates between the connected row and actions, vertical traversal passes through certificates-refresh.
      await h.engine.render(h.e(h.TVServerChooserPage, {
        ...noopProps,
        snapshot,
        certificates: (bind: any, refreshServers?: number) => h.certificates(bind, refreshServers),
        footer: (bind: any) => h.footer(bind, false),
      }));
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'certificates-refresh', `${platform}: Up from Refresh servers reaches trusted certificates Refresh`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from trusted certificates Refresh returns to Refresh servers`);
    } finally {
      await h.engine.unmount();
    }
  }
});

test('BUG-011: full-screen TVServerChooserPage with 2+ servers traverses connected row actions, offered rows, actions, and footer in all directions', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const h = await mountChooserHarness(platform);
    const snapshot = {
      selectedServerId: 'living-room',
      servers: [
        {id: 'living-room', name: 'Living room', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true},
        {id: 'office', name: 'Office', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true},
        {id: 'studio', name: 'Studio', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: false},
      ],
    };
    try {
      await h.engine.render(h.e(h.TVServerChooserPage, {...noopProps, snapshot, footer: (bind: any) => h.footer(bind, true)}));
      assert.equal(focusIdOf(h.engine.focused), 'server:office', `${platform}: starts on first offered server`);

      // Up from first offered server reaches selectable connected server; Right reaches Sign out -> Forget; Down returns to first offered server.
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'server:living-room', `${platform}: Up from first offered server reaches connected server`);
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'signout:living-room', `${platform}: Right reaches connected Sign out`);
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'forget:living-room', `${platform}: Right reaches connected Forget`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'server:office', `${platform}: Down from connected Forget returns to first offered server`);

      // Right/Left within an offered server row reaches Sign out and Forget and returns to the row.
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'signout:office');
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'forget:office');
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'signout:office');
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'server:office');

      // Down moves through offered servers -> Refresh servers -> Sign in directly to a server -> Link a TV -> Sign out of Portico Account.
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'server:studio');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from last server reaches Refresh servers`);
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'server:studio', `${platform}: Up from Refresh servers returns to last server`);

      // Down from last server's trailing Forget button also reaches Refresh servers.
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'forget:studio');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform}: Down from last server's Forget reaches Refresh servers`);

      // Continue through actions and footer and back up.
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'add');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'link-tv');
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'sign-out-portico');
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'link-tv');
      await h.engine.press('up');
      assert.ok(['refresh', 'add'].includes(focusIdOf(h.engine.focused)!));
    } finally {
      await h.engine.unmount();
    }
  }
});

test('BUG-011: embedded TVServerSettingsPanel preserves Left-to-Settings-list and full vertical traversal with 0 and 2+ servers', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const h = await mountChooserHarness(platform);
    const {View} = h.engine.native;
    const renderSettings = (snapshot: any) => h.e(h.focus.FocusProvider, null,
      h.e(View, {style: {flexDirection: 'row', width: 1920, height: 1080, gap: 40}},
        h.e(h.focus.FocusRegion, {
          id: 'settings.list',
          entry: 'servers',
          order: ['servers'],
          orientation: 'vertical',
          edges: {right: h.TV_SERVER_SETTINGS_REGION},
          style: {width: 320, height: 1080},
        }, h.e(h.TestButton, {focusId: 'servers', testID: 'settings-list-servers', onPress() {}}, 'Switch server')),
        h.e(h.focus.FocusRegion, {
          id: 'settings.panel',
          entryRegion: h.TV_SERVER_SETTINGS_REGION,
          orientation: 'vertical',
          edges: {left: 'settings.list'},
          style: {width: tvAccountSpec.column, height: 1080},
        }, h.e(h.TVServerSettingsPanel, {...noopProps, snapshot, footer: (bind: any) => h.footer(bind, true)})),
      ));

    try {
      // Case 1: 0 other servers (only connected server).
      await h.engine.render(renderSettings({
        selectedServerId: 'living-room',
        servers: [{id: 'living-room', name: 'Living room', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true}],
      }));
      await h.engine.focus('settings-list-servers');
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform} embedded 0-other: Right from Settings list enters Refresh servers`);
      await h.engine.press('up');
      assert.equal(focusIdOf(h.engine.focused), 'signout:living-room', `${platform} embedded 0-other: Up reaches connected Sign out`);
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'settings-list-servers', `${platform} embedded 0-other: Left from connected Sign out returns to Settings list`);

      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'signout:living-room', `${platform} embedded 0-other: Right returns to remembered Sign out`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform} embedded 0-other: Down from Sign out returns to Refresh servers`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'add', `${platform} embedded 0-other: Down from Refresh reaches Sign in directly to a server`);
      await h.engine.press('down');
      assert.equal(focusIdOf(h.engine.focused), 'link-tv', `${platform} embedded 0-other: Down from Sign in directly to a server reaches Link a TV`);
      await h.engine.press('up');
      await h.engine.press('right');
      assert.equal(focusIdOf(h.engine.focused), 'add');
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform} embedded 0-other: Left from Sign in directly to a server goes to Refresh, not Settings list`);
      await h.engine.press('left');
      assert.equal(focusIdOf(h.engine.focused), 'settings-list-servers', `${platform} embedded 0-other: Left from Refresh returns to Settings list`);

      await h.engine.unmount();

      // Case 2: fresh Settings open with 2+ servers (connected + offered).
      const h2 = await mountChooserHarness(platform);
      const {View: View2} = h2.engine.native;
      try {
        await h2.engine.render(h2.e(h2.focus.FocusProvider, null,
          h2.e(View2, {style: {flexDirection: 'row', width: 1920, height: 1080, gap: 40}},
            h2.e(h2.focus.FocusRegion, {
              id: 'settings.list',
              entry: 'servers',
              order: ['servers'],
              orientation: 'vertical',
              edges: {right: h2.TV_SERVER_SETTINGS_REGION},
              style: {width: 320, height: 1080},
            }, h2.e(h2.TestButton, {focusId: 'servers', testID: 'settings-list-servers', onPress() {}}, 'Switch server')),
            h2.e(h2.focus.FocusRegion, {
              id: 'settings.panel',
              entryRegion: h2.TV_SERVER_SETTINGS_REGION,
              orientation: 'vertical',
              edges: {left: 'settings.list'},
              style: {width: tvAccountSpec.column, height: 1080},
            }, h2.e(h2.TVServerSettingsPanel, {
              ...noopProps,
              snapshot: {
                selectedServerId: 'living-room',
                servers: [
                  {id: 'living-room', name: 'Living room', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true},
                  {id: 'office', name: 'Office', labelKey: 'accounts.servers.local', signIn: 'local', signedIn: true},
                ],
              },
              footer: (bind: any) => h2.footer(bind, true),
            })),
          )));
        await h2.engine.focus('settings-list-servers');
        await h2.engine.press('right');
        assert.equal(focusIdOf(h2.engine.focused), 'server:office', `${platform} embedded 2-servers: Right enters first offered server`);
        await h2.engine.press('up');
        assert.equal(focusIdOf(h2.engine.focused), 'signout:living-room', `${platform} embedded 2-servers: Up from first offered server reaches connected Sign out`);
        await h2.engine.press('down');
        assert.equal(focusIdOf(h2.engine.focused), 'server:office', `${platform} embedded 2-servers: Down returns to first offered server`);
        await h2.engine.press('right');
        assert.equal(focusIdOf(h2.engine.focused), 'signout:office');
        await h2.engine.press('left');
        assert.equal(focusIdOf(h2.engine.focused), 'server:office', `${platform} embedded 2-servers: Left from offered Sign out returns to its server row`);
        await h2.engine.press('left');
        assert.equal(focusIdOf(h2.engine.focused), 'settings-list-servers', `${platform} embedded 2-servers: Left from server row returns to Settings list`);
      } finally {
        await h2.engine.unmount();
      }
    } finally {
      await h.engine.unmount();
    }
  }
});

test('full-screen Switch server lands focus on the preferred server once async snapshot arrives after loading (BUG-078)', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const h = await mountChooserHarness(platform);
    const noopProps = {
      busy: false,
      owner: true,
      onSelect() {},
      onSignOut() {},
      onForget() {},
      onRefresh() {},
      onAdd() {},
    };
    try {
      await h.engine.render(h.e(h.TVServerChooserPage, {
        ...noopProps,
        snapshot: undefined,
        footer: (bind: any) => h.footer(bind, true),
      }));
      assert.equal(focusIdOf(h.engine.focused), 'refresh', `${platform} loading state focuses Refresh servers`);
      await h.engine.render(h.e(h.TVServerChooserPage, {
        ...noopProps,
        snapshot: {
          selectedServerId: 'demo',
          servers: [
            {id: 'demo', name: 'Portico Demo', labelKey: 'accounts.servers.portico', signIn: 'portico', signedIn: true},
            {id: 'local-qa', name: 'Portico Local QA', labelKey: 'accounts.servers.portico', signIn: 'portico', signedIn: false},
          ],
        },
        footer: (bind: any) => h.footer(bind, true),
      }));
      assert.equal(focusIdOf(h.engine.focused), 'server:local-qa', `${platform} loaded snapshot advances focus to preferred offered server`);
    } finally {
      await h.engine.unmount();
    }
  }
});

test('TVAccountRow without trailing actions does not render an empty trailing column spacer even when a sibling row reports action width', async () => {
  const kit = await tvFocusKit({platform: 'android'});
  const {engine, React, e, Focusable} = kit;
  const {TVAccountRow, TVAccountRowColumn} = await screenModule(src('kit/controls/TVAccountRow.tsx'), {
    react: {...React, default: React},
    'react-native': engine.native,
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {rowSpec, tvAccountSpec},
    './Focusable': {Focusable},
    '../Icon': {Icon: () => null},
    '../theme': {useTheme: () => ({
      ...kit.theme,
      colors: {...kit.theme.colors, raised: '#16202a', raisedBright: '#1f2d3a', lineSoft: '#223', textSecondary: '#aaa', textTertiary: '#888', accentDeep: '#135', generatedGreen: '#164'},
      type: {bodyStrong: {}, captionStrong: {}, rowSubtitle: {}},
    })},
  });
  const renderedRows: Record<string, any> = {};
  function CaptureRow(props: any) {
    const el = TVAccountRow(props);
    renderedRows[props.title] = el;
    return el;
  }
  try {
    await engine.render(e(TVAccountRowColumn, null,
      e(CaptureRow, {title: 'Portico Local QA', detail: 'Connected', icon: 'i-server', onPress() {}},
        e(Focusable, {key: 'signout', focusId: 'signout'}, 'Sign out'),
        e(Focusable, {key: 'forget', focusId: 'forget'}, 'Forget')),
      e(CaptureRow, {title: 'Portico Demo', detail: 'Portico account', icon: 'i-server', onPress() {}}),
    ));
    const localChildren = React.Children.toArray(renderedRows['Portico Local QA'].props.children);
    assert.equal(localChildren.length, 2, 'row with actions renders Focusable + trailing actions container');
    // Simulate layout measurement reporting 180px width for Sign out + Forget on Portico Local QA.
    const trailingBox = localChildren[1] as any;
    const measuredInner = trailingBox.props.children;
    measuredInner.props.onLayout({nativeEvent: {layout: {width: 180}}});
    await engine.settle();
    const localAfter = React.Children.toArray(renderedRows['Portico Local QA'].props.children);
    const demoAfter = React.Children.toArray(renderedRows['Portico Demo'].props.children);
    assert.equal(localAfter.length, 2, 'row with actions keeps aligned trailing container');
    assert.equal((localAfter[1] as any).props.style.minWidth, 180, 'row with actions aligns to shared column width');
    assert.equal(demoAfter.length, 1, 'actionless row omits trailing spacer so Focusable spans full card width');
  } finally {
    await engine.unmount();
  }
});
