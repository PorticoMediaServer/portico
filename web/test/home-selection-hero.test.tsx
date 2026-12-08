import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createI18n} from '../../packages/i18n/src/index.ts';
import type {HomeActions, HomeDocument, HomeEntry, HomeRow, HomeSpotlight} from '../../packages/client-core/src/home.ts';
import {
  HERO_HOVER_DEBOUNCE_MS,
  HERO_SCROLL_COOLDOWN_MS,
  SelectionHero,
  backdropLayerRole,
  createHeroSelectionController,
  createInitialBackdropStage,
  promoteBackdropLayer,
  retireBackdropLayer,
  stageBackdropEntry,
  type HeroSelectionTimer,
} from '../src/kit/layout/index.ts';
import {homeFocusCandidate, resolveHomeHeroCandidate, selectInitialHomeHero} from '../src/screens/home/focus-candidate.ts';
import {HomeView} from '../src/screens/home/Home.tsx';

const i18n = createI18n();
const env = {t: i18n.t, locale: 'en-US'};

function makeActions(overrides: Partial<HomeActions> = {}): HomeActions {
  return {
    play: true,
    queue: true,
    playlist: false,
    collection: false,
    myList: true,
    favorite: false,
    watched: true,
    played: false,
    rating: false,
    editMetadata: false,
    refreshMetadata: false,
    delete: false,
    download: false,
    details: true,
    state: {
      watchlisted: false,
      favorite: false,
      watched: false,
      rating: null,
      personalRevision: 1,
      containerRevision: 1,
    },
    selection: {
      play: true,
      queue: true,
      playlist: false,
      collection: false,
      myList: true,
      favorite: false,
      watched: true,
      download: false,
      edit: false,
      refresh: false,
      delete: false,
    },
    ...overrides,
  };
}

function makeEntry(overrides: Partial<HomeEntry> & {id: string; title: string}): HomeEntry {
  return {
    kind: 'movie',
    libraryId: 'movies',
    available: true,
    year: 2023,
    genres: ['Sci-Fi', 'Thriller'],
    duration: 7200,
    overview: 'A cinematic journey across space and time.',
    backdropUrl: `/art/${overrides.id}/backdrop.jpg`,
    posterUrl: `/art/${overrides.id}/poster.jpg`,
    playback: {itemId: `${overrides.id}-file`, startSeconds: 0},
    homeActions: makeActions(),
    ...overrides,
  };
}

function makeRow(overrides: Partial<HomeRow> & {id: string; title: string; entries: readonly HomeEntry[]}): HomeRow {
  return {
    kind: 'titles',
    artworkShape: 'poster',
    endpoint: `/v1/home/rows/${overrides.id}`,
    privacySensitivity: 'none',
    policyState: 'allowed',
    priority: 1,
    required: false,
    hideable: true,
    reorderable: true,
    critical: false,
    cursorCapable: true,
    start: 0,
    limit: 20,
    hasMore: false,
    nextCursor: '',
    ...overrides,
  };
}

function makeFakeTimer() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, {at: number; run: () => void}>();
  const timer: HeroSelectionTimer = {
    schedule(run, ms) {
      const id = nextId++;
      tasks.set(id, {at: now + ms, run});
      return id;
    },
    cancel(token) {
      tasks.delete(token as number);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, task] of tasks) {
        if (task.at <= target && task.at < earliestAt) {
          earliestAt = task.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const task = tasks.get(earliestId)!;
      tasks.delete(earliestId);
      now = task.at;
      task.run();
    }
    now = target;
  };
  return {timer, advance, pendingCount: () => tasks.size};
}

test('default hero selects Continue Watching #1 first, falls back to Spotlight #1, then first media row, never blank', () => {
  const showEntry = makeEntry({id: 'show-1', kind: 'show', title: 'Severance', seasonCount: 2});
  const resumeEpisode = makeEntry({
    id: 'ep-204',
    kind: 'episode',
    title: 'Woe’s Hollow',
    show: {id: 'show-1', name: 'Severance'},
    seasonNumber: 2,
    episodeNumber: 4,
    duration: 3000,
    progressSeconds: 1200,
    playback: {itemId: 'ep-204-file', startSeconds: 1200},
  });
  const continueRow = makeRow({
    id: 'continue',
    kind: 'continue',
    title: 'Continue Watching',
    artworkShape: 'landscape',
    entries: [showEntry],
    resumes: [{entryId: showEntry.id, target: resumeEpisode}],
  });
  const spotlightEntry = makeEntry({id: 'spot-1', title: 'Dune: Part Two'});
  const spotlight: HomeSpotlight = {
    entry: spotlightEntry,
    reason: {kind: 'featured', text: {code: 'next.home.reason.recommended', fallback: 'Recommended for you'}},
  };
  const recentEntry = makeEntry({id: 'recent-1', title: 'Arrival'});
  const recentRow = makeRow({id: 'recent', title: 'New on your server', entries: [recentEntry]});

  // 1. Continue Watching #1 wins over spotlight #1
  const fromContinue = selectInitialHomeHero({rows: [continueRow, recentRow], spotlight: [spotlight]}, [continueRow, recentRow], env, i18n);
  assert.ok(fromContinue);
  assert.equal(fromContinue.id, 'show-1');
  assert.equal(fromContinue.row, continueRow);
  assert.equal(fromContinue.target, resumeEpisode);
  assert.equal(fromContinue.primary?.label.key, 'next.home.resumeEpisode');
  assert.deepEqual(fromContinue.primary?.label.params, {season: 2, episode: 4});
  assert.equal(i18n.t(fromContinue.primary!.label.key, fromContinue.primary!.label.params), 'Resume S2 E4');
  assert.equal(fromContinue.progress, 0.4);
  assert.ok(fromContinue.remaining);

  // 2. Without Continue Watching, Spotlight #1 wins over other rows
  const fromSpotlight = selectInitialHomeHero({rows: [recentRow], spotlight: [spotlight]}, [recentRow], env, i18n);
  assert.ok(fromSpotlight);
  assert.equal(fromSpotlight.id, 'spot-1');
  assert.equal(fromSpotlight.spotlight, spotlight);
  assert.equal(fromSpotlight.reason, 'Recommended for you');

  // 3. Without Continue Watching or Spotlight, first available media row item wins (never blank!)
  const fromRow = selectInitialHomeHero({rows: [recentRow], spotlight: []}, [recentRow], env, i18n);
  assert.ok(fromRow);
  assert.equal(fromRow.id, 'recent-1');
  assert.equal(fromRow.row, recentRow);
  assert.equal(fromRow.primary?.label.key, 'next.home.play');

  // 4. Empty document yields undefined
  assert.equal(selectInitialHomeHero({rows: [], spotlight: []}, [], env, i18n), undefined);
});

test('homeFocusCandidate projects row items and resolveHomeHeroCandidate refreshes watchlisted state in-place', () => {
  const rowEntry = makeEntry({id: 'movie-42', title: 'Interstellar', homeActions: makeActions()});
  const row = makeRow({id: 'recent', title: 'New on your server', entries: [rowEntry]});
  const initial = homeFocusCandidate(rowEntry, env, {row, i18n});
  assert.equal(initial.id, 'movie-42');
  assert.equal(initial.row, row);
  assert.equal(initial.reason, 'New on your server');
  assert.ok(initial.facts && initial.facts.length > 0);
  assert.equal(initial.entry.homeActions?.state.watchlisted, false);

  // After toggling My List and revalidating Home, the refreshed document updates the retained candidate
  const refreshedEntry = makeEntry({
    id: 'movie-42',
    title: 'Interstellar',
    watchlisted: true,
    homeActions: makeActions({state: {...makeActions().state, watchlisted: true}}),
  });
  const refreshedRow = makeRow({id: 'recent', title: 'New on your server', entries: [refreshedEntry]});
  const resolved = resolveHomeHeroCandidate({rows: [refreshedRow], spotlight: []}, [refreshedRow], {rowId: 'recent', entryId: 'movie-42'}, env, i18n);
  assert.ok(resolved);
  assert.equal(resolved.id, 'movie-42');
  assert.equal(resolved.entry.homeActions?.state.watchlisted, true);

  // If the retained item disappears from Home, fall back cleanly to default hero
  const fallbackEntry = makeEntry({id: 'movie-99', title: 'Blade Runner 2049'});
  const fallbackRow = makeRow({id: 'recent', title: 'New on your server', entries: [fallbackEntry]});
  const fallback = resolveHomeHeroCandidate({rows: [fallbackRow], spotlight: []}, [fallbackRow], {rowId: 'recent', entryId: 'movie-42'}, env, i18n);
  assert.equal(fallback?.id, 'movie-99');
});

test('mouse hover settle debounce (220-250ms) cancels early leaves and never strobes across fast sweeps', () => {
  assert.ok(HERO_HOVER_DEBOUNCE_MS >= 220 && HERO_HOVER_DEBOUNCE_MS <= 250);
  const {timer, advance} = makeFakeTimer();
  const commits: Array<string | undefined> = [];
  const controller = createHeroSelectionController<{id: string}>({
    getKey: item => item.id,
    onChange: item => commits.push(item?.id),
    timer,
  });

  // Sweeping across 3 cards faster than debounce never commits
  controller.hoverEnter({id: 'a'});
  advance(100);
  controller.hoverLeave('a');
  controller.hoverEnter({id: 'b'});
  advance(120);
  controller.hoverLeave('b');
  controller.hoverEnter({id: 'c'});
  advance(HERO_HOVER_DEBOUNCE_MS - 1);
  assert.deepEqual(commits, []);

  // Early leave before settle cancels cleanly
  controller.hoverLeave('c');
  advance(500);
  assert.deepEqual(commits, []);
  assert.equal(controller.getSelected(), undefined);

  // Dwelling for full debounce commits once
  controller.hoverEnter({id: 'd'});
  advance(HERO_HOVER_DEBOUNCE_MS);
  assert.deepEqual(commits, ['d']);
  assert.equal(controller.getSelected()?.id, 'd');

  controller.dispose();
});

test('sticky retention keeps settled title when pointer leaves to hero buttons, nav, or empty space', () => {
  const {timer, advance} = makeFakeTimer();
  const commits: Array<string | undefined> = [];
  const controller = createHeroSelectionController<{id: string}>({
    getKey: item => item.id,
    onChange: item => commits.push(item?.id),
    timer,
  });

  controller.hoverEnter({id: 'settled-movie'});
  advance(HERO_HOVER_DEBOUNCE_MS);
  assert.equal(controller.getSelected()?.id, 'settled-movie');

  // Pointer moves off card into empty space / up to hero Play / My List / Details / top nav
  controller.hoverLeave('settled-movie');
  advance(1000);
  assert.equal(controller.getSelected()?.id, 'settled-movie');
  assert.deepEqual(commits, ['settled-movie']);

  // Resetting authority/profile clears retained selection cleanly
  controller.setResetKey('profile-2');
  assert.equal(controller.getSelected(), undefined);
  assert.deepEqual(commits, ['settled-movie', undefined]);

  controller.dispose();
});

test('scroll suppression cancels pending hover during cooldown and off-screen pause suppresses updates', () => {
  const {timer, advance} = makeFakeTimer();
  const commits: Array<string | undefined> = [];
  const controller = createHeroSelectionController<{id: string}>({
    getKey: item => item.id,
    onChange: item => commits.push(item?.id),
    timer,
  });

  // Start hovering, then scroll before settle -> pending hover cancelled
  controller.hoverEnter({id: 'a'});
  advance(150);
  controller.noteScroll();
  assert.equal(controller.hasPendingHover(), false);
  assert.equal(controller.isScrolling(), true);

  // Cards passing under stationary mouse during scroll cooldown are ignored
  controller.hoverEnter({id: 'b'});
  advance(HERO_SCROLL_COOLDOWN_MS - 10);
  assert.equal(controller.hasPendingHover(), false);
  assert.deepEqual(commits, []);

  // After scroll cooldown expires, deliberate hover settles normally
  advance(20);
  assert.equal(controller.isScrolling(), false);
  controller.hoverEnter({id: 'c'});
  advance(HERO_HOVER_DEBOUNCE_MS);
  assert.deepEqual(commits, ['c']);

  // Hero scrolled off-screen: pending hovers cancelled and new hover/focus updates ignored while keeping settled title
  controller.hoverEnter({id: 'd'});
  controller.setVisible(false);
  assert.equal(controller.hasPendingHover(), false);
  controller.hoverEnter({id: 'e'});
  controller.focus({id: 'f'});
  advance(500);
  assert.deepEqual(commits, ['c']);
  assert.equal(controller.getSelected()?.id, 'c');

  // Back in view: keyboard focus updates cleanly
  controller.setVisible(true);
  controller.focus({id: 'g'});
  assert.deepEqual(commits, ['c', 'g']);

  // Non-interactive (phone < 600px / touch) disables linking and resets to default
  controller.setInteractive(false);
  assert.equal(controller.getSelected(), undefined);
  controller.hoverEnter({id: 'h'});
  controller.focus({id: 'h'});
  advance(500);
  assert.equal(controller.getSelected(), undefined);

  controller.dispose();
});

test('2-layer staged decoded backdrop crossfade keeps outgoing shown until incoming decodes and retires cleanly', () => {
  type Item = {id: string; title: string};
  const a: Item = {id: 'a', title: 'Alpha'};
  const b: Item = {id: 'b', title: 'Beta'};
  const c: Item = {id: 'c', title: 'Gamma'};

  // 1. Initial mount promotes immediately (never blank first frame)
  let stage = stageBackdropEntry(createInitialBackdropStage<Item>(), a);
  assert.equal(stage.layers.length, 1);
  assert.equal(stage.shownGeneration, 1);
  assert.equal(stage.pendingGeneration, undefined);
  assert.equal(backdropLayerRole(stage, stage.layers[0]!), 'base');

  // 2. Switching to B mounts B as incoming (opacity 0) above A (base, opacity 1)
  stage = stageBackdropEntry(stage, b);
  assert.equal(stage.layers.length, 2);
  assert.equal(stage.shownGeneration, 1);
  assert.equal(stage.pendingGeneration, 2);
  assert.equal(backdropLayerRole(stage, stage.layers[0]!), 'base');
  assert.equal(backdropLayerRole(stage, stage.layers[1]!), 'incoming');

  // 3. Rapidly switching to C before B decodes replaces pending B with C, keeping A at base (max 2 layers)
  stage = stageBackdropEntry(stage, c);
  assert.equal(stage.layers.length, 2);
  assert.deepEqual(stage.layers.map(l => l.entry.id), ['a', 'c']);
  assert.equal(stage.shownGeneration, 1);
  assert.equal(stage.pendingGeneration, 3);

  // Stale ready for obsolete B (gen 2) is ignored
  assert.equal(promoteBackdropLayer(stage, 2), stage);

  // 4. Reverting back to A while C is still pending drops C cleanly
  const reverted = stageBackdropEntry(stage, a);
  assert.equal(reverted.layers.length, 1);
  assert.equal(reverted.layers[0]!.entry.id, 'a');
  assert.equal(reverted.pendingGeneration, undefined);

  // 5. Decoding C promotes C to revealed (opacity 0 -> 1) while A stays base underneath
  stage = promoteBackdropLayer(stage, 3);
  assert.equal(stage.layers.length, 2);
  assert.equal(stage.shownGeneration, 3);
  assert.equal(stage.pendingGeneration, undefined);
  assert.equal(stage.retiringGeneration, 1);
  assert.equal(backdropLayerRole(stage, stage.layers[0]!), 'base');
  assert.equal(backdropLayerRole(stage, stage.layers[1]!), 'revealed');

  // 6. Once C's fade completes, outgoing A retires and C becomes base
  stage = retireBackdropLayer(stage, 1);
  assert.equal(stage.layers.length, 1);
  assert.equal(stage.layers[0]!.entry.id, 'c');
  assert.equal(stage.retiringGeneration, undefined);
  assert.equal(backdropLayerRole(stage, stage.layers[0]!), 'base');

  // 7. Same-id metadata refresh (e.g. My List toggle) updates in-place with zero crossfade
  const cUpdated: Item = {id: 'c', title: 'Gamma Updated'};
  const refreshed = stageBackdropEntry(stage, cUpdated);
  assert.equal(refreshed.layers.length, 1);
  assert.equal(refreshed.layers[0]!.generation, 3);
  assert.equal(refreshed.layers[0]!.entry.title, 'Gamma Updated');
  assert.equal(refreshed.pendingGeneration, undefined);
});

test('SelectionHero and HomeView render zero 5-card thumbnail strip, zero timer/drift, and My List for row-only titles', () => {
  const showEntry = makeEntry({id: 'cw-show', kind: 'show', title: 'The Bear', seasonCount: 3});
  const ep = makeEntry({
    id: 'cw-ep',
    kind: 'episode',
    title: 'Forks',
    show: {id: 'cw-show', name: 'The Bear'},
    seasonNumber: 2,
    episodeNumber: 7,
    duration: 2100,
    progressSeconds: 700,
    playback: {itemId: 'cw-ep-file', startSeconds: 700},
  });
  const continueRow = makeRow({
    id: 'continue',
    kind: 'continue',
    title: 'Continue Watching',
    artworkShape: 'landscape',
    entries: [showEntry],
    resumes: [{entryId: showEntry.id, target: ep}],
  });
  const document: HomeDocument = {
    rows: [continueRow],
    // Empty spotlight proves Home Hero works purely from row entries (including My List!)
    spotlight: [],
    layout: {revision: 1, rowOrder: ['continue'], hiddenRowIds: []},
  };

  // Minimal SSR-safe shell width & devicePixelRatio
  const prevDpr = (globalThis as {devicePixelRatio?: number}).devicePixelRatio;
  (globalThis as {devicePixelRatio?: number}).devicePixelRatio = 1;
  try {
    const html = renderToStaticMarkup(createElement(HomeView, {
      service: {
        demand() {},
        subscribe: () => () => {},
        getSnapshot: () => ({phase: 'ready', document, error: null}),
      } as never,
      document,
      nowMs: Date.now(),
      onMore() {},
      refreshLive() {},
      artwork: {foreground: () => undefined, ambient: () => undefined} as never,
      effects: {
        play: async () => {},
        playChannel: async () => {},
        openEntry() {},
        openSeeAll() {},
        openMore() {},
        setMyList: async () => {},
        setEntryMyList: async () => {},
        reportError() {},
      },
      selection: {
        toolbar: null,
        card: () => undefined,
        channel: () => undefined,
        collection: () => undefined,
        registerWindow: () => undefined,
        registerSpotlight: () => undefined,
        moreAvailable: () => false,
        moreExpanded: () => false,
      },
      time: {t: i18n.t, locale: 'en-US', timeZone: 'UTC'},
      reducedMotion: false,
    }));

    // Hero is selection-linked moderate hero with initial Continue Watching #1 rendered immediately
    assert.match(html, /data-mode="selection"/);
    assert.match(html, /data-size="moderate"/);
    assert.match(html, /data-stage="base"/);
    assert.match(html, /The Bear/);
    assert.match(html, /Resume S2 E7/);
    assert.match(html, /My List/);

    // Zero 5-card thumbnail strip, zero carousel role, zero timer, zero Ken Burns drift
    assert.doesNotMatch(html, /role="tablist"/);
    assert.doesNotMatch(html, /role="tab"/);
    assert.doesNotMatch(html, /aria-roledescription="carousel"/);
    assert.doesNotMatch(html, /data-drift="true"/);
    assert.doesNotMatch(html, /class="[^"]*thumbnails[^"]*"/);
    assert.doesNotMatch(html, /class="[^"]*timer[^"]*"/);
  } finally {
    if (prevDpr === undefined) delete (globalThis as {devicePixelRatio?: number}).devicePixelRatio;
    else (globalThis as {devicePixelRatio?: number}).devicePixelRatio = prevDpr;
  }

  // Standalone SelectionHero sanity check
  const standalone = renderToStaticMarkup(createElement(SelectionHero, {
    entry: {id: 'one', title: 'Past Lives', reason: 'New on your server', overview: 'Two childhood friends reconnect.'},
    renderArtwork: () => createElement('div', {'data-test-art': 'one'}),
  }));
  assert.match(standalone, /data-mode="selection"/);
  assert.match(standalone, /data-test-art="one"/);
  assert.match(standalone, /Past Lives/);
  assert.doesNotMatch(standalone, /role="tablist"/);
  assert.doesNotMatch(standalone, /data-drift=/);
});
