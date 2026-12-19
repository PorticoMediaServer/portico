import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {hooks, screenModule} from './helpers/screen-harness.mjs';
import {HttpLocalApi} from '../../../packages/client-core/src/http.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {NativeShellFreshness} from '../src-next/shell/freshness.ts';
import {NativeTitleController} from '../src-next/screens/watch/title-controller.ts';
import {NativeSavedDestination, savedProjectionCount} from '../src-next/screens/saved/model.ts';
import {createOverlayStack} from '../src-next/kit/overlays/overlay-stack.ts';
import {legacySavedRequest} from '../../../packages/client-core/test/fixtures/legacy-saved.ts';
import * as playbackInfoProjection from '../../../packages/client-core/src/playback-info-projection.ts';
import * as videoTrackLabels from '../../../packages/client-core/src/video-track-labels.ts';
import * as presentationPlaybackInfo from '../../../packages/client-core/src/presentation/playback-info.ts';

const authority = Object.freeze({serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-1', epoch: 'ep-1', viewerFence: 'vf-1'});
const scope = Object.freeze({serverId: 'srv-1', viewerId: 'local/acc-1/prof-1'});

test('BUG-067: already-mounted Title Detail refreshes Play -> Resume on player exit and playback stop', async () => {
  let positionMs = 0;
  let itemReads = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/v1/items/movie-1') {
      itemReads++;
      return Response.json({
        id: 'movie-1', libraryId: 'lib-1', kind: 'movie', title: 'Test Film', durationMs: 6000000, available: true,
        state: {watched: false, inList: false, favorite: false, positionMs, revision: itemReads},
      });
    }
    if (method === 'DELETE' && url.pathname === '/v1/playback/sessions/sess-1') {
      positionMs = 271500;
      return new Response(null, {status: 204});
    }
    if (method === 'GET' && url.pathname.includes('/recommendations')) return Response.json({rows: []});
    return Response.json({});
  };
  const api = new HttpLocalApi('http://portico.test', 'tok', fetcher);
  const noop = async () => {};
  const freshness = new NativeShellFreshness(
    {home: noop, hasHome: () => false, libraries: noop, preferences: noop, unread: noop, guide: noop, identity: noop},
    {scope, api, screensApi: api, writes: api.onConfirmedWrite},
    {gatherMs: 5, settleMs: 0, contentEveryMs: 0},
  );
  const hostListeners = new Set<() => void>();
  let expanded = false;
  const entry = {id: 'movie-1', kind: 'movie' as const, title: 'Test Film', libraryId: 'lib-1', available: true};
  const controller = new NativeTitleController({
    entry,
    api,
    scope,
    authority,
    current: () => authority,
    subscribeCurrent: () => () => {},
    requestId: async () => 'req-1',
    playback: {start: async () => {}},
    host: () => ({revision: 1}),
    active: () => !expanded,
    subscribeHost: listener => {hostListeners.add(listener); return () => hostListeners.delete(listener);},
  });
  try {
    await controller.open();
    const initial = controller.getSnapshot().detail?.data;
    assert.ok(initial);
    assert.equal(initial.personal.progressSeconds, 0);
    assert.equal(initial.actions.find(a => a.id === 'resume'), undefined, 'starts with Play, not Resume');
    const readsAfterOpen = itemReads;

    // Player opens over the mounted Title Detail page.
    expanded = true;
    for (const listener of [...hostListeners]) listener();
    assert.equal(itemReads, readsAfterOpen, 'covering the page does not refetch');

    // Server commits 271.5s watch progress and player exits back to Title Detail.
    positionMs = 271500;
    expanded = false;
    for (const listener of [...hostListeners]) listener();

    for (let i = 0; i < 40 && (controller.getSnapshot().detail?.data?.personal.progressSeconds ?? 0) === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const refreshed = controller.getSnapshot().detail?.data;
    assert.ok(refreshed);
    assert.equal(refreshed.personal.progressSeconds, 272, 'progress refreshes to committed position (rounded seconds)');
    const resume = refreshed.actions.find(a => a.id === 'resume');
    assert.ok(resume?.enabled, 'CTA refreshes to Resume');
    assert.equal(resume.playback?.startSeconds, 272, 'Resume starts at committed position, not 0:00');
  } finally {
    controller.dispose();
    freshness.dispose();
  }
});

test('BUG-067 Wave 2: Title Detail waits for in-flight playback teardown before refreshing Resume CTA', async () => {
  let positionMs = 0;
  let itemReads = 0;
  const fetcher = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/items/movie-2') {
      itemReads++;
      return Response.json({
        id: 'movie-2', kind: 'movie', title: 'Timecode Remux', libraryId: 'lib-1', durationMs: 180_000, available: true,
        state: {watched: false, inList: false, favorite: false, positionMs, revision: itemReads},
      });
    }
    if (url.pathname.includes('/recommendations')) return Response.json({rows: []});
    return Response.json({});
  };
  const api = new HttpLocalApi('http://portico.test', 'tok', fetcher as typeof fetch);
  const hostListeners = new Set<() => void>();
  let expanded = false;
  let cleanupPending = 0;
  const entry = {id: 'movie-2', kind: 'movie' as const, title: 'Timecode Remux', libraryId: 'lib-1', available: true};
  const controller = new NativeTitleController({
    entry,
    api,
    scope,
    authority,
    current: () => authority,
    subscribeCurrent: () => () => {},
    requestId: async () => 'req-2',
    playback: {start: async () => {}},
    host: () => ({revision: 1}),
    active: () => !expanded,
    settling: () => cleanupPending > 0,
    subscribeHost: listener => {hostListeners.add(listener); return () => hostListeners.delete(listener);},
  });
  try {
    await controller.open();
    assert.equal(controller.getSnapshot().detail?.data?.actions.find(a => a.id === 'resume'), undefined);
    const readsAfterOpen = itemReads;

    // Player opens, then exits while DELETE /v1/playback/sessions/{id} is still in flight.
    expanded = true;
    for (const listener of [...hostListeners]) listener();
    expanded = false;
    cleanupPending = 1;
    for (const listener of [...hostListeners]) listener();
    assert.equal(itemReads, readsAfterOpen, 'defers refresh while session teardown is still committing progress');

    // Teardown finishes on server (committing 138s) and cleanupPending drops to 0.
    positionMs = 138_000;
    cleanupPending = 0;
    for (const listener of [...hostListeners]) listener();
    for (let i = 0; i < 40 && (controller.getSnapshot().detail?.data?.personal.progressSeconds ?? 0) === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const refreshed = controller.getSnapshot().detail?.data;
    assert.equal(refreshed?.personal.progressSeconds, 138);
    assert.equal(refreshed?.actions.find(a => a.id === 'resume')?.playback?.startSeconds, 138);
  } finally {
    controller.dispose();
  }
});

test('BUG-069: Saved My List refreshes immediately when another screen removes or adds a title in My List', async () => {
  let myListCount = 1;
  const legacy = legacySavedRequest((async (path: string) => {
    const url = new URL(path, 'https://test.invalid');
    if (url.pathname.endsWith('/saved/summary')) {
      return {
        serverId: scope.serverId, viewerFence: 'summary-fence', revision: {catalog: 1, viewer: myListCount + 1},
        myList: {posters: myListCount, squares: 0}, favorites: {posters: 0, squares: 0}, playlists: 0, collections: 0, savedViews: 0,
      };
    }
    if (url.pathname === '/v1/preferences') return {effective: {pins: []}};
    const view = url.searchParams.get('view') ?? 'watchlist';
    return {
      scope: {serverId: scope.serverId, libraryId: '', libraryKind: 'mixed', view, entityId: '', viewerFence: 'saved-fence'},
      revision: {catalog: 1, viewer: myListCount + 1}, heading: {key: 'saved.title', fallback: ''},
      navigation: [{id: view, labelKey: 'saved.title', view}],
      query: {sort: 'title', direction: 'asc', category: 'all', q: '', limit: 40, searchMode: 'none'},
      sorts: [], filters: [], shapeCounts: {posters: myListCount, squares: 0},
      sections: [{id: 'items', type: 'grid', heading: {key: 'saved.title', fallback: ''}, entries: [], totalCount: myListCount, nextCursor: ''}],
    };
  }) as never);

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    if (method === 'PUT' && url.pathname === '/v1/items/movie-1/personal-state') {
      myListCount = 0;
      return Response.json({
        itemId: 'movie-1', libraryId: 'lib-1', operationId: 'op-1', receiptLifetimeMs: 60000, serverId: scope.serverId, viewerFence: 'f',
        personal: {conflicts: [], favorite: false, lastPlayedAt: '', progressMs: 0, rating: null, revision: 2, status: 'unwatched', watched: false, watchlisted: false},
        current: {conflicts: [], favorite: false, lastPlayedAt: '', progressMs: 0, rating: null, revision: 2, status: 'unwatched', watched: false, watchlisted: false},
      });
    }
    const body = await legacy(url.pathname + url.search, method, undefined, init?.signal ?? undefined);
    return Response.json(body);
  };

  const api = new HttpLocalApi('http://portico.test', 'tok', fetcher);
  const noop = async () => {};
  const freshness = new NativeShellFreshness(
    {home: noop, hasHome: () => false, libraries: noop, preferences: noop, unread: noop, guide: noop, identity: noop},
    {scope, api, screensApi: api, writes: api.onConfirmedWrite},
    {gatherMs: 5, settleMs: 0, contentEveryMs: 0},
  );
  const hub = new NativeSavedDestination({api, scope, requestId: async () => 'op-1', current: () => true});
  try {
    await hub.load();
    assert.equal(savedProjectionCount(hub.getSnapshot().myList), 1);

    // Another screen toggles My List off via the shared viewer API.
    await api.request('/v1/items/movie-1/personal-state', 'PUT', {inList: false});

    for (let i = 0; i < 40 && savedProjectionCount(hub.getSnapshot().myList) !== 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(savedProjectionCount(hub.getSnapshot().myList), 0, 'Saved My List updates without manual pull-to-refresh');
    assert.equal(hub.getSnapshot().summary?.myList.posters, 0);
  } finally {
    hub.dispose();
    freshness.dispose();
  }
});

test('BUG-070: covered SettingsSheet yields hardware Back to OwnerDashboard pushed over it, then resumes handling Back on return', async () => {
  // 1) Overlay stack ignores inert overlays (covered by a pushed route) and targets active ones.
  const stack = createOverlayStack();
  const events: string[] = [];
  let settingsInteractive = true;
  const settingsId = {};
  const removeSettings = stack.register(settingsId, reason => events.push(`settings:${reason}`), () => settingsInteractive);
  assert.equal(stack.isTop(settingsId), true);

  // Dashboard pushes on top of Settings in TouchStacks -> Settings becomes inert.
  settingsInteractive = false;
  assert.equal(stack.isTop(settingsId), false, 'covered Settings overlay is no longer top active overlay');
  assert.equal(stack.dismiss('back'), false, 'dismissing skips covered Settings overlay');
  assert.deepEqual(events, []);

  // Dashboard pops -> Settings becomes top/interactive again.
  settingsInteractive = true;
  assert.equal(stack.isTop(settingsId), true);
  assert.equal(stack.dismiss('back'), true);
  assert.deepEqual(events, ['settings:back']);
  removeSettings();

  // 2) TouchStacks marks non-top modal screens (Settings under OwnerDashboard) inert via OverlayPaintProvider.
  const h = hooks();
  const react = {...h.react, useLayoutEffect: () => {}, Fragment: 'Fragment'};
  const paintModes: Record<string, boolean> = {};
  const module = await screenModule(new URL('../src-next/shell/TouchStacks.tsx', import.meta.url), {
    react: {...react, default: react},
    'react-native': {Platform: {OS: 'android'}, StyleSheet: {absoluteFill: {}}, View: 'View'},
    'react-native-reanimated': {default: {View: 'Animated.View'}, Easing: {linear: () => 0}, ReduceMotion: {Never: 'never'},
      useSharedValue: (value: number) => ({value}), useAnimatedStyle: () => ({}), withTiming: (value: number) => value},
    'react-native-screens': {ScreenStack: 'ScreenStack', ScreenStackItem: 'ScreenStackItem'},
    '../kit/navigation/stack-slot': {NativeStackSlotOutlet: 'Outlet'},
    '../kit/overlays/OverlayPaintContext': {
      useOverlayPaintMode: () => ({visible: true, interactive: true, root: true}),
      OverlayPaintProvider: ({mode, children}: {mode: {interactive: boolean}; children: unknown}) => ({type: 'OverlayPaintProvider', props: {mode, children}}),
    },
    './routes': {isModalRoot: (route: {kind: string; destination?: {kind: string}}) => route.kind === 'shell' && route.destination?.kind === 'settings'},
    '../kit/artwork': {StandardBackdrop: 'StandardBackdrop'},
  });
  const presentations = [
    {route: {kind: 'shell', destination: {kind: 'home'}}, occurrence: 'home', destination: {kind: 'home'}},
    {route: {kind: 'shell', destination: {kind: 'settings'}}, occurrence: 'settings', destination: {kind: 'settings'}},
    {route: {kind: 'server-dashboard'}, occurrence: 'dashboard', destination: {kind: 'settings'}},
  ];
  const port = {
    subscribe: () => () => {},
    getSnapshot: () => ({active: 'home', stacks: [{tab: 'home', presentations}]}),
    renderRoute: () => 'Dashboard',
    commitNativePop: () => true,
    selectTab() {},
    reselectTab() {},
  };
  const expand = (node: any): any => Array.isArray(node) ? node.map(expand) : node && typeof node === 'object' && 'props' in node
    ? typeof node.type === 'function' ? expand(node.type(node.props)) : {...node, props: {...node.props, children: expand(node.props.children)}} : node;
  const tree = h.render(() => expand(module.TouchStacks({port, slots: {}, tier: 'full', background: '#071018', renderShell: () => 'Shell'})));
  const walk = (node: any) => {
    if (Array.isArray(node)) {node.forEach(walk); return;}
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ScreenStackItem') {
      const children = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
      const provider = children.find((child: any) => child?.type === 'OverlayPaintProvider');
      if (provider) paintModes[node.props.screenId] = provider.props.mode.interactive;
    }
    walk(node.props?.children);
  };
  walk(tree);
  assert.equal(paintModes['home:modal:root'], false, 'Settings modal root under OwnerDashboard is non-interactive');
  assert.equal(paintModes['dashboard'], true, 'OwnerDashboard on top of modal stack is interactive');
});

test('BUG-071: both native and web Playback info format fmp4_hls and mpegts_hls human-readably under Repackaged', async () => {
  const {playbackInfoWords: nativePlaybackInfoWords} = await screenModule(new URL('../src-next/kit/player/PlaybackInfoPanel.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {ActivityIndicator: 'ActivityIndicator', Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/player-core/src': {sameFence: () => true},
    '../../../../../packages/client-core/src/video-track-labels': videoTrackLabels,
    '../../../../../packages/client-core/src/presentation/playback-info': presentationPlaybackInfo,
    '../../../../../packages/client-core/src/playback-info-projection': playbackInfoProjection,
    '../controls': {Button: 'Button'},
    '../overlays/TVPanelMotion': {useTVPanelInteractive: () => false},
    './PlaybackInfo': {PlaybackInfoComparison: 'PlaybackInfoComparison'},
    '../theme': {useTheme: () => ({isTV: false, colors: {}, type: {}})},
    '../../screens/watch/playback-info': {lossSentence: () => undefined},
    '../states': {Quiet: 'Quiet'},
  });
  const {playbackInfoWords: webPlaybackInfoWords} = await screenModule(new URL('../../../web/src/screens/watch/info-copy.ts', import.meta.url), {
    react: {...React, default: React},
    '@core/playback-info-projection.ts': playbackInfoProjection,
    '@core/video-track-labels.ts': videoTrackLabels,
  });
  const nativeWords = nativePlaybackInfoWords();
  const webWords = webPlaybackInfoWords(defaultI18n);

  for (const [raw, expectedNative, expectedWeb] of [
    ['fmp4_hls', 'MP4 (HLS)', 'MP4 over HLS'],
    ['mpegts_hls', 'MPEG-TS (HLS)', 'MPEG-TS over HLS'],
    ['matroska', 'MKV', 'MKV'],
  ] as const) {
    const nativeSentence = nativeWords.reason({kind: 'container', container: raw}) ?? '';
    const webSentence = webWords.reason({kind: 'container', container: raw}) ?? '';
    assert.ok(nativeSentence.includes(expectedNative), `native sentence for ${raw}: ${nativeSentence}`);
    assert.ok(webSentence.includes(expectedWeb), `web sentence for ${raw}: ${webSentence}`);
    assert.equal(/fmp4_hls|mpegts_hls/i.test(nativeSentence), false, `native must not leak raw token: ${nativeSentence}`);
    assert.equal(/fmp4_hls|mpegts_hls/i.test(webSentence), false, `web must not leak raw token: ${webSentence}`);
  }
  assert.equal(webWords.reason({kind: 'container'}), defaultI18n.t('next.kit.reason.container'));
});

test('BUG-072(a): Server › People renders singular "1 person" and plural "2 people" / "0 people"', async () => {
  const h = hooks();
  const react = {...h.react, useLayoutEffect: () => {}, Fragment: 'Fragment'};
  let tab: 'people' | 'invitations' = 'people';
  let matchedCount = 1;
  const {ServerPeoplePage} = await screenModule(new URL('../src-next/pages/touch/settings/ServerPeoplePage.tsx', import.meta.url), {
    react: {...react, default: react},
    '../../../../../../packages/i18n/src': {createI18n: () => defaultI18n, defaultI18n},
    '../../../kit/controls': {Button: 'Button', Select: 'Select', Tabs: 'Tabs', TextField: 'TextField'},
    '../../../kit/frames': {PanelBlock: 'PanelBlock', SectionCard: 'SectionCard', SettingsPageFrame: ({panel}: {panel: unknown}) => panel, StateRow: 'StateRow'},
    '../../../kit/overlays': {BottomSheet: 'BottomSheet'},
    '../../../kit/overlays/surface': {OverlayFootRow: 'OverlayFootRow'},
    '../../../kit/settings/SettingsDataList': {SettingsDataList: ({header}: {header: unknown}) => header},
    '../../../kit/settings/SettingsParts': {SettingsHelp: 'SettingsHelp'},
    '../../../kit/shell': {SettingsRow: 'SettingsRow'},
    '../../../kit/states': {StateView: 'StateView'},
    '../../shared/settings/ServerPeopleDetails': {ServerPeopleAdvanced: 'Advanced', ServerInvitationEditor: 'Editor', ServerPersonDetails: 'Details'},
    '../../shared/settings/ServerInvitationReady': {InvitationReadySheet: 'Ready'},
    '../../shared/settings/useServerPeople': {
      invitationState: () => 'Waiting',
      roleLabel: () => 'Owner',
      usePeopleSource: () => ({current: () => true}),
      useServerPeople: () => ({
        state: {tab, busy: false, loading: false, query: {role: 'all', status: 'all', sort: 'person', direction: 'asc'}, invitationStatus: ''},
        loading: false,
        page: {matchedCount, items: []},
        rows: [],
        ownerControls: true,
        search: '',
        setSearch() {},
        searchPeople() {},
        selectTab() {},
        choose() {},
        filterInvitation() {},
        refresh() {},
        invite() {},
        openPerson() {},
        closePerson() {},
        retryPerson() {},
        ask() {},
        close() {},
        confirm: async () => {},
        hasPrevious: false,
        previousPage() {},
        more() {},
        typedName: '',
        changeTypedName() {},
      }),
    },
  });
  const expand = (node: any): any => Array.isArray(node) ? node.map(expand) : node && typeof node === 'object' && 'props' in node
    ? typeof node.type === 'function' ? expand(node.type(node.props)) : {...node, props: {...node.props, children: expand(node.props.children)}} : node;
  const helpText = (node: any): string => {
    const out: string[] = [];
    const walk = (value: any) => {
      if (Array.isArray(value)) {value.forEach(walk); return;}
      if (!value || typeof value !== 'object') return;
      if (value.type === 'SettingsHelp') {
        const parts = Array.isArray(value.props.children) ? value.props.children : [value.props.children];
        out.push(parts.filter((part: unknown) => part !== undefined && part !== null && part !== false).join(''));
      }
      walk(value.props?.children);
    };
    walk(node);
    return out.join('');
  };
  const renderCount = (nextTab: 'people' | 'invitations', nextCount: number) => {
    tab = nextTab; matchedCount = nextCount;
    const tree = h.render(() => expand(ServerPeoplePage({
      ports: {context: {authority: () => ({accountId: 'acc-1'}), serverName: 'Test', account: {account: {}}}} as never,
      runtime: {text: {t: defaultI18n.t}} as never,
    })));
    return helpText(tree);
  };
  assert.equal(renderCount('people', 1), '1 person');
  assert.equal(renderCount('people', 2), '2 people');
  assert.equal(renderCount('people', 0), '0 people');
  assert.equal(renderCount('invitations', 1), '1 invitation');
  assert.equal(renderCount('invitations', 2), '2 invitations');
});
