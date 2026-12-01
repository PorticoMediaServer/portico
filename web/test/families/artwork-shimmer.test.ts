import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformTsx} from '../transform-tsx.mjs';
import {createArtworkRuntime} from '../../src/kit/artwork/source.ts';

registerHooks({load(url, context, next) {
  if (url.endsWith('.module.css')) return {format: 'module', source: 'export default new Proxy({}, {get: (_, key) => String(key)});', shortCircuit: true};
  if (url.endsWith('.tsx')) return {format: 'module', source: transformTsx(url), shortCircuit: true};
  return next(url, context);
}});

const {Artwork, artworkPlaceholderState} = await import('../../src/kit/artwork/Artwork.tsx');
const {GeneratedCover} = await import('../../src/kit/artwork/GeneratedArt.tsx');
const {CardArtwork, CoverCard, PosterCard} = await import('../../src/kit/cards/MediaCards.tsx');

test('UX-15A Web placeholder state strictly separates loading shimmer from missing/errored fallback', () => {
  assert.equal(artworkPlaceholderState(false, 'empty', false, true), 'fallback');
  assert.equal(artworkPlaceholderState(true, 'loading', false, true), 'shimmer');
  assert.equal(artworkPlaceholderState(true, 'empty', false, true), 'shimmer', 'hidden card with real source stays skeleton, never flashes fallback');
  assert.equal(artworkPlaceholderState(true, 'ready', false, true), 'shimmer', 'uncached decoded image keeps backing until admission CSS fades it out');
  assert.equal(artworkPlaceholderState(true, 'loading', true, true), 'none', 'cached image avoids shimmer flash');
  assert.equal(artworkPlaceholderState(true, 'ready', true, true), 'none', 'cached image avoids shimmer flash');
  assert.equal(artworkPlaceholderState(true, 'error', false, true), 'fallback', 'error reveals fallback artwork');
  assert.equal(artworkPlaceholderState(true, 'error', true, true), 'fallback');
  assert.equal(artworkPlaceholderState(true, 'loading', false, false), 'none', 'shimmer=false renders neither shimmer nor fallback');
  assert.equal(artworkPlaceholderState(true, 'error', false, false), 'fallback');
});

test('Web PosterCard, CoverCard, and CardArtwork show shimmer (NOT fallback) when imageUrl is pending, and fallback when missing', () => {
  const runtime = createArtworkRuntime({scopeKey: 'shimmer-ssr', load: async () => { throw new Error('SSR must not request images'); }, classify: () => ({retryable: false})});
  const source = runtime.source({url: '/v1/images/poster-pending', cacheKey: 'poster-pending'});
  const generated = {title: 'Dune', glyph: 'D', tint: {first: '#2f86bb', second: '#1e5b52'}};
  const fallback = createElement(GeneratedCover, generated);
  const model = {title: 'Dune', caption: []};

  try {
    // Pending PosterCard: shimmer only, NEVER GeneratedCover / artworkFallback.
    const pendingPoster = renderToStaticMarkup(createElement(PosterCard, {model, artwork: source, fallback, onNavigate() {}}));
    assert.match(pendingPoster, /class="artworkShimmer"[^>]*data-artwork-shimmer="animated"/);
    assert.doesNotMatch(pendingPoster, /artworkFallback|generatedCover|data-generated-cover/);

    // Hidden PosterCard with real source: static shimmer (no animation), NEVER fallback.
    const hiddenPoster = renderToStaticMarkup(createElement(PosterCard, {model, artwork: source, visible: false, fallback, onNavigate() {}}));
    assert.match(hiddenPoster, /class="artworkShimmer"[^>]*data-artwork-shimmer="static"/);
    assert.doesNotMatch(hiddenPoster, /artworkFallback|generatedCover|data-generated-cover/);

    // Missing artwork on PosterCard: renders fallback cleanly, NEVER shimmer.
    const missingPoster = renderToStaticMarkup(createElement(PosterCard, {model, artwork: undefined, fallback, onNavigate() {}}));
    assert.match(missingPoster, /class="artworkFallback"/);
    assert.match(missingPoster, /data-generated-cover=""/);
    assert.doesNotMatch(missingPoster, /artworkShimmer/);

    // Pending CoverCard with generated cover fallback: shimmer only while loading.
    const pendingCover = renderToStaticMarkup(createElement(CoverCard, {model, artwork: source, generated, onNavigate() {}}));
    assert.match(pendingCover, /class="artworkShimmer"[^>]*data-artwork-shimmer="animated"/);
    assert.doesNotMatch(pendingCover, /artworkFallback|generatedCover/);

    // Missing CoverCard: renders GeneratedCover fallback, no shimmer.
    const missingCover = renderToStaticMarkup(createElement(CoverCard, {model, artwork: null, generated, onNavigate() {}}));
    assert.match(missingCover, /class="artworkFallback"/);
    assert.match(missingCover, /data-generated-cover=""/);
    assert.doesNotMatch(missingCover, /artworkShimmer/);

    // shimmer=false opt-out on Artwork / CardArtwork: renders neither shimmer nor fallback while pending.
    const optedOut = renderToStaticMarkup(createElement(CardArtwork, {artwork: source, fallback, shimmer: false}));
    assert.doesNotMatch(optedOut, /artworkShimmer|artworkFallback|generatedCover/);

    const directPending = renderToStaticMarkup(createElement(Artwork, {source, alt: 'Dune', fallback}));
    assert.match(directPending, /class="artworkShimmer"[^>]*data-artwork-shimmer="animated"/);
    assert.doesNotMatch(directPending, /artworkFallback|generatedCover/);
  } finally {
    runtime.dispose();
  }
});

test('Web artwork stylesheet uses GPU-composited transform shimmer, stops on admission, and honours reduced motion', () => {
  const css = readFileSync(new URL('../../src/kit/artwork/artwork.module.css', import.meta.url), 'utf8');
  assert.match(css, /\.artworkShimmer\b[^}]*background:\s*var\(--color-raised\)/);
  assert.match(css, /@keyframes\s+artwork-shimmer-sweep[\s\S]*translate3d\(/);
  assert.match(css, /\.artwork:has\(>\s*\.image\[data-artwork-admitted\]\)\s*>\s*\.artworkShimmer\s*\{\s*opacity:\s*0;/);
  assert.match(css, /\.artwork:has\(>\s*\.image\[data-artwork-admitted\]\)\s*>\s*\.artworkShimmer::after\s*\{\s*animation:\s*none;/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.artworkShimmer::after\s*\{[^}]*animation:\s*none/);
  assert.match(css, /:global\(\[data-reduce-motion="true"\]\)\s*\.artworkShimmer::after\s*\{[^}]*animation:\s*none/);
});
