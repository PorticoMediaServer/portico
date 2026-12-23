import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ReadingAnnotationService} from '@core/reading-annotation-service.ts';
import {selectionToolbarAnchor} from '../../src/screens/read/ReaderAnnotations.tsx';
import {componentModule} from '../../test/helpers/component-harness.mjs';
import {all, createRenderer, one, tick, tree} from '../../test/helpers/interaction-harness.mjs';
import {transformTsx} from '../../test/transform-tsx.mjs';

registerHooks({load(url, context, next) {
  if (url.endsWith('.module.css')) return {format: 'module', source: 'export default new Proxy({}, {get: (_, key) => String(key)});', shortCircuit: true};
  if (url.endsWith('.tsx')) return {format: 'module', source: transformTsx(url), shortCircuit: true};
  return next(url, context);
}});
const {ReaderChrome} = await import('../../src/kit/reader/ReaderChrome.tsx');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('on touch the selection toolbar goes under the words, clear of the system menu and the handles', () => {
  const words = [{x: 100, y: 300, width: 120, height: 20}], phone = {width: 390, height: 844}, bar = {width: 340, height: 110};
  assert.equal(selectionToolbarAnchor(words, phone, bar, undefined, true).top, 320 + 68, 'the menu may stand under them too');
  assert.equal(selectionToolbarAnchor([{...words[0], y: 760}], phone, bar, undefined, true).top, 760 - 110 - 68, 'no room under them, so over');
});

test('the selection toolbar is whole inside what can be seen, wherever the words went', () => {
  const bar = {width: 340, height: 110};
  for (const viewport of [{width: 390, height: 844}, {x: 0, y: 72, width: 844, height: 318}, {x: 40, y: 200, width: 390, height: 300}])
    for (const below of [false, true]) for (const y of [-900, 0, 150, 420, 5000]) for (const x of [-400, 0, 380, 2000]) {
      const at = selectionToolbarAnchor([{x, y, width: 60, height: 20}], viewport, bar, undefined, below), left = viewport.x ?? 0, top = viewport.y ?? 0;
      assert.ok(at.left - 170 >= left && at.left + 170 <= left + viewport.width && at.top >= top && at.top + 110 <= top + viewport.height, JSON.stringify({viewport, below, x, y, at}));
    }
});

/** The toolbar and note editor over the real annotation service, with words selected. */
async function selecting() {
  const h = createRenderer(), sent = [], errors = [];
  let entries = [], revision = 1, cleared = 0;
  const port = {manifest: {sourceId: 'src', revision: 'rev', canAnnotate: true}, signal: new AbortController().signal,
    annotations: async () => ({sourceId: 'src', sourceRevision: 'rev', revision, entries, nextCursor: ''}),
    mutateAnnotation: async change => {sent.push(change); revision++; entries = [...entries, {...change, createdAt: 1, updatedAt: 1}];}};
  const service = new ReadingAnnotationService(port, () => true);
  const words = () => ({text: 'Selected words', location: {format: 'epub', cfi: 'epubcfi(/6/2!/4)', progression: .1}, rects: [{x: 1, y: 1, width: 10, height: 10}]});
  let snapshot = {status: 'ready', sourceId: 'src', sourceRevision: 'rev', toc: [], location: null, selection: words()};
  const controller = {getSnapshot: () => snapshot, subscribe: () => () => {}, clearSelection() {cleared++; snapshot = {...snapshot, selection: null};}};
  const screen = await componentModule(new URL('../../src/screens/read/ReaderAnnotations.tsx', import.meta.url), {react: h.react, '@i18n': {defaultI18n: {t: key => key}},
    '../../kit/controls': {Button: 'Button'}, '../../kit/overlays/Dialog': {Dialog: 'Dialog'}, '../../kit/overlays': {Menu: 'Menu', MenuItem: 'MenuItem'}, '../../kit/reader/ReaderPanel': {}});
  await service.load();
  const view = () => tree(h.render(() => screen.ReaderAnnotationActions({service, snapshot, controller, reportError: error => errors.push(error)})));
  const press = (label, within = view()) => all(within, 'Button').find(node => String(node.props.children) === label).props.onClick();
  view();
  return {h, view, press, sent, errors, cleared: () => cleared, moved: () => {snapshot = {...snapshot, selection: {...words(), rects: [{x: 1, y: 90, width: 10, height: 10}]}};}};
}
const bars = view => view.filter(node => node.props?.role === 'toolbar');

test('a saved highlight lets go of the words, even if the page moved under them while it was saving', async t => {
  const f = await selecting(); t.after(() => f.h.dispose());
  assert.equal(bars(f.view()).length, 1);
  f.press('next.reader.addHighlight'); f.moved(); await tick(); await tick();
  assert.equal(f.sent.length, 1); assert.deepEqual(f.errors, []); assert.equal(f.cleared(), 1); assert.equal(bars(f.view()).length, 0);
});

test('a new note is titled as one, takes the toolbar\'s place, and lets go of the words once saved', async t => {
  const f = await selecting(); t.after(() => f.h.dispose());
  f.press('next.reader.addNote');
  const dialog = one(f.view(), 'Dialog');
  assert.equal(dialog.props.title, 'next.reader.addNote'); assert.ok(dialog.props.initialFocusRef, 'the note is ready to be typed'); assert.equal(bars(f.view()).length, 0);
  one(f.view(), 'textarea').props.onChange({currentTarget: {value: 'A thought'}});
  f.press('next.reader.annotationSave', tree(one(f.view(), 'Dialog').props.footer)); await tick(); await tick();
  assert.equal(f.sent[0].note, 'A thought'); assert.equal(f.cleared(), 1); assert.equal(all(f.view(), 'Dialog').length, 0); assert.equal(bars(f.view()).length, 0);
});

const chrome = {copy: {back: 'Back', previous: 'Previous', next: 'Next', progress: 'Position', showControls: 'Show'}, direction: 'ltr', tapTurnEnabled: true, pageTurnsEnabled: true,
  showPageArrows: false, onBack() {}, onTurn() {}, actions: [], children: null};
test('the bars follow a book\'s own page colours; fixed pages have none to follow', () => {
  assert.match(renderToStaticMarkup(createElement(ReaderChrome, {...chrome, readingTheme: 'sepia'})), /data-reading-theme="sepia"/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ReaderChrome, {...chrome, readingTheme: 'sepia', fixedPage: true})), /data-reading-theme/);
});

test('every word on a Light or Sepia bar has at least 4.5:1 contrast with the page', () => {
  const css = read('../../src/kit/reader/reader.module.css');
  const luminance = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  for (const theme of ['light', 'sepia']) {
    const rules = [...css.matchAll(new RegExp(`\\.reader\\[data-reading-theme="${theme}"\\][^{]*\\{([^}]*)\\}`, 'g'))].map(match => match[1]).join(';');
    const value = name => {const found = new RegExp(`${name}:\\s*(#[0-9a-f]{6})`).exec(rules); assert.ok(found, `${theme} ${name}`); return found[1];};
    const page = luminance(value('--reader-page'));
    for (const name of ['--color-text', '--color-text-secondary', '--color-text-tertiary', '--color-accent-strong', '--reader-running'])
      assert.ok((page + .05) / (luminance(value(name)) + .05) >= 4.5, `${theme} ${name}`);
  }
});

test('no field in the native reader page is small enough for iOS to zoom into', () => {
  const page = read('../index.html');
  assert.match(page, /input,textarea,select\{font-size:max\(16px,1em\)!important;\}/); assert.match(page, /name="viewport" content="[^"]*maximum-scale=1/);
  assert.match(read('../../src/kit/reader/annotations.module.css'), /\.noteField textarea \{[^}]*font-size:16px/);
});
