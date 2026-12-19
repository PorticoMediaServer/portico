import test from 'node:test';
import assert from 'node:assert/strict';
import {capabilityDocumentProblem} from '../../../packages/client-core/src/client-profile.ts';
import {probeVegaOutputs} from '../src/bridge/capability-output.ts';
import {probedSettings, vegaCapabilityDocument} from '../src/bridge/capability-profile.ts';
import {evaluateStartupDecodeStall, STARTUP_DECODE_STALL_MS} from '../src/bridge/playback.ts';
import {
  blurHostIfFocused,
  clearKeplerNextFocus,
  clearRawRequestTVFocus,
  focusHost,
  markRawRequestTVFocus,
  syncKeplerNextFocus,
  type KeplerFocusManagerLike,
  type NextFocusMap,
} from '../src/shims/focus.tsx';

test('XCODE-04: HEVC 10-bit PQ decoder support does not claim HDR display output on SDR Vega sticks', async () => {
  const base = {
    ...vegaCapabilityDocument({model: 'AFTSS'}),
    engines: {
      native: {
        name: 'w3cmedia',
        evidence: 'probed' as const,
        video: [{codec: 'hevc', bitDepths: [8, 10], dynamicRanges: ['sdr' as const], maxWidth: 1920, maxHeight: 1080}],
        audio: [{codec: 'aac', maxChannels: 2}],
        transports: [{transport: 'hls_fmp4' as const, containers: ['fmp4'], video: ['hevc'], audio: ['aac']}],
      },
    },
  };
  const probed = await probeVegaOutputs(base, async query => ({
    supported: query.video ? query.video.transferFunction === 'pq' || query.video.transferFunction === 'hlg' : true,
  }), {yieldSlice: async () => {}});

  const sdrDoc = vegaCapabilityDocument({model: 'AFTSS'}, null, {}, probed);
  assert.equal(capabilityDocumentProblem(sdrDoc), null);
  assert.deepEqual(sdrDoc.display?.dynamicRanges, ['sdr']);
  assert.equal(sdrDoc.engines.native.toneMapsHdr, false);
  assert.deepEqual(probedSettings(sdrDoc), {audioPassthrough: false, hdr: false});

  // Viewers on an HDR TV can still explicitly opt in via Settings declared outputs.
  const hdrDoc = vegaCapabilityDocument({model: 'AFTSS'}, null, {}, probed, {hdr: true, surround: false});
  assert.equal(capabilityDocumentProblem(hdrDoc), null);
  assert.deepEqual(hdrDoc.display?.dynamicRanges, ['sdr', 'hdr10', 'hlg']);
  assert.deepEqual(probedSettings(hdrDoc), {audioPassthrough: false, hdr: true});
});

test('XCODE-04: evaluateStartupDecodeStall flags frozen/black startup decode without false positives', () => {
  // Audio-only stream: never triggers even with videoWidth === 0 and buffered data.
  assert.equal(
    evaluateStartupDecodeStall(undefined, {
      pictured: false,
      active: true,
      advanced: false,
      shown: true,
      bufferedSeconds: 12,
      videoWidth: 0,
      position: 0,
      nowMs: 10_000,
    }).stalled,
    false,
  );

  // Paused or empty-buffer video: never triggers.
  assert.equal(
    evaluateStartupDecodeStall({sinceMs: 0, position: 110.6}, {
      pictured: true,
      active: false,
      advanced: false,
      shown: true,
      bufferedSeconds: 12,
      videoWidth: 1920,
      position: 110.6,
      nowMs: 20_000,
    }).stalled,
    false,
  );
  assert.equal(
    evaluateStartupDecodeStall(undefined, {
      pictured: true,
      active: true,
      advanced: false,
      shown: false,
      bufferedSeconds: 0,
      videoWidth: 1920,
      position: 110.6,
      nowMs: 1000,
    }).stalled,
    false,
  );

  // Frozen resume at 110.633s with buffered media (keplermediaxformviddec discarding ghost frames):
  const t0 = evaluateStartupDecodeStall(undefined, {
    pictured: true,
    active: true,
    advanced: false,
    shown: true,
    bufferedSeconds: 18,
    videoWidth: 1920,
    position: 110.633,
    nowMs: 1000,
  });
  assert.equal(t0.stalled, false);
  assert.deepEqual(t0.state, {sinceMs: 1000, position: 110.633});

  const beforeThreshold = evaluateStartupDecodeStall(t0.state, {
    pictured: true,
    active: true,
    advanced: false,
    shown: true,
    bufferedSeconds: 18,
    videoWidth: 1920,
    position: 110.633,
    nowMs: 1000 + STARTUP_DECODE_STALL_MS - 1,
  });
  assert.equal(beforeThreshold.stalled, false);

  const atThreshold = evaluateStartupDecodeStall(beforeThreshold.state, {
    pictured: true,
    active: true,
    advanced: false,
    shown: true,
    bufferedSeconds: 18,
    videoWidth: 1920,
    position: 110.633,
    nowMs: 1000 + STARTUP_DECODE_STALL_MS,
  });
  assert.equal(atThreshold.stalled, true);
  assert.match(atThreshold.reason ?? '', /stalled/i);

  // Zero-width decoded frames also trigger with descriptive reason.
  const zeroWidth = evaluateStartupDecodeStall({sinceMs: 500, position: 0}, {
    pictured: true,
    active: true,
    advanced: false,
    shown: true,
    bufferedSeconds: 0,
    videoWidth: 0,
    position: 0,
    nowMs: 500 + STARTUP_DECODE_STALL_MS,
  });
  assert.equal(zeroWidth.stalled, true);
  assert.match(zeroWidth.reason ?? '', /zero-size/i);

  // Once playback advances, stall tracking resets and never fires.
  const advanced = evaluateStartupDecodeStall(t0.state, {
    pictured: true,
    active: true,
    advanced: true,
    shown: true,
    bufferedSeconds: 18,
    videoWidth: 1920,
    position: 111.2,
    nowMs: 50_000,
  });
  assert.equal(advanced.stalled, false);
  assert.equal(advanced.state, undefined);
});

test('BUG-095/090: focusHost never double-invokes wrapped Pressable requestTVFocus', () => {
  let nativeFocusCalls = 0;
  let rawRequestCalls = 0;
  const manager: KeplerFocusManagerLike = {
    focus() { nativeFocusCalls++; },
  };
  const rawOwn = () => { rawRequestCalls++; };
  const node: {_nativeTag: number; requestTVFocus?: () => void} = {_nativeTag: 42};
  markRawRequestTVFocus(node, rawOwn);
  node.requestTVFocus = () => focusHost(node, rawOwn, manager);

  // Calling focusHost(node) directly (e.g. from seekFocus) must call FocusManager.focus and rawOwn once each.
  focusHost(node, undefined, manager);
  assert.equal(nativeFocusCalls, 1);
  assert.equal(rawRequestCalls, 1);

  clearRawRequestTVFocus(node);
});

test('BUG-090: blurHostIfFocused and clearKeplerNextFocus prevent dangling Volta RenderObjects on detach', () => {
  let focusedTag: number | undefined = 77;
  const blurred: number[] = [];
  const cleared: Array<[number, string | undefined]> = [];
  const manager: KeplerFocusManagerLike = {
    getFocused: () => focusedTag,
    blur: tag => { blurred.push(tag); if (focusedTag === tag) focusedTag = undefined; },
    setNextFocus() {},
    clearNextFocus: (from, dir) => { cleared.push([from, dir]); },
  };
  const node = {_nativeTag: 77};
  const other = {_nativeTag: 88};
  const applied: NextFocusMap = {};

  syncKeplerNextFocus(node, {right: 99, down: 100}, applied, manager);
  assert.deepEqual(applied, {right: 99, down: 100});

  // Blurring an unfocused node is a no-op; blurring the focused node clears Volta focus.
  blurHostIfFocused(other, manager);
  assert.deepEqual(blurred, []);
  blurHostIfFocused(node, manager);
  assert.deepEqual(blurred, [77]);
  assert.equal(focusedTag, undefined);

  // Detaching clears applied nextFocus edges so Volta never follows stale directional tags.
  clearKeplerNextFocus(node, applied, manager);
  assert.deepEqual(cleared, [[77, 'down'], [77, 'right']]);
  assert.equal(applied.right, undefined);
  assert.equal(applied.down, undefined);
});
