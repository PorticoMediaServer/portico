import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaybackPolicy,
  PlayerSessionChoices,
  WatchTogetherSync,
  skipTarget,
  upNextCountdown,
  upNextOffer,
  type FollowerLocal,
} from '../src/index.ts';
import {credits, fence, frame, group, identity, post, room, T0} from './fixtures.ts';

test('PlayerSessionChoices accepts valid BCP-47 language tags and still rejects malformed ones', () => {
  const choices = new PlayerSessionChoices();
  choices.begin(identity);
  choices.bindSource(fence);

  for (const tag of ['en', 'en-US', 'pt-BR', 'zh-Hans', 'zh-Hant-TW', 'es-419', 'fil']) {
    assert.equal(choices.set('audioLanguage', identity, tag, fence), true, tag);
    assert.equal(choices.get('audioLanguage', identity, 'en'), tag);
    assert.equal(choices.set('subtitleLanguage', identity, tag, fence), true, tag);
    assert.equal(choices.get('subtitleLanguage', identity, null), tag);
  }
  assert.equal(choices.set('subtitleLanguage', identity, null, fence), true);
  assert.equal(choices.get('subtitleLanguage', identity, 'en'), null);

  for (const bad of ['', 'e', '123', 'en_US', 'en--US', '../en', 'en-US-123456789', 'a'.repeat(40)]) {
    assert.throws(() => choices.set('audioLanguage', identity, bad, fence), `audioLanguage should reject ${bad}`);
    assert.throws(() => choices.set('subtitleLanguage', identity, bad, fence), `subtitleLanguage should reject ${bad}`);
  }
});

test('skipTarget clamps closing markers to durationSeconds when endSeconds overshoots', () => {
  const closing = {id: 'c1', kind: 'credits' as const, startSeconds: 1290, endSeconds: 1450, automaticSafe: true};
  assert.equal(skipTarget(closing, 1400), 1400);
  assert.equal(skipTarget({...closing, kind: 'outro'}, 1380), 1380);
  assert.equal(skipTarget(closing), 1450);
  assert.equal(skipTarget(closing, 0), 1450);
  assert.equal(skipTarget(closing, NaN), 1450);
});

test('upNextOffer and upNextCountdown guard non-finite numbers and negative elapsed time', () => {
  const baseOffer = {
    markers: [credits],
    positionSeconds: 1320,
    durationSeconds: 1400,
    kind: 'episode',
    mode: 'ask' as const,
    nextAvailable: true,
    passoutDue: false,
  };
  assert.equal(upNextOffer({...baseOffer, durationSeconds: Infinity}), null);
  assert.equal(upNextOffer({...baseOffer, durationSeconds: NaN}), null);
  assert.equal(upNextOffer({...baseOffer, positionSeconds: Infinity}), null);
  assert.equal(upNextOffer({...baseOffer, positionSeconds: NaN}), null);

  const offer = upNextOffer(baseOffer)!;
  assert.ok(offer);
  const baseCountdown = {
    offer,
    positionSeconds: 1320,
    durationSeconds: 1400,
    rate: 1,
    autoplay: true,
    countdownSeconds: 10,
    elapsedSeconds: 2,
    startDuringCredits: true,
  };
  assert.equal(upNextCountdown({...baseCountdown, countdownSeconds: NaN}), null);
  assert.equal(upNextCountdown({...baseCountdown, elapsedSeconds: Infinity}), null);
  assert.equal(upNextCountdown({...baseCountdown, startDuringCredits: false, durationSeconds: Infinity}), null);
  assert.equal(upNextCountdown({...baseCountdown, startDuringCredits: false, positionSeconds: NaN}), null);
  // Negative elapsed time never stretches the countdown past countdownSeconds.
  assert.deepEqual(upNextCountdown({...baseCountdown, elapsedSeconds: -5}), {automatic: true, seconds: 10});
  // Non-finite or non-positive rate defaults cleanly to 1x.
  assert.deepEqual(upNextCountdown({...baseCountdown, startDuringCredits: false, rate: NaN}), {automatic: false, seconds: 90});
  assert.deepEqual(upNextCountdown({...baseCountdown, startDuringCredits: false, rate: -2}), {automatic: false, seconds: 90});
});

test('PlaybackPolicy.dismiss returns false once an offer was already dismissed and no skip marker is active', () => {
  const policy = new PlaybackPolicy();
  policy.begin(fence, [credits], 1400);
  // Inside credits with a next entry: offer is active, credits marker is active.
  policy.update(frame({positionSeconds: 1320, postPlay: post}));
  assert.equal(policy.dismiss(fence), true, 'first dismiss clears active marker and offer');
  // Second dismiss at the same position must return false (nothing left to dismiss).
  assert.equal(policy.dismiss(fence), false, 'repeat dismiss returns false when offer and marker are already dismissed');

  // Episode tail offer (no markers at all).
  const tailPolicy = new PlaybackPolicy();
  tailPolicy.begin(fence, [], 1400);
  tailPolicy.update(frame({positionSeconds: 1380, postPlay: post}));
  assert.equal(tailPolicy.dismiss(fence), true, 'first dismiss hides tail offer');
  assert.equal(tailPolicy.dismiss(fence), false, 'second dismiss returns false');
});

test('WatchTogetherSync immediately reverses rate correction when drift flips sign during the hold window', () => {
  const sync = new WatchTogetherSync();
  sync.join(room);
  sync.bind(fence);
  sync.adopt(room, group());
  const local = (positionSeconds: number): FollowerLocal => ({
    fence,
    positionSeconds,
    playing: true,
    buffering: false,
    ready: true,
    seeking: false,
    durationSeconds: 7200,
  });

  // At T0 + 20s target is 30s; local at 28.5s is 1.5s behind -> rate 1.1x.
  const first = sync.tick(local(28.5), T0 + 20_000);
  assert.ok(first.some(e => e.kind === 'rate' && e.rate === 1.1), 'speeds up when behind');

  // 1s later (inside the 4s hold window), target is 31s; local overshoots to 32.5s (1.5s ahead).
  // Must reverse immediately to 0.9x instead of keeping 1.1x until the hold expires.
  const second = sync.tick(local(32.5), T0 + 21_000);
  assert.ok(second.some(e => e.kind === 'rate' && e.rate === 0.9), 'reverses immediately to 0.9x when ahead');
  assert.ok(!second.some(e => e.kind === 'seek'), 'does not jump-seek on reversal');
});
