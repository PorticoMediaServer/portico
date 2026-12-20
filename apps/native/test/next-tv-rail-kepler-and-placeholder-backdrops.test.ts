// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import * as imageMeta from '../../../packages/client-core/src/image-meta';
import * as kitModel from '../../../packages/client-core/src/presentation/kit-model';
import * as kitText from '../../../packages/client-core/src/presentation/kit-model/text';
import * as errors from '../../../packages/client-core/src/presentation/errors';
import {createFabricHookHost, act} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

test('TVRail on Fire TV Vega (kepler) does not paint an opaque solid backgroundColor slab over KeplerRailScrim', () => {
  const railSource = readFileSync(new URL('../src-next/shell/TVRail.tsx', import.meta.url), 'utf8');
  const shellSource = readFileSync(new URL('../src-next/shell/TVShell.tsx', import.meta.url), 'utf8');
  assert.equal(
    railSource.includes("Platform.OS as string) === 'kepler' ? `${theme.colors.ink}"),
    false,
    'TVRail must not override backgroundColor with an opaque slab on kepler',
  );
  assert.match(shellSource, /<KeplerRailScrim ink=\{theme\.colors\.ink\} open=\{true\}\/>/);
});

test('useTitle skips server-generated placeholder artwork for backdrops so Portico default ambient backdrop renders', async () => {
  const {useTitle} = await screenModule(new URL('../src-next/pages/shared/title/useTitle.ts', import.meta.url), {
    react: {...React, default: React},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/image-meta': imageMeta,
    '../../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../../../../../../packages/client-core/src/presentation/kit-model/text': kitText,
    '../../../../../../packages/client-core/src/presentation/errors': errors,
  });

  const makeView = async (entry: any, detailItem?: any) => {
    const controllerSnapshot = {
      retired: false,
      entry,
      detail: {phase: 'ready', data: detailItem ? {item: detailItem, metadata: {genres: [], credits: [], ratings: []}, actions: [], personal: {}} : undefined},
      workspace: {phase: 'idle'},
      place: {tab: 'details', hideWatched: false},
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
        ambient: (path?: string) => path ? {uri: `https://server.test${path}?size=ambient-v2`, cacheKey: `amb:${path}`} : undefined,
        back: () => {},
        navigate: () => {},
        more: () => {},
        reportError: () => {},
      } as any);
    });
    await host.mount();
    await act(() => {});
    try {
      return view;
    } finally {
      await host.unmount();
    }
  };

  // Generated placeholder poster only -> backdrop path/source/foreground stay undefined.
  const placeholderView = await makeView({
    id: 'm-1',
    kind: 'movie',
    libraryId: 'lib-movies',
    title: 'Timecode H264 1080p',
    posterUrl: '/v1/images/fb-movie',
    imageMeta: {poster: {width: 800, height: 1200, generated: true}},
  });
  assert.equal(placeholderView.art.path, undefined);
  assert.equal(placeholderView.art.source, undefined);
  assert.equal(placeholderView.art.foreground, undefined);

  // Real poster (not generated) still works as fallback backdrop when backdrop is absent.
  const realPosterView = await makeView({
    id: 'm-2',
    kind: 'movie',
    libraryId: 'lib-movies',
    title: 'Dune',
    posterUrl: '/v1/images/real-poster',
    imageMeta: {poster: {width: 1000, height: 1500}},
  });
  assert.equal(realPosterView.art.path, '/v1/images/real-poster');
  assert.ok(realPosterView.art.foreground);

  // Real backdrop wins even when poster is a generated placeholder.
  const hybridView = await makeView(
    {
      id: 'm-3',
      kind: 'movie',
      libraryId: 'lib-movies',
      title: 'Hybrid',
      posterUrl: '/v1/images/fb-movie',
      imageMeta: {poster: {width: 800, height: 1200, generated: true}},
    },
    {
      id: 'm-3',
      kind: 'movie',
      libraryId: 'lib-movies',
      title: 'Hybrid',
      backdropUrl: '/v1/images/real-bd',
      posterUrl: '/v1/images/fb-movie',
      imageMeta: {
        backdrop: {width: 1920, height: 1080},
        poster: {width: 800, height: 1200, generated: true},
      },
    },
  );
  assert.equal(hybridView.art.path, '/v1/images/real-bd');
});
