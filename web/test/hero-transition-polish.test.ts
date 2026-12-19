import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

test('bootstrap.css layers hero artwork morph cleanly below hero copy and navigation with reduced-motion fallback', () => {
  const css = read('../src/bootstrap.css');
  // Root backdrop stays static while main route content transitions on `page`.
  assert.match(css, /html\[data-title-artwork-transition\]\s+main\[data-route-content\]\s*\{\s*view-transition-name:\s*page;\s*\}/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-old\(root\),\s*html\[data-title-artwork-transition\]::view-transition-new\(root\)\s*\{\s*animation:\s*none;\s*\}/);
  // Strict z-ordering: root (0) < page (1) < artwork (--layer-content) < copy (--layer-hero-navigation) < nav (--layer-navigation) < playback (--layer-player).
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(\*\)\s*\{[^}]*z-index:\s*var\(--layer-content\)/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(root\)\s*\{[^}]*z-index:\s*0/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(page\)\s*\{[^}]*z-index:\s*1/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(title-hero-copy\),\s*html\[data-title-artwork-transition\]::view-transition-group\(title-hero-top\)\s*\{[^}]*z-index:\s*var\(--layer-hero-navigation\)/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(nav\),\s*html\[data-title-artwork-transition\]::view-transition-group\(nav-tabs\)\s*\{[^}]*z-index:\s*var\(--layer-navigation\)/);
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-group\(playback\)\s*\{[^}]*z-index:\s*var\(--layer-player\)/);
  // Hero copy and lower page content wait until the morphing hero fills its stage so nothing draws over an empty void.
  assert.match(css, /html\[data-title-artwork-transition="forward"\]::view-transition-new\(title-hero-copy\)/);
  assert.match(css, /160ms both/);
  // Artwork snapshots fill their group box cleanly with overflow clipped (no portrait overflow bleed).
  assert.match(css, /html\[data-title-artwork-transition\]::view-transition-image-pair\(\*\)\s*\{\s*overflow:\s*clip;\s*\}/);
  // Reduced-motion rules cover both system and app-level reduced-motion toggles.
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*html\[data-title-artwork-transition\]::view-transition-new\(title-hero-copy\)/);
  assert.match(css, /\[data-reduce-motion="true"\]\[data-title-artwork-transition\]::view-transition-new\(title-hero-copy\)/);
});

test('TitleFrame and TitleHero only attach title-hero-copy during active artwork transitions and respect reduced motion', () => {
  const titleCss = read('../src/kit/frames/title.module.css');
  const detailCss = read('../src/screens/detail/detail.module.css');
  assert.match(titleCss, /:global\(html\[data-title-artwork-transition\]\)\s+\.title:not\(\[data-cover\]\)\s+\.copy\s*\{\s*view-transition-name:\s*title-hero-copy;\s*\}/);
  assert.match(titleCss, /:global\(html\[data-title-artwork-transition\]\)\s+\.title:not\(\[data-cover\]\)\s+\.ident\s*\{\s*view-transition-name:\s*title-hero-copy;\s*\}/);
  assert.match(titleCss, /prefers-reduced-motion:\s*reduce[\s\S]*view-transition-name:\s*none/);
  assert.match(titleCss, /\[data-reduce-motion='true'\][\s\S]*view-transition-name:\s*none/);
  assert.match(detailCss, /:global\(html\[data-title-artwork-transition\]\)\s+\.copy,\s*:global\(html\[data-title-artwork-transition\]\)\s+\.phoneCopy\s*\{\s*view-transition-name:\s*title-hero-copy;\s*\}/);
});

test('detail loading reserves the hero slot height and recommendations panels use panel-shaped loading', () => {
  const skeletonsCss = read('../src/kit/states/skeletons.module.css');
  const detailCss = read('../src/screens/detail/detail.module.css');
  const detailTsx = read('../src/screens/detail/Detail.tsx');
  const showTsx = read('../src/screens/detail/Show.tsx');
  assert.match(skeletonsCss, /\.titlePage\s*\{\s*min-height:\s*var\(--frame-hero-title-height,\s*660px\);\s*\}/);
  assert.match(detailCss, /\.titleLoading\s*\{\s*min-height:\s*100dvh;\s*\}/);
  assert.doesNotMatch(detailTsx, /recommendations\.phase !== 'ready' \? <DetailLoading\s*\/>/);
  assert.doesNotMatch(showTsx, /recommendations\.phase !== 'ready' \? <DetailLoading\s*\/>/);
});

test('hero ambient wash uses downscaled GPU-composited blur instead of full-bleed 90px Gaussian blur', () => {
  const artworkCss = read('../src/kit/artwork/artwork.module.css');
  assert.match(artworkCss, /\.hero \.washLayer,\s*\.title \.washLayer,\s*\.phone \.washLayer\s*\{\s*contain:\s*strict;\s*\}/);
  assert.match(artworkCss, /\.hero \.ambientImage,\s*\.title \.ambientImage,\s*\.phone \.ambientImage\s*\{[^}]*scale\(4\)[^}]*blur\(22px\)/);
});

test('HeroTitleLogo gives wrapped title links a definite block width so logo artwork never collapses to 0px', () => {
  const layoutCss = read('../src/kit/layout/layout.module.css');
  assert.match(layoutCss, /\.titleLogoHeading\s*>\s*:not\(\.titleLogoFrame\)\s*\{\s*display:\s*block;\s*width:\s*min\(440px,\s*100%\);\s*\}/);
  assert.match(layoutCss, /\.titleLogoSlot\[data-align='center'\]\s+\.titleLogoHeading\s*>\s*:not\(\.titleLogoFrame\)\s*\{\s*margin-inline:\s*auto;\s*width:\s*min\(320px,\s*84%\);\s*\}/);
  assert.match(layoutCss, /\.titleLogoHeading\s*>\s*:not\(\.titleLogoFrame\)\s*>\s*\.titleLogoFrame\s*\{\s*width:\s*100%;\s*\}/);
});
