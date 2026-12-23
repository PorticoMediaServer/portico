import test from 'node:test';
import assert from 'node:assert/strict';
import {playbackHarness} from './helpers/playback-runtime.ts';

// Play at the end of a film plays it again from its start: once playback reaches `ended`,
// capabilities.play is offered and toggle(fence) replays the title from 0 through replay().

test('Play at the end of a film is offered and toggle() replays the title from its start', async () => {
  const {runtime, commands, emitFact} = playbackHarness();
  const detachSurface = runtime.attachSurface({});
  try {
    const movie: any = {
      id: 'movie_1',
      libraryId: 'movies',
      kind: 'movie',
      title: 'Test Film',
      available: true,
      durationMs: 180_000,
      progressMs: 0,
      playback: {itemId: 'movie_1', startMs: 0},
    };
    await runtime.start({entry: movie, target: movie.playback, startIntent: 'start-over'});
    // Wait for coordinator lease + initial playback command.
    for (let i = 0; i < 20 && commands.length === 0; i++) await new Promise(r => setImmediate(r));
    const initialCmd = commands.at(-1);
    assert.ok(initialCmd?.binding, 'initial playback command dispatched');
    const initialSessionId = initialCmd.binding.sessionId;

    emitFact({type: 'ready', position: 0, duration: 180, paused: false});
    const pendingSeek = runtime.getSnapshot().playback.pendingSeek;
    if (pendingSeek) emitFact({type: 'seekApplied', seekRevision: pendingSeek.revision, position: pendingSeek.positionSeconds, paused: false});
    const playingSnap = runtime.getSnapshot();
    const fence = playingSnap.fence!;
    assert.ok(fence && fence.kind === 'queue');
    assert.equal(playingSnap.playback.phase, 'ready');
    assert.equal(playingSnap.capabilities.play, false, 'playing title offers Pause, not Play');
    assert.equal(playingSnap.capabilities.pause, true);

    // Pause -> Play is offered; resume restores playing.
    await runtime.toggle(fence);
    assert.equal(runtime.getSnapshot().capabilities.play, true, 'paused title offers Play');
    await runtime.toggle(fence);
    assert.equal(runtime.getSnapshot().capabilities.play, false);

    // Film reaches natural end -> capabilities.play becomes true.
    emitFact({type: 'ended', position: 180, duration: 180, paused: true});
    const endedSnap = runtime.getSnapshot();
    assert.equal(endedSnap.playback.phase, 'ended');
    assert.equal(endedSnap.capabilities.play, true, 'ended film offers Play again');
    assert.equal(endedSnap.capabilities.pause, false);

    // Calling toggle(fence) at the end calls replay(fence) instead of playback.resume(),
    // starting a fresh session from position 0.
    let replayedWith: unknown;
    const originalReplay = runtime.replay;
    runtime.replay = async (targetFence) => {
      replayedWith = targetFence;
      return originalReplay(targetFence);
    };
    const countBefore = commands.length;
    await runtime.toggle(endedSnap.fence!);
    assert.strictEqual(replayedWith, endedSnap.fence, 'toggle() at end delegates to replay(fence)');
    for (let i = 0; i < 20 && commands.length === countBefore; i++) await new Promise(r => setImmediate(r));
    const replayCmd = commands.at(-1);
    assert.ok(replayCmd?.binding, 'replay dispatches a new playback command');
    assert.notEqual(replayCmd.binding.sessionId, initialSessionId, 'replay starts a fresh playback session');
    assert.equal(runtime.getSnapshot().playback.positionSeconds, 0, 'replay starts from 0');
    assert.notEqual(runtime.getSnapshot().playback.phase, 'ended', 'playback leaves ended phase on replay');
  } finally {
    detachSurface();
    runtime.dispose();
  }
});
