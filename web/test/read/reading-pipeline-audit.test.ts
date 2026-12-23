import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '@i18n';
import type {ReadingPreferences} from '@portico/client-core';
import {readingDisplayControls} from '../../src/screens/read/display.ts';
import {readingDisplayCopy} from '../../src/screens/read/display-copy.ts';
import {selectionToolbarAnchor} from '../../src/screens/read/ReaderAnnotations.tsx';
import {readerPagePosition} from '../../src/screens/read/ReaderBook.tsx';

test('readingDisplayCopy and readingDisplayControls expose the in-book Hyphenation toggle', () => {
  const overrides: Partial<ReadingPreferences>[] = [];
  const preferences: ReadingPreferences = {
    theme: 'dark', font: 'literata', textSize: 4, lineSpacing: 'normal', margins: 'normal',
    alignment: 'justified', layout: 'pages', twoPages: true, hyphenation: true, tapToTurn: true,
    highlightColour: 'yellow', comicFit: 'auto', comicDirection: 'file', pdfView: 'automatic', firstPageAlone: true,
  };
  const controller = {
    getSnapshot: () => ({status: 'ready', sourceId: 's1', sourceRevision: 'r1', preferences}),
    setOverride: async (patch: Partial<ReadingPreferences>) => {overrides.push(patch);},
  };
  const copy = readingDisplayCopy(defaultI18n, 'desktop', 7);
  assert.ok(copy.hyphenation);
  const props = readingDisplayControls({
    controller: controller as never,
    authority: {isCurrent: () => true, subscribe: () => () => {}},
    copy,
    scale: {min: 1, max: 7, step: 1},
    reportError: () => {},
  });
  const row = props.rows.find(entry => entry.id === 'hyphenation');
  assert.ok(row, 'expected hyphenation row in display controls');
  assert.equal(row!.value, 'on');
  row!.onChange('off');
  assert.deepEqual(overrides, [{hyphenation: false}]);
});

test('selectionToolbarAnchor positions toolbar above selection when space allows and clamps to viewport', () => {
  // Room above selection -> places toolbar above minY.
  const above = selectionToolbarAnchor([{x: 160, y: 240, width: 100, height: 22}], {width: 390, height: 844}, {width: 240, height: 48});
  assert.ok(above);
  assert.equal(above!.left, 210);
  assert.equal(above!.top, 240 - 48 - 10);

  // Near top of viewport -> flips below selection.
  const below = selectionToolbarAnchor([{x: 160, y: 20, width: 100, height: 22}], {width: 390, height: 844}, {width: 240, height: 48});
  assert.ok(below);
  assert.equal(below!.top, 20 + 22 + 10);

  // Near left edge -> clamps horizontally inside margin + halfWidth.
  const clamped = selectionToolbarAnchor([{x: 5, y: 300, width: 10, height: 20}], {width: 390, height: 844}, {width: 240, height: 48});
  assert.ok(clamped);
  assert.equal(clamped!.left, 12 + 120);

  // Under a finger the system's own menu may stand on either side of the words: the toolbar leaves room for it there.
  const touch = (y: number) => selectionToolbarAnchor([{x: 160, y, width: 100, height: 22}], {width: 390, height: 844}, {width: 240, height: 48}, undefined, true)!.top;
  assert.ok(touch(240) - (240 + 22) >= 60, 'below the words, past a menu under them');
  assert.ok(700 - (touch(700) + 48) >= 60, 'above the last words of a page, past a menu over them');

  // Empty rects -> falls back cleanly.
  assert.equal(selectionToolbarAnchor([], {width: 390, height: 844}), undefined);
});

test('the page position names both pages of a spread, by the document\'s own labels where it has them', () => {
  const place = {format: 'pdf' as const, page: 12, progression: .04};
  assert.equal(readerPagePosition(place, 320), 'Page 13 of 320');
  assert.equal(readerPagePosition({...place, spread: [11, 12]}, 320), 'Page 12–13 of 320');
  assert.equal(readerPagePosition({...place, pageLabel: 'xiii', spread: [11, 12], spreadLabels: ['xii', 'xiii']}, 320), 'Page xii–xiii of 320');
});
