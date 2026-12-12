import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeListeningStatus} from '../src-next/platform/playback/listening-status.ts';
import {nativeMusicSignal} from '../src-next/screens/destinations/music/signal-facts.ts';

test('P1-11: nativeListeningStatus preserves real hardware audioPath facts and nativeMusicSignal consumes them', () => {
  const status = nativeListeningStatus({
    owner: 'owner-1',
    sequence: 4,
    intent: 'playing',
    rate: 1,
    positionSeconds: 12,
    observed: true,
    ready: true,
    seeking: false,
    ended: false,
    terminal: false,
    error: null,
    route: 'usb',
    commandRevision: 1,
    binding: null,
    deadlines: {sleepAtMs: null, passoutAtMs: null},
    audioPath: {
      outputSampleRate: 96000,
      requestedSampleRate: 96000,
      outputChannels: 2,
      sampleRateMatching: 'best_effort',
      sampleRateMatched: true,
      openedSampleRateKnown: true,
    },
  }, key => key);

  assert.deepEqual(status.audioPath, {
    outputSampleRate: 96000,
    requestedSampleRate: 96000,
    outputChannels: 2,
    sampleRateMatching: 'best_effort',
    sampleRateMatched: true,
    openedSampleRateKnown: true,
  });

  const signal = nativeMusicSignal({
    session: {
      presentation: {generation: 1, mode: 'direct'},
      playbackInfo: {
        route: 'direct',
        source: {audio: {codec: 'flac', lossless: true, bitDepth: 24, sampleRate: 96000, channels: 2}},
        delivered: {audio: {codec: 'flac', lossless: true, bitDepth: 24, sampleRate: 96000, channels: 2}},
      },
    } as never,
    playback: {
      nativeListening: status,
      audioEffects: {eqApplied: false, levelingApplied: false, settings: {normalization: 'off'}},
    } as never,
  }, undefined);

  assert.ok(signal);
  assert.equal(signal.output.sampleRate, 96000);
  assert.equal(signal.output.sampleRateMatched, true);
});
