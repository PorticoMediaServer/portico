import test from 'node:test';
import assert from 'node:assert/strict';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

// A player page is drawn from an occupant published for structural changes only. Its clock, scrubber and every relative
// step follow the live source, so a skip never starts from the position of the last structural change.
async function fixture() {
  const host = hooks(), listeners = new Set<() => void>();
  let at = 20;
  const source = {getPositionSeconds: () => at, subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};}};
  const {useLivePosition} = await screenModule(new URL('../src-next/kit/dock/live-position.ts', import.meta.url), {
    react: {...host.react, useSyncExternalStore: (_subscribe: unknown, read: () => number) => read()},
    './model': {playbackPosition: (occupant: {playback: {positionSeconds: number}}) => occupant.playback.positionSeconds},
  });
  const occupant = {playback: {positionSeconds: 20}};
  const draw = (live: unknown = source) => host.render(() => useLivePosition(occupant, live ?? undefined)) as {position: number; now: () => number};
  return {draw, move: (seconds: number) => {at = seconds;}};
}

test('the drawn position follows the live source once a second, and at once after a seek back', async () => {
  const f = await fixture();
  assert.equal(f.draw().position, 20);
  f.move(20.9); assert.equal(f.draw().position, 20, 'the same second draws nothing new');
  f.move(21.1); assert.equal(f.draw().position, 21.1);
  f.move(20.95); assert.equal(f.draw().position, 20.95, 'a step back shows at once');
  f.move(95); assert.equal(f.draw().position, 95);
});

test('a relative step starts at the exact position now, not at the drawn one or the last structural one', async () => {
  const f = await fixture(), {now} = f.draw();
  f.move(47.6);
  assert.equal(now(), 47.6, 'skip 10 back lands on 37.6, not on 10');
  const still = f.draw(null);
  assert.equal(still.position, 20); assert.equal(still.now(), 20, 'with no source, the occupant\'s own position');
});
