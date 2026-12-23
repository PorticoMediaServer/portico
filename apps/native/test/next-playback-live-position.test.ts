import test from 'node:test';
import assert from 'node:assert/strict';
import {playbackHarness} from './helpers/playback-runtime.ts';

const settle = async () => {for (let i = 0; i < 12; i++) await new Promise(done => setImmediate(done));};

test('skips pressed before the engine has caught up add together, and the position shown is where they lead', async () => {
  const f = playbackHarness(), detach = f.runtime.attachSurface({});
  try {
    const fence = await f.play(40);
    assert.equal(f.runtime.getPositionSeconds(), 40);
    await f.runtime.skip(fence, 10);
    assert.equal(f.runtime.getPositionSeconds(), 50, 'the time shown is the target at once, not the old frame');
    await f.runtime.skip(fence, 10); await f.runtime.skip(fence, 10);
    assert.equal(f.runtime.getSnapshot().playback.pendingSeek?.positionSeconds, 70, 'three quick presses move thirty seconds');
    f.emitFact({type: 'progress', position: 41, duration: 180, paused: false});
    assert.equal(f.runtime.getPositionSeconds(), 70, 'a frame from before the seek does not move the time back');
    await f.runtime.skip(fence, -30);
    assert.equal(f.runtime.getPositionSeconds(), 40);
  } finally {detach(); f.runtime.dispose();}
});

test('ordinary progress reaches the time listeners without publishing the whole player again', async () => {
  const f = playbackHarness(), detach = f.runtime.attachSurface({});
  try {
    await f.play(10); f.emitFact({type: 'progress', position: 10.5, duration: 180, paused: false, effectiveRate: 1, supportedRates: [1, 1.5]});
    let published = 0, ticks = 0;
    const off = [f.runtime.subscribe(() => {published++;}), f.runtime.subscribeTime(() => {ticks++;})];
    for (let at = 11; at < 21; at++) f.emitFact({type: 'progress', position: at, duration: 180, paused: false, effectiveRate: 1, supportedRates: [1, 1.5]});
    assert.equal(published, 0); assert.ok(ticks >= 10); assert.equal(f.runtime.getPositionSeconds(), 20);
    f.emitFact({type: 'progress', position: 21, duration: 180, paused: false, effectiveRate: 1.5, supportedRates: [1, 1.5]});
    assert.equal(f.runtime.getSnapshot().effectiveRate, 1.5, 'a progress report that says something new is still published');
    assert.ok(published > 0);
    for (const stop of off) stop();
  } finally {detach(); f.runtime.dispose();}
});

test('the server saying this session changed reads it again; news of another session reads nothing', async () => {
  const f = playbackHarness(), detach = f.runtime.attachSurface({});
  try {
    await f.play(10); await settle();
    const id = f.runtime.getSnapshot().playback.session!.id;
    const before = f.requests.length;
    f.tell('playback.changed', {type: 'playback.changed', resource: {kind: 'session', id: 'somebody-else'}}); await settle();
    assert.equal(f.requests.length, before);
    f.tell('playback.changed', {type: 'playback.changed', resource: {kind: 'session', id}}); await settle();
    assert.ok(f.requests.slice(before).some(value => value.startsWith('GET ') && value.includes(id)));
  } finally {detach(); f.runtime.dispose();}
});
