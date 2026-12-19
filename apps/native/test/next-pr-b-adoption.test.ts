// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import * as kitModel from '../../../packages/client-core/src/presentation/kit-model';
import * as kitText from '../../../packages/client-core/src/presentation/kit-model/text';
import * as errors from '../../../packages/client-core/src/presentation/errors';
import {createTheme, textLines} from '../src-next/kit/theme.ts';
import {extractLogoDimensions, fittedLogoSize, smallArtworkUrl} from '../src-next/kit/layout/cinematic.ts';
import {tvFocusHeroCandidate} from '../src-next/kit/home/tv-focus-candidate.ts';
import {createFabricHookHost, act} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node && typeof node === 'object' && 'props' in node
    ? [node, ...nodes(node.props?.children)]
    : [];

test('HeroTitleLogo pins server clearlogos strictly to ?size=small and sizes deterministically from logoDimensions on Frame 0', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const mod = await screenModule(new URL('../src-next/kit/layout/HeroTitleLogo.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {StyleSheet: {create: (s: any) => s}, View: 'View'},
    '../artwork': {Artwork: 'Artwork'},
    '../theme': {useTheme: () => theme, textLines},
    './Lockup': {Lockup: 'Lockup'},
  });

  const hash = 'b'.repeat(64);
  const logo = {
    uri: `https://server.test/v1/images/${hash}?size=large&w=1920&h=480`,
    cacheKey: `scope|${hash}`,
  };
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = mod.HeroTitleLogo({
      title: 'Severance',
      logo,
      logoDimensions: {width: 800, height: 200},
      variant: 'tv',
      maxWidth: 560,
      maxHeight: 120,
    });
  });
  await host.mount();
  await act(() => {});
  try {
    const art = nodes(tree).find(n => n.type === 'Artwork');
    assert.ok(art, 'renders Artwork for clearlogo');
    assert.equal(art.props.source.uri, `https://server.test/v1/images/${hash}?size=small`, 'clearlogo URI strictly requests ?size=small');
    assert.equal(art.props.sized, undefined, 'never sets sized={true} on clearlogo');
    const expected = fittedLogoSize(800, 200, {maxWidth: 560, maxHeight: 120});
    assert.deepEqual({width: art.props.width, height: art.props.height}, expected, 'deterministic Frame 0 fitted box from imageMeta.logo');
    assert.equal(nodes(tree).some(n => n.type === 'Lockup'), false, 'no text Lockup flash while clearlogo loads');
  } finally {
    await host.unmount();
  }
});

test('smallArtworkUrl leaves non-server URIs untouched and canonicalizes /v1/ artwork onto ?size=small', () => {
  const hash = 'c'.repeat(64);
  assert.equal(smallArtworkUrl(`https://server.test/v1/images/${hash}`), `https://server.test/v1/images/${hash}?size=small`);
  assert.equal(smallArtworkUrl(`https://server.test/v1/images/${hash}?size=large&w=1200`), `https://server.test/v1/images/${hash}?size=small`);
  assert.equal(smallArtworkUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
});

test('tvFocusHeroCandidate and useTitle thread imageMeta.logo dimensions onto hero and detail models', async () => {
  const hash = 'd'.repeat(64);
  const entry = {
    id: 'ep-1',
    kind: 'episode' as const,
    libraryId: 'lib-tv',
    title: 'Pilot',
    displayTitle: 'The Bear',
    logoUrl: `/v1/images/${hash}`,
    imageMeta: {logo: {width: 800, height: 260}},
    show: {id: 'show-1', name: 'The Bear'},
  };

  assert.deepEqual(extractLogoDimensions(entry), {width: 800, height: 260});
  const candidate = tvFocusHeroCandidate(
    entry as any,
    {t: defaultI18n.t, locale: 'en-US'} as any,
    undefined,
    path => path ? {uri: `https://server.test${path}`, cacheKey: path} : undefined,
  );
  assert.deepEqual(candidate.logoDimensions, {width: 800, height: 260});

  const {useTitle} = await screenModule(new URL('../src-next/pages/shared/title/useTitle.ts', import.meta.url), {
    react: {...React, default: React},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../../../../../../packages/client-core/src/presentation/kit-model/text': kitText,
    '../../../../../../packages/client-core/src/presentation/errors': errors,
  });

  const controllerSnapshot = {
    retired: false,
    entry,
    detail: {phase: 'ready', data: undefined},
    workspace: {
      phase: 'ready',
      data: {
        show: {
          id: 'show-1',
          libraryId: 'lib-tv',
          title: 'The Bear',
          logoUrl: `/v1/images/${hash}`,
          imageMeta: {logo: {width: 960, height: 240}},
        },
        seasons: [],
        groups: [],
        selected: {seasonId: null},
      },
    },
    place: {tab: 'episodes', hideWatched: false},
  };
  const episodeSnapshot = {phase: 'idle'};
  const controller = {
    open: async () => {},
    subscribe: () => () => {},
    getSnapshot: () => controllerSnapshot,
    episode: {subscribe: () => () => {}, getSnapshot: () => episodeSnapshot},
    tab() {},
    remember() {},
  };

  let view: any;
  const host = createFabricHookHost(() => {
    view = useTitle({
      controller: controller as any,
      text: {t: defaultI18n.t, locale: 'en-US'} as any,
      artwork: (path?: string) => path ? {uri: `https://server.test${path}`, cacheKey: path} : undefined,
      ambient: () => undefined,
      back: () => {},
      navigate: () => {},
      more: () => {},
      reportError: () => {},
    } as any);
  });
  await host.mount();
  await act(() => {});
  try {
    assert.deepEqual(view.logoDimensions, {width: 960, height: 240}, 'workspace show imageMeta.logo flows to TitleView');
  } finally {
    await host.unmount();
  }
});

test('useTVHome wires 250ms focus-dwell Detail prefetch and cancels cleanly during rapid D-pad repeats or rail expansion', async () => {
  const events: Array<{type: 'focus' | 'cancel' | 'dispose'; target?: unknown}> = [];
  const createDetailPrefetch = () => ({
    focus: (target: unknown) => {events.push({type: 'focus', target});},
    cancel: () => {events.push({type: 'cancel'});},
    dispose: () => {events.push({type: 'dispose'});},
  });

  const theme = createTheme({isTV: true, width: 1920});
  const shared = {
    react: {...React, default: React},
    'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}},
    'react-native-reanimated': {
      runOnJS: (fn: any) => fn,
      useAnimatedScrollHandler: () => () => {},
      useSharedValue: (v: any) => ({value: v}),
    },
    '@portico/design': await import('@portico/design'),
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/home-spotlight': await import('../../../packages/client-core/src/presentation/home-spotlight.ts'),
    '../../../../../../packages/client-core/src/presentation/server-text': await import('../../../packages/client-core/src/presentation/server-text.ts'),
    '../../../kit/focus': {
      useFocusRegistry: (() => {
        const reg = {
          subscribe: () => () => {},
          subscribeRegion: () => () => {},
          isRegionActive: () => false,
          capture: () => undefined,
          remembered: () => undefined,
          child: () => undefined,
        };
        return () => reg;
      })(),
    },
    '../../../kit/focus/initial-entry': {createInitialRegionEntry: () => ({request: () => 'ready', finish() {}, stop() {}})},
    '../../../kit/home': {
      homeRowMetrics: () => ({estimate: 320, gap: 24}),
      tvFocusHeroCandidate,
    },
    '../../../kit/layout/FocusAnchor': {
      useFocusAnchor: (() => {
        const anchorObj = {
          offset: {value: 0},
          scrollRef: {current: null},
          scrollStyle: {},
          repeating: false,
          anchor() {},
          move() {},
          stop() {},
        };
        return () => anchorObj;
      })(),
    },
    '../../../kit/layout': {tvFocusHeroSpec: {home: {height: 376}, rowsTopBleed: 24}},
    '../../../kit/states': {skeletonTiming: {delayMs: 300, slowMs: 3000}},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/useMotion': {useMotion: () => ({lite: false, reduce: false})},
    '../../../shell/home-read-log': {noteHomeRead() {}},
    '../../../shell/boot-timing': {logBootMilestone() {}},
    '../../../shell/model': {sameAuthority: () => true},
    '../../../shell/home-paging': {
      NativeHomePaging: class {
        subscribe = () => () => {};
        getSnapshot = () => 0;
        activate = () => () => {};
        present = (row: any) => row;
        state = () => undefined;
        request = async () => {};
      },
    },
    '../../../shell/tv-focus': {
      tvFocusIds: () => ({spotlight: 'spot', rail: 'rail', row: (id: string) => `row:${id}`, entry: (e: any) => e.id, page: (id: string) => `page:${id}`}),
      tvHomeRegionMap: () => ({spotlight: {id: 'spot'}, rows: new Map(), customize: {id: 'cust'}}),
    },
    '../../../screens/destinations/useTVPageBack': {useTVPageBack() {}},
    '../../../screens/home/home-start': {
      homeMixesFocusRow: 'mixes',
      homeSpotlightFocusActions: () => ({offers: {}, order: []}),
      homeStartModel: () => ({actionless: false}),
      resolveTVHomeStart: () => ({kind: 'ready', address: {regionId: 'row:cw', childId: 'show-1'}}),
    },
    '../../../screens/home/home-window': {
      HOME_LITE_INITIAL_ROWS: 2,
      HOME_LITE_OVERSCAN: 1,
      HOME_LITE_REVEAL_DELAY_MS: 60,
      HOME_LITE_REVEAL_STEP: 1,
      homeMountedRows: () => new Set([0]),
      homeVisibleRange: () => [0, 0] as const,
    },
    '../../../screens/home/live-expiry': {liveRereadPlan: () => undefined},
    '../../../screens/home/model': {
      authorizedHome: (doc: any) => doc,
      homePlayTarget: (_row: any, entry: any) => entry,
      homeRowHasContent: (row: any) => row.entries.length > 0,
      pageAtVisibleEnd: () => false,
      platformRows: (doc: any) => doc.rows,
    },
    '../../../screens/home/tv-presentation': {tvHomeRows: (_before: any, incoming: any) => incoming},
    '../../../screens/home/useTvHomeRecovery': {useTvHomeRecovery: () => ({visible: false})},
  };

  const {useTVHome} = await screenModule(new URL('../src-next/pages/shared/home/useTVHome.ts', import.meta.url), shared);

  const authority = {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-1', epoch: 1};
  const showEntry = {id: 'show-1', kind: 'show', libraryId: 'lib-tv', title: 'Severance'};
  const doc = {
    spotlight: [],
    rows: [{id: 'cw', kind: 'continue', title: {text: 'Continue Watching'}, entries: [showEntry]}],
  };
  const homeSnap = {phase: 'ready', document: doc};
  const shellSnap = {authority, libraries: [], selectionActive: false};
  const runtime: any = {
    home: {subscribe: () => () => {}, getSnapshot: () => homeSnap, load: async () => {}, demand() {}},
    getSnapshot: () => shellSnap,
    text: {t: defaultI18n.t, locale: 'en-US'},
    artwork: () => undefined,
    reportError: () => {},
    setHomeWindow() {},
    createDetailPrefetch,
  };

  let railExpanded = false;
  let hookResult: any;
  const host = createFabricHookHost(() => {
    hookResult = useTVHome({runtime, authority: authority as any, active: true, railExpanded});
  });
  await host.mount();
  await act(() => {});
  try {
    assert.deepEqual(events.at(-1), {
      type: 'focus',
      target: {id: 'show-1', kind: 'show', libraryId: 'lib-tv', showId: undefined},
    });

    // Rapid D-pad repeat cancels pending dwell prefetch immediately.
    await act(() => hookResult.setRepeating(true));
    assert.equal(events.at(-1)?.type, 'cancel');

    // Settling resumes dwell prefetch.
    await act(() => hookResult.setRepeating(false));
    assert.equal(events.at(-1)?.type, 'focus');

    // Expanding the rail cancels dwell prefetch.
    railExpanded = true;
    await host.rerender();
    await act(() => {});
    assert.equal(events.at(-1)?.type, 'cancel');
  } finally {
    await host.unmount();
  }
  assert.equal(events.at(-1)?.type, 'dispose');
});
