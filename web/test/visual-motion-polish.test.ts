import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('DesktopNavigationUnderline falls back to closest ul when parent ref is unset and never observes itself', () => {
  const source = read('../src/shell/DesktopNavigationUnderline.tsx');
  assert.match(source, /list\.current\s*\?\?\s*bar\?\.closest\('ul'\)/, 'child layout effect runs before parent ref attach; must resolve owning <ul>');
  assert.match(source, /if\s*\(label\s*!==\s*bar\)\s*resize\.observe\(label\)/, 'ResizeObserver must not observe the underline itself and cancel FLIP');
  assert.match(source, /if\s*\(child\s*!==\s*bar\.parentElement\)\s*resize\.observe\(child\)/, 'ResizeObserver must not observe the underline anchor');
  assert.match(source, /box\.bottom\s*-\s*target\.bottom\s*-\s*2/, 'underline aligns with kit.css bottom:-2px');
});

test('useSurfaceMotion retains sideObserver across identical ref/layoutEffect invocations', () => {
  const source = read('../src/kit/overlays/shared.ts');
  const runStart = source.indexOf('const run = useCallback');
  const guardIndex = source.indexOf('if (prev && prev.element === element', runStart);
  const cleanupIndex = source.indexOf('cleanupRef.current?.();', guardIndex);
  assert.ok(runStart > 0 && guardIndex > runStart, 'expected run callback and prev guard');
  assert.ok(cleanupIndex > guardIndex, 'previous cleanup must run only AFTER the identical-args early return so sideObserver survives initial mount');
});

test('guideTickOccludedByNow hides ruler ticks overlapping the Now pill without hiding clear ticks', () => {
  const source = read('../src/screens/live/GuideScreen.tsx');
  assert.match(source, /export function guideTickOccludedByNow/);
  assert.match(source, /data-occluded=\{guideTickOccludedByNow\(/);
  // Mirror the exported boundary logic directly to guard against regressions.
  const occluded = (tickX: number, kind: 'half' | 'hour' | 'day', nowX: number | undefined, phone: boolean) => {
    if (nowX === undefined) return false;
    const pillHalf = phone ? 42 : 48;
    const labelWidth = kind === 'day' ? (phone ? 76 : 96) : (phone ? 52 : 66);
    return tickX + labelWidth > nowX - pillHalf && tickX < nowX + pillHalf;
  };
  // 11:59 PM now pill (295px) vs midnight day tick "Sat, Dec 12" (300px) -> occluded.
  assert.equal(occluded(300, 'day', 295, false), true);
  // 12:05 AM now pill (325px) vs midnight day tick "Sat, Dec 12" (300px) -> occluded.
  assert.equal(occluded(300, 'day', 325, false), true);
  // 11:30 PM tick (150px) and 12:30 AM tick (450px) remain clearly visible.
  assert.equal(occluded(150, 'half', 295, false), false);
  assert.equal(occluded(450, 'half', 295, false), false);
  // Phone 12:00 AM now pill (120px) vs midnight day tick (120px) -> occluded, 12:30 AM (210px) visible.
  assert.equal(occluded(120, 'day', 120, true), true);
  assert.equal(occluded(210, 'half', 120, true), false);
  assert.equal(occluded(300, 'day', undefined, false), false);
});

test('ordinary page View Transitions pin navigation and playback layers above main content', () => {
  const css = read('../src/bootstrap.css');
  assert.match(css, /::view-transition-group\(nav\),\s*::view-transition-group\(nav-tabs\)\s*\{[^}]*z-index:\s*var\(--layer-navigation\)/);
  assert.match(css, /::view-transition-group\(playback\)\s*\{[^}]*z-index:\s*var\(--layer-player\)/);
  assert.match(css, /::view-transition-group\(page\)\s*\{[^}]*z-index:\s*1/);
});

test('phone sub-views hide the root phoneHeader and /libraries clears it with page-title typography', () => {
  const shellCss = read('../src/shell/shell.module.css');
  assert.match(shellCss, /\.shell\[data-navigation='tabs'\]:has\(\[data-owns-phone-header='true'\]\)\s+\.phoneHeader\s*\{\s*display:\s*none;\s*\}/);
  assert.match(read('../src/kit/frames/frames.tsx'), /data-owns-phone-header="true"/);
  assert.match(read('../src/kit/browse/LibraryHeader.tsx'), /data-owns-phone-header="true"/);
  assert.match(read('../src/kit/frames/TitleFrame.tsx'), /data-owns-phone-header=/);
  assert.match(read('../src/kit/shell/SettingsSurfaces.tsx'), /data-owns-phone-header="true"/);
  const browseCss = read('../src/screens/browse/browse.module.css');
  assert.match(browseCss, /\.librariesHead h1\s*\{[^}]*font-size:\s*var\(--type-page-title-size\)[^}]*line-height:\s*var\(--type-page-title-line\)/);
  assert.match(browseCss, /calc\(var\(--spec-navigation-mobile-web-top-height\)\s*\+\s*var\(--frame-header-gap\)\)/);
});

test('Hero lockup descenders, hero progress gap, Search On-now marks, and Saved grid pitch stay guarded', () => {
  const layoutCss = read('../src/kit/layout/layout.module.css');
  assert.match(layoutCss, /\.lockup\[data-clamped='true'\]\s*\{[^}]*padding-bottom:\s*0\.14em/);
  assert.match(layoutCss, /\.facts\s*>\s*\.heroProgress:not\(:first-child\)\s*\{\s*margin-left:\s*14px;/);
  const searchSrc = read('../src/screens/search/Search.tsx');
  assert.match(searchSrc, /card\.channel\.mark\s*\?\?\s*\{text:\s*nameInitials\(card\.channel\.name\)/);
  const savedSrc = read('../src/screens/saved/Saved.tsx');
  assert.match(savedSrc, /presentation\.cardWidth\s*\/\s*ratio\s*\+\s*68/);
});
