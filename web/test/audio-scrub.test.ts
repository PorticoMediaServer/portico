import test from 'node:test';
import assert from 'node:assert/strict';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer} from './helpers/interaction-harness.mjs';

async function scrub(t: {after(run: () => void): void; mock: {timers: {enable(options: object): void; tick(ms: number): void}}}) {
  t.mock.timers.enable({apis: ['setTimeout']});
  const h = createRenderer(), seeks: number[] = [], line = {playing: 'one', position: 10};
  const {useAudioScrub} = await componentModule(new URL('../src/screens/watch/use-audio-scrub.ts', import.meta.url), {react: h.react});
  let view: {position: number; input: Record<string, (event: unknown) => void>};
  function Line() { view = useAudioScrub(line.playing, line.position, (seconds: number) => seeks.push(seconds)); return null; }
  const draw = () => {h.render(() => h.react.createElement(Line, {})); return view;};
  const at = (value: number, pointerId = 1) => ({pointerId, currentTarget: {valueAsNumber: value, disabled: false, setPointerCapture() {}}});
  t.after(() => h.dispose()); draw();
  return {draw, at, seeks, line, tick: (ms: number) => t.mock.timers.tick(ms)};
}

test('dragging the line moves its time only, and lets go into one seek', async t => {
  const f = await scrub(t);
  f.draw().input.onPointerDown!(f.at(10));
  for (const seconds of [20, 40, 60]) {f.draw().input.onChange!(f.at(seconds)); assert.equal(f.draw().position, seconds);}
  f.tick(1000);
  assert.deepEqual(f.seeks, []);
  f.draw().input.onPointerUp!(f.at(60));
  assert.deepEqual(f.seeks, [60]);
  assert.equal(f.draw().position, 10, 'the line is the player\'s again');
});

test('a held arrow key is one seek, once it rests', async t => {
  const f = await scrub(t);
  for (const seconds of [15, 20, 25]) {f.draw().input.onChange!(f.at(seconds)); f.tick(100);}
  assert.deepEqual(f.seeks, []); assert.equal(f.draw().position, 25);
  f.tick(250);
  assert.deepEqual(f.seeks, [25]);
});

test('a drag still held when the next track starts never seeks that track', async t => {
  const f = await scrub(t);
  f.draw().input.onPointerDown!(f.at(10)); f.draw().input.onChange!(f.at(50));
  f.line.playing = 'two'; f.line.position = 0;
  assert.equal(f.draw().position, 0);
  f.draw().input.onPointerUp!(f.at(50));
  assert.deepEqual(f.seeks, []);
});

test('a cancelled drag goes back to where it was playing', async t => {
  const f = await scrub(t);
  f.draw().input.onPointerDown!(f.at(10)); f.draw().input.onChange!(f.at(50));
  f.draw().input.onPointerCancel!(f.at(50));
  assert.equal(f.draw().position, 10); assert.deepEqual(f.seeks, []);
});
