import test from 'node:test';
import assert from 'node:assert/strict';
import {desktopLibraryCount, desktopLibraryItems} from '../src/shell/desktop-library-fit.ts';

test('desktopLibraryItems treats Live TV as a peer library item after entitled libraries', () => {
  const libraries = [
    {id: 'movies', name: 'Movies', kind: 'movie'},
    {id: 'tv', name: 'TV Shows', kind: 'tv'},
  ] as const;
  assert.deepEqual(desktopLibraryItems(libraries, true, 'Live TV'), [
    {kind: 'library', key: 'library:movies', id: 'movies', name: 'Movies'},
    {kind: 'library', key: 'library:tv', id: 'tv', name: 'TV Shows'},
    {kind: 'live', key: 'live', name: 'Live TV'},
  ]);
  assert.deepEqual(desktopLibraryItems(libraries, false, 'Live TV'), [
    {kind: 'library', key: 'library:movies', id: 'movies', name: 'Movies'},
    {kind: 'library', key: 'library:tv', id: 'tv', name: 'TV Shows'},
  ]);
  assert.deepEqual(desktopLibraryItems([], true, 'Live TV'), [
    {kind: 'live', key: 'live', name: 'Live TV'},
  ]);
});

test('the 1024 multi-library budget reserves Home, More and gaps before showing whole peer library labels', () => {
  const widths = {available: 539, home: 36, more: 55, gap: 16,
    libraries: [44, 59, 39, 37, 73, 79, 79, 79, 79, 79, 79, 79, 79, 79, 79, 43]};
  assert.equal(desktopLibraryCount(widths), 6);
  assert.equal(desktopLibraryCount({...widths, available: 460}), 5);
  assert.equal(desktopLibraryCount({...widths, available: 410}), 4);
  assert.equal(desktopLibraryCount({...widths, available: 800}), 6);
});

test('short peer library lists (including Live TV) that all fit need no More reservation, including an exact fit', () => {
  assert.equal(desktopLibraryCount({available: 134, home: 36, more: 55, gap: 16, libraries: [20, 10, 20]}), 3);
  assert.equal(desktopLibraryCount({available: 36, home: 36, more: 55, gap: 16, libraries: []}), 0);
});

test('an overlong first library moves to More intact instead of truncating Home', () => {
  assert.equal(desktopLibraryCount({available: 539, home: 36, more: 55, gap: 16, libraries: [900, 20, 20, 43]}), 0);
});
