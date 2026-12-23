import assert from 'node:assert/strict';
import {test} from 'node:test';
import {choose, distance, inBeam, intersect, revealOffset, unscaled, type Rect} from '../../src/focus/geometry.ts';

const box = (left: number, top: number, width: number, height: number): Rect => ({left, top, right: left + width, bottom: top + height});

test('a key reaches only what lies its way', () => {
  const from = box(100, 100, 100, 100);
  assert.equal(distance(from, box(250, 100, 100, 100), 'right'), 50);
  assert.equal(distance(from, box(250, 100, 100, 100), 'left'), Infinity);
  assert.equal(distance(from, box(100, 300, 100, 100), 'down'), 100);
  assert.equal(distance(from, box(100, 300, 100, 100), 'up'), Infinity);
});

test('sideways distance counts double, so a row keeps its line', () => {
  const from = box(100, 100, 100, 100);
  // Directly right but far, against near but a row lower.
  assert.ok(distance(from, box(400, 100, 100, 100), 'right') < distance(from, box(220, 300, 100, 100), 'right'));
});

test('a candidate overlapping on the axis still counts when its centre lies that way', () => {
  const from = box(100, 100, 100, 100);
  assert.equal(distance(from, box(150, 100, 100, 100), 'right'), 0);
  assert.equal(distance(from, box(60, 100, 100, 100), 'right'), Infinity);
});

test('rectangles that only touch are not in line', () => {
  const card = box(199.6, 576, 214, 433);
  const closedRailItem = box(72, 462, 128, 64);
  assert.equal(inBeam(card, closedRailItem, 'up'), false);
  assert.equal(inBeam(card, box(200, 6, 214, 433), 'up'), true);
  assert.equal(inBeam(box(0, 0, 100, 100), box(150, 99.5, 100, 100), 'right'), false);
  assert.equal(inBeam(box(0, 0, 100, 100), box(150, 50, 100, 100), 'right'), true);
});

test('choose keeps a key inside its region first', () => {
  const from = box(0, 0, 100, 100);
  const found = choose(from, [
    {item: 'outside-near', rect: box(110, 0, 100, 100), inRegion: false},
    {item: 'inside-far', rect: box(400, 0, 100, 100), inRegion: true},
  ], 'right');
  assert.equal(found, 'inside-far');
});

test('outside its region a key reaches only controls in line', () => {
  const from = box(200, 600, 200, 300);
  const found = choose(from, [
    {item: 'rail', rect: box(72, 460, 128, 64), inRegion: false},
    {item: 'above', rect: box(200, 100, 200, 300), inRegion: false},
  ], 'up');
  assert.equal(found, 'above');
  assert.equal(choose(from, [{item: 'rail', rect: box(72, 460, 128, 64), inRegion: false}], 'up'), undefined);
});

test('the earlier of two equal candidates wins', () => {
  const from = box(0, 0, 100, 100);
  const same = box(150, 0, 100, 100);
  assert.equal(choose(from, [{item: 'control', rect: same, inRegion: false}, {item: 'region', rect: same, inRegion: false}], 'right'), 'control');
});

test('a focused control is measured at rest', () => {
  const resting = box(200, 576, 214, 433);
  const cx = 307, cy = 792.5;
  const grown: Rect = {left: cx - 107 * 1.08, right: cx + 107 * 1.08, top: cy - 216.5 * 1.08, bottom: cy + 216.5 * 1.08};
  const measured = unscaled(grown, 1.08, 1.08);
  for (const side of ['left', 'top', 'right', 'bottom'] as const) assert.ok(Math.abs(measured[side] - resting[side]) < 1e-9);
  assert.equal(unscaled(resting, 1, 1), resting);
  assert.equal(unscaled(resting, 0, 1), resting);
});

test('intersect cuts to the clip and answers nothing outside it', () => {
  assert.deepEqual(intersect(box(72, 462, 320, 64), box(0, 0, 200, 1080)), box(72, 462, 128, 64));
  assert.equal(intersect(box(300, 0, 100, 100), box(0, 0, 200, 200)), undefined);
});

test('revealOffset moves as little as it can', () => {
  // Already in view: unchanged.
  assert.equal(revealOffset(0, 1000, 3000, 100, 300), 0);
  // Below the viewport: its far edge comes in, with the margin.
  assert.equal(revealOffset(0, 1000, 3000, 1100, 1300, 24), 324);
  // Above it: its near edge comes in.
  assert.equal(revealOffset(800, 1000, 3000, 100, 300, 24), 76);
  // Never past either end.
  assert.equal(revealOffset(0, 1000, 1200, 1100, 1300, 24), 200);
  assert.equal(revealOffset(500, 1000, 3000, 10, 40, 24), 0);
});
