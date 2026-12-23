import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import {control, installDom, view} from './dom.ts';

const window = installDom();
after(() => window.close());
const {applyDestinationsProp, focusElement, markGuide, move, setDestinations} = await import('../../src/focus/engine.ts');

const guide = (element: Element, autoFocus = false) => {
  markGuide(element, {closed: false, autoFocus, traps: {}});
  return element;
};
const focusedId = () => document.activeElement?.getAttribute('data-testid');

beforeEach(() => { document.body.innerHTML = ''; });

test('a strip region hands Up to a destination outside it (a tab far off the column)', () => {
  const page = view(document.body);
  control(page, 'tab', {left: 1200, top: 100, width: 160, height: 48});
  const strip = guide(view(page, {left: 0, top: 300, width: 1920, height: 1}), true);
  setDestinations(strip, [document.querySelector('[data-testid="tab"]')]);
  const row = view(page, {left: 0, top: 400, width: 1920, height: 300});
  focusElement(control(row, 'card', {left: 200, top: 400, width: 300, height: 200}));

  assert.equal(move('up'), true);
  assert.equal(focusedId(), 'tab');
});

test('regions whose destinations lead back to each other end at a control instead of going round', () => {
  const page = view(document.body);
  const first = guide(view(page, {left: 0, top: 300, width: 1920, height: 1}), true);
  const second = guide(view(page, {left: 0, top: 0, width: 1920, height: 200}), true);
  setDestinations(first, [second]);
  setDestinations(second, [first]);
  control(second, 'inside-second', {left: 1500, top: 50, width: 100, height: 60});
  focusElement(control(view(page, {left: 0, top: 400, width: 1920, height: 300}), 'card', {left: 200, top: 400, width: 300, height: 200}));

  assert.equal(move('up'), true);
  assert.equal(focusedId(), 'inside-second');
});

test('a region with destinations and no autoFocus still redirects focus that enters it', () => {
  const page = view(document.body);
  const region = guide(view(page, {left: 0, top: 0, width: 1920, height: 300}));
  // Flush with the region's lower edge, so the key reaches this control rather than the region's frame.
  control(region, 'near', {left: 200, top: 150, width: 300, height: 150});
  const wanted = control(region, 'wanted', {left: 1200, top: 150, width: 300, height: 150});
  setDestinations(region, [wanted]);
  focusElement(control(view(page, {left: 0, top: 400, width: 1920, height: 300}), 'below', {left: 200, top: 400, width: 300, height: 200}));

  assert.equal(move('up'), true);
  assert.equal(focusedId(), 'wanted');
});

test('a region without autoFocus or destinations keeps no memory: entry follows the key', () => {
  const page = view(document.body);
  const region = guide(view(page, {left: 0, top: 0, width: 1920, height: 300}));
  const near = control(region, 'near', {left: 200, top: 100, width: 300, height: 150});
  const far = control(region, 'far', {left: 1200, top: 100, width: 300, height: 150});
  focusElement(far);
  focusElement(control(view(page, {left: 0, top: 400, width: 1920, height: 300}), 'below', {left: 200, top: 400, width: 300, height: 200}));

  move('up');
  assert.equal(document.activeElement, near);
});

test('a region with autoFocus returns focus to the control it last held', () => {
  const page = view(document.body);
  const region = guide(view(page, {left: 0, top: 0, width: 1920, height: 300}), true);
  control(region, 'near', {left: 200, top: 100, width: 300, height: 150});
  const far = control(region, 'far', {left: 1200, top: 100, width: 300, height: 150});
  focusElement(far);
  focusElement(control(view(page, {left: 0, top: 400, width: 1920, height: 300}), 'below', {left: 200, top: 400, width: 300, height: 200}));

  move('up');
  assert.equal(document.activeElement, far);
});

test('dropping the destinations prop clears them; the kit\'s own destinations survive commits without it', () => {
  const page = view(document.body);
  const region = guide(view(page, {left: 0, top: 0, width: 1920, height: 300}));
  control(region, 'near', {left: 200, top: 100, width: 300, height: 150});
  const wanted = control(region, 'wanted', {left: 1200, top: 100, width: 300, height: 150});
  const below = control(view(page, {left: 0, top: 400, width: 1920, height: 300}), 'below', {left: 200, top: 400, width: 300, height: 200});
  const enter = () => {focusElement(below); move('up'); return focusedId();};

  let given = applyDestinationsProp(region, [wanted], false);
  assert.equal(given, true);
  assert.equal(enter(), 'wanted');

  given = applyDestinationsProp(region, undefined, given);
  assert.equal(given, false);
  assert.equal(enter(), 'near', 'the prop is gone, so no destination is left behind');

  setDestinations(region, [wanted]);
  given = applyDestinationsProp(region, undefined, given);
  assert.equal(enter(), 'wanted', 'a commit without the prop keeps what the kit set itself');
});
