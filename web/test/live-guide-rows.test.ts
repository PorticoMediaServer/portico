import test from 'node:test';
import assert from 'node:assert/strict';
import {createGuideRows} from '../src/screens/live/guide-rows.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer} from './helpers/interaction-harness.mjs';

const channels = [{id: 'one'}, {id: 'two'}];
const programme = (id: string, title = id) => ({id, title, start: 0, end: 60});

test('a guide row that says the same thing stays the same object, so only changed rows are drawn again', () => {
  let titles = ['News', 'Film'], witnesses = 0;
  const rows = createGuideRows(((index: number) => ({channel: channels[index], programs: [programme(String(index), titles[index])], complete: true, failed: false})) as never,
    (() => ({at: ++witnesses})) as never);
  const first = rows(0, 1, 0, 60), again = rows(0, 1, 0, 60);
  assert.equal(again[0], first[0], 'the programmes were read again as new objects that say the same');
  assert.equal(again[1], first[1]);
  titles = ['News', 'Late film'];
  const changed = rows(0, 1, 0, 60);
  assert.equal(changed[0], first[0]);
  assert.notEqual(changed[1], first[1]);
  assert.equal(changed[1]!.witness, first[1]!.witness, 'the same channel keeps its witness');
  assert.equal(witnesses, 2);
  rows(0, 0, 0, 60);
  assert.notEqual(rows(1, 1, 0, 60)[0], changed[1], 'a row that left the screen is not held');
});

test('what is on now is read again just after the first programme ends, and soon when one already has', async () => {
  const {nextProgrammeTurn} = await componentModule(new URL('../src/screens/live/use-live-chrome.ts', import.meta.url), {react: createRenderer().react});
  assert.equal(nextProgrammeTurn([], 0), undefined);
  assert.equal(nextProgrammeTurn([{end: 90_000}, {end: 30_000}], 10_000), 21_000);
  const late = nextProgrammeTurn([{end: 5000}], 10_000);
  assert.ok(late > 0, 'never a loop with no pause');
  assert.ok(nextProgrammeTurn([{end: 1e12}], 0) <= 6 * 60 * 60_000, 'a far end is checked within the day');
});
