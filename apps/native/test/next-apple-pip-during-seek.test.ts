import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeExternalPresentation} from '../src-next/platform/playback/runtime-external.ts';

const binding = (generation: number, sessionId = 'session') => ({lease: 'lease', intentId: 3, sessionId, generation, itemId: 'item'});
function view() {
  let published = 0, ready: unknown, session = 'session';
  const external = new NativeExternalPresentation({pictureInPictureControls: true, autoPictureInPicture: () => true, isRetired: () => false, active: () => true, matches: () => true,
    startEpoch: () => 1, lease: () => 'lease', currentSession: () => ({id: session}), subtitles: () => undefined, snapshot: () => ({externalPresentationBinding: ready}),
    subscribe: () => () => {}, publish: () => {published++;}} as any);
  return {external, published: () => published, ready: (value: unknown) => {ready = value;}, session: (id: string) => {session = id;},
    /** The engine's report that this source is the one on the picture, or that none is while it seeks. */
    fact: (named: unknown, held: any) => {external.acceptFact({type: 'progress', binding: held, externalPresentationBinding: named}, held);
      ready = external.acknowledgement();}};
}

test('leaving the app while a seek is landing keeps the picture window that opened', () => {
  const f = view();
  f.fact(binding(7), binding(7));
  assert.deepEqual(f.external.acknowledgement(), binding(7));
  f.fact(null, binding(8));
  assert.ok(!f.external.acknowledgement(), 'no presentation is ready while the seek lands');
  assert.equal(f.external.admitPictureInPicture({lease: 'lease', request: 0, binding: binding(6), state: 'started'}), false, 'an older source is not this picture');
  assert.equal(f.external.admitPictureInPicture({lease: 'lease', request: 0, binding: binding(7), state: 'started'}), true, 'the source that was on screen as the app left');
  assert.ok(f.published() > 0);
  assert.equal(f.external.admitPictureInPicture({lease: 'lease', request: 0, binding: binding(7), state: 'stopped'}), true);
});

test('a window opened for another session is never taken for this one', () => {
  const f = view();
  f.fact(binding(7), binding(7)); f.fact(null, binding(8)); f.session('next');
  assert.equal(f.external.admitPictureInPicture({lease: 'lease', request: 0, binding: binding(7), state: 'started'}), false);
});
