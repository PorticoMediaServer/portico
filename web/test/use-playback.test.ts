import test from 'node:test';
import assert from 'node:assert/strict';
import {playingEntry, samePlayingEntry} from '../src/screens/browse/playing-entry.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer} from './helpers/interaction-harness.mjs';

const at = (positionSeconds: number, itemId = 'song') => ({disposed: false, dock: {remote: null}, playback: {phase: 'ready'},
  presentation: {fence: {kind: 'queue', sessionId: 's', generation: 1, entryId: 'e'}, playing: true, finished: false, positionSeconds},
  queueView: {current: {id: 's', generation: 1}, queue: {currentEntryId: 'e'}, items: [{entryId: 'e', itemId, albumId: 'album'}]}});

test('a list that marks the playing title keeps its value while only the clock moves', async t => {
  const h = createRenderer(); t.after(() => h.dispose());
  const {usePlayback} = await componentModule(new URL('../src/platform/playback/use-playback.ts', import.meta.url), {react: h.react});
  let snapshot: unknown = at(1), value: unknown;
  const runtime = {subscribe: () => () => {}, getSnapshot: () => snapshot};
  function List() { value = usePlayback(runtime, playingEntry, samePlayingEntry); return null; }
  const draw = () => {h.render(() => h.react.createElement(List, {})); return value;};
  const first = draw(); assert.deepEqual(first, {albumId: 'album', itemId: 'song'});
  snapshot = at(2); assert.equal(draw(), first);
  snapshot = at(0, 'next'); assert.deepEqual(draw(), {albumId: 'album', itemId: 'next'});
});

test('only this queue\'s own healthy, playing entry marks a title', () => {
  const read = (change: object) => playingEntry({...at(1), ...change} as never);
  assert.ok(read({}));
  assert.equal(read({problem: new Error('stopped')}), undefined);
  assert.equal(read({dock: {remote: {phase: 'playing'}}}), undefined, 'it plays on another device');
  assert.equal(read({presentation: {...at(1).presentation, playing: false}}), undefined);
  assert.equal(read({presentation: {...at(1).presentation, fence: {kind: 'queue', sessionId: 'other', generation: 1, entryId: 'e'}}}), undefined);
});
