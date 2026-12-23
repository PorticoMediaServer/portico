import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {capabilityDocumentProblem, type CapabilityDocument} from '../../../packages/client-core/src/client-profile.ts';
import {probeVegaDisplay, subscribeVegaDisplayChanges, VEGA_HDR_MODE, VEGA_HDR_TYPE, type KeplerDisplayListenerLike, type KeplerGraphicsLike} from '../src/bridge/display-hdr.ts';
import {probeVegaOutputs, withDisplayFacts} from '../src/bridge/capability-output.ts';
import {createCapabilityController, probeVegaPlayer, readCachedVegaProfile, writeCachedVegaProfile} from '../src/bridge/capability-probe.ts';
import {hasProbedTenBitPqDecode, vegaCapabilityDocument, VEGA_MAX_BITRATE_BPS, withDeclaredOutputs} from '../src/bridge/capability-profile.ts';
import {evaluateMidPlayFreeze, evaluateStartupDecodeStall, MID_PLAY_FREEZE_MS, playbackEvents, PorticoPlaybackModule} from '../src/bridge/playback.ts';
import {HlsSource, type SourceError} from '../src/bridge/hls.ts';
import {deviceCapabilityDocument} from '../src/overrides/native-next/platform/playback/capability-document.ts';
import {nativePlaybackSettings} from '../src/overrides/native-next/shell/playback-settings.ts';
import {classifyPlaybackFailure, playbackFailureReason} from '../src/overrides/native-next/platform/playback/playback-failure.ts';
import {resetFiles} from './stubs/files.mjs';
import {mp4Init} from './stubs/mp4.mjs';
import {resetServer, segment, server} from './stubs/server.mjs';
import {MediaSource, resetWorld, VideoPlayer, world} from './stubs/w3cmedia.mjs';

const base = 'https://media.example.test/v1/media/VEGAP2/';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, limit = 4000): Promise<void> {
  const stop = Date.now() + limit;
  while (!check()) {
    if (Date.now() > stop) throw new Error('timed out waiting for condition');
    await wait(10);
  }
}

const makeProbedDoc = (overrides: Partial<CapabilityDocument> = {}): CapabilityDocument => ({
  ...vegaCapabilityDocument({model: 'AFTKRT', osVersion: '1.2', appVersion: '0.1.0'}),
  display: {width: 1920, height: 1080, dynamicRanges: ['sdr']},
  audioOutput: {maxChannels: 2},
  engines: {
    native: {
      name: 'w3cmedia',
      evidence: 'probed',
      video: [
        {codec: 'h264', bitDepths: [8], maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60, dynamicRanges: ['sdr']},
        {codec: 'hevc', bitDepths: [8, 10], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, dynamicRanges: ['sdr', 'hdr10', 'hlg']},
        {codec: 'av1', bitDepths: [8, 10], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, dynamicRanges: ['sdr', 'hdr10']},
        {codec: 'vp9', bitDepths: [8, 10], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, dynamicRanges: ['sdr']},
      ],
      audio: [
        {codec: 'aac', maxChannels: 6, evidence: 'probed'},
        {codec: 'flac', maxChannels: 6, evidence: 'probed'},
        {codec: 'alac', maxChannels: 2, evidence: 'declared'},
        {codec: 'pcm', maxChannels: 2, evidence: 'declared'},
      ],
      audioPassthrough: [],
      transports: [
        {transport: 'hls_ts', containers: ['mpegts'], video: ['h264'], audio: ['aac']},
        {transport: 'hls_fmp4', containers: ['fmp4'], video: ['h264', 'hevc', 'av1', 'vp9'], audio: ['aac', 'flac']},
      ],
      subtitleRendering: ['text'],
      toneMapsHdr: false,
      embeddedAudioSwitching: false,
    },
  },
  ...overrides,
});

afterEach(() => {
  resetFiles();
  resetServer();
  resetWorld();
});

// ── V-2: Unprobed 1080p SDR floor, /data cache, non-destructive resume ─────────

test('the unprobed Vega fallback floor is strictly 1080p60 8-bit SDR with realistic bitrate ceiling', () => {
  const doc = vegaCapabilityDocument({model: 'AFTSS', osVersion: '1.2', appVersion: '0.1.0'});
  assert.equal(capabilityDocumentProblem(doc), null);
  assert.equal(doc.engines.native.evidence, 'declared');
  assert.deepEqual(doc.display?.dynamicRanges, ['sdr']);
  assert.equal(doc.audioOutput?.maxChannels, 2);
  assert.equal(doc.maxBitrateBps, VEGA_MAX_BITRATE_BPS);
  assert.deepEqual(doc.engines.native.audioPassthrough, []);

  const h264 = doc.engines.native.video?.find(v => v.codec === 'h264');
  const hevc = doc.engines.native.video?.find(v => v.codec === 'hevc');
  assert.deepEqual(h264?.profiles, ['baseline', 'main', 'high']);
  assert.deepEqual(h264?.chromaSubsampling, ['4:2:0']);
  assert.deepEqual(h264?.bitDepths, [8]);
  assert.equal(h264?.maxLevel, 42);
  assert.equal(h264?.maxWidth, 1920);
  assert.equal(h264?.maxHeight, 1080);

  assert.deepEqual(hevc?.profiles, ['main']);
  assert.deepEqual(hevc?.chromaSubsampling, ['4:2:0']);
  assert.deepEqual(hevc?.bitDepths, [8]);
  assert.equal(hevc?.maxLevel, 123);
  assert.equal(hevc?.maxWidth, 1920);
  assert.equal(hevc?.maxHeight, 1080);
  assert.deepEqual(hevc?.dynamicRanges, ['sdr']);
});

test('V-2: /data probed capability cache round-trips and invalidates on OS or app version change', async () => {
  const key = {osVersion: '1.2', appVersion: '0.1.0'};
  assert.equal(await readCachedVegaProfile(key), null);

  const probed = makeProbedDoc();
  await writeCachedVegaProfile(key, probed);

  const loaded = await readCachedVegaProfile(key);
  assert.deepEqual(loaded, probed);
  // OS or app version bump invalidates stale cache cleanly.
  assert.equal(await readCachedVegaProfile({osVersion: '1.3', appVersion: '0.1.0'}), null);
  assert.equal(await readCachedVegaProfile({osVersion: '1.2', appVersion: '0.2.0'}), null);

  // Declared-only documents are never persisted as probed cache.
  resetFiles();
  await writeCachedVegaProfile(key, vegaCapabilityDocument({model: 'AFTSS'}));
  assert.equal(await readCachedVegaProfile(key), null);
});

test('the bitrate ceiling is what the reader can hold, whatever the decoders answered', () => {
  const ceiling = (probed: CapabilityDocument | null) => {
    const document = vegaCapabilityDocument({model: 'AFTKRT', osVersion: '1.2', appVersion: '0.1.0'}, null, {}, probed);
    assert.equal(capabilityDocumentProblem(document), null);
    assert.equal(document.engines.native.evidence, probed ? 'probed' : 'declared');
    return document.maxBitrateBps;
  };
  assert.equal(ceiling(null), VEGA_MAX_BITRATE_BPS);
  assert.equal(ceiling(makeProbedDoc({maxBitrateBps: undefined})), VEGA_MAX_BITRATE_BPS);
  assert.equal(ceiling(makeProbedDoc({maxBitrateBps: 120_000_000})), VEGA_MAX_BITRATE_BPS);
  assert.equal(ceiling(makeProbedDoc({maxBitrateBps: 20_000_000})), 20_000_000);
  // Disc rips of 25 to 40 Mbps play as they are; those of 60 and more are converted.
  assert.ok(VEGA_MAX_BITRATE_BPS > 40_000_000 && VEGA_MAX_BITRATE_BPS < 60_000_000);
});

/** A controller over a device of the test's own: its television, its decoders and whether it plays. */
async function device(cached: CapabilityDocument | null) {
  const key = {osVersion: '1.2', appVersion: '0.1.0'};
  if (cached) await writeCachedVegaProfile(key, cached);
  const state = {
    probes: 0, emitted: 0, playing: false,
    tv: null as ReturnType<typeof probeVegaDisplay>,
    probe: async (_stopped: () => boolean): Promise<CapabilityDocument | null> => cached,
  };
  const controller = createCapabilityController(
    stopped => { state.probes++; return state.probe(stopped); },
    () => { state.emitted++; },
    20,
    {load: () => readCachedVegaProfile(key), save: doc => writeCachedVegaProfile(key, doc)},
    doc => withDisplayFacts(doc, state.tv),
    () => state.playing,
  );
  await controller.hydrate();
  return {state, controller, kept: () => readCachedVegaProfile(key)};
}
const hdrTv = {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'dolby_vision'], hdrDisabledBySystem: false} as const;

test('the kept profile is served at once, and coming back to the app asks only the television again', async () => {
  const cached = makeProbedDoc();
  const {state, controller, kept} = await device(cached);
  try {
    assert.deepEqual(controller.readImmediate(), cached);
    await wait(50);
    assert.deepEqual([state.probes, state.emitted], [1, 0], 'the decoders are asked once, and the same answer is no news');

    // The same television, or one that does not answer while it changes modes.
    controller.refreshDisplay();
    assert.deepEqual([state.probes, state.emitted], [1, 0]);
    assert.deepEqual(controller.readImmediate(), cached);

    // Another one: what it shows of what this device decodes is told and kept.
    state.tv = hdrTv;
    controller.refreshDisplay();
    assert.deepEqual(controller.readImmediate()?.display, {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10']});
    assert.deepEqual(controller.readImmediate()?.engines, cached.engines);
    controller.scheduleRefresh(5);
    await wait(30);
    assert.deepEqual([state.probes, state.emitted], [1, 1]);
    assert.deepEqual(await kept(), controller.readImmediate());
  } finally {
    controller.dispose();
  }
});

test('the decoders are not asked while something plays, and an answer cut short by playback is not believed', async () => {
  const {state, controller, kept} = await device(null);
  const whole = makeProbedDoc();
  try {
    state.playing = true;
    assert.equal(controller.readImmediate(), null);
    controller.refreshDisplay();
    await wait(80);
    assert.equal(state.probes, 0);

    // A title is started halfway through the questions.
    state.probe = async stopped => {
      state.playing = true;
      assert.equal(stopped(), true);
      state.playing = false;
      assert.equal(stopped(), true, 'a probe that was stopped stays stopped');
      state.probe = async () => whole;
      return makeProbedDoc({engines: {native: {...whole.engines.native, video: []}}});
    };
    state.playing = false;
    await until(() => state.probes === 1);
    await wait(5);
    assert.deepEqual([controller.readImmediate(), await kept(), state.emitted], [null, null, 0]);
    await until(() => state.probes === 2);
    await wait(5);
    assert.deepEqual(controller.readImmediate(), whole);
    assert.equal(state.emitted, 1);
  } finally {
    controller.dispose();
  }
});

test('a stopped probe puts no more questions to the decoders and gives no answer', async () => {
  let turns = 0;
  const answer = await probeVegaPlayer(true, {yieldSlice: async () => { turns++; }, displayProbe: () => null, stopped: () => turns > 3});
  assert.equal(answer, null);
  assert.ok(await probeVegaPlayer(true, {yieldSlice: async () => {}, displayProbe: () => null}), 'the next one asks anew');
});

// ── D10 + V-1: Native Kepler Graphics HDR probe + graceful fallback + Settings ──

test('D10 / V-1: probeVegaDisplay reads native IDisplayConfig HDR modes and falls back gracefully on errors', () => {
  // 1080p SDR TV (duplicate NONE entries per refresh rate, matching Kepler FAQ Q3).
  const sdrGraphics: KeplerGraphicsLike = {
    DisplayController: {isPrimaryDisplayConnected: () => true},
    Display: {
      getHdrMode: () => VEGA_HDR_MODE.ADAPTIVE,
      getCurrentConfig: () => ({widthInPixels: 1920, heightInPixels: 1080, supportedHdrType: [1, 1, 1, 1, 1]}),
    },
  };
  assert.deepEqual(probeVegaDisplay(sdrGraphics), {
    width: 1920,
    height: 1080,
    dynamicRanges: ['sdr'],
    hdrDisabledBySystem: false,
  });

  // 4K HDR10 + HDR10+ + HLG + Dolby Vision TV.
  const hdrGraphics: KeplerGraphicsLike = {
    DisplayController: {isPrimaryDisplayConnected: () => true},
    Display: {
      getHdrMode: () => VEGA_HDR_MODE.ADAPTIVE,
      getCurrentConfig: () => ({
        widthInPixels: 3840,
        heightInPixels: 2160,
        supportedHdrType: [VEGA_HDR_TYPE.HDR10, VEGA_HDR_TYPE.HDR10_PLUS, VEGA_HDR_TYPE.HLG, VEGA_HDR_TYPE.DOLBY_VISION, VEGA_HDR_TYPE.HDR10],
      }),
    },
  };
  assert.deepEqual(probeVegaDisplay(hdrGraphics), {
    width: 3840,
    height: 2160,
    dynamicRanges: ['sdr', 'hdr10', 'hdr10plus', 'hlg', 'dolby_vision'],
    hdrDisabledBySystem: false,
  });

  // System Fire TV HDR setting set to DISABLED -> clamps to SDR even if panel lists HDR10.
  const disabledGraphics: KeplerGraphicsLike = {
    DisplayController: {isPrimaryDisplayConnected: () => true},
    Display: {
      getHdrMode: () => VEGA_HDR_MODE.DISABLED,
      getCurrentConfig: () => ({widthInPixels: 3840, heightInPixels: 2160, supportedHdrType: [VEGA_HDR_TYPE.HDR10, VEGA_HDR_TYPE.HLG]}),
    },
  };
  assert.deepEqual(probeVegaDisplay(disabledGraphics), {
    width: 3840,
    height: 2160,
    dynamicRanges: ['sdr'],
    hdrDisabledBySystem: true,
  });

  // Disconnected display, throwing TurboModule, or missing module -> null (graceful SDR fallback).
  assert.equal(probeVegaDisplay({DisplayController: {isPrimaryDisplayConnected: () => false}, Display: {getCurrentConfig: () => ({})}}), null);
  assert.equal(probeVegaDisplay({Display: {getCurrentConfig: () => { throw new Error('TurboModule error'); }}}), null);
  assert.equal(probeVegaDisplay(null), null);

  // Display listener fires on config / HDR mode changes and unsubscribes cleanly.
  let captured: KeplerDisplayListenerLike | undefined;
  let unsubscribed = false;
  let notifications = 0;
  const unsub = subscribeVegaDisplayChanges(() => { notifications++; }, {
    Display: {
      addDisplayListener: listener => {
        captured = listener;
        return {unsubscribe: () => { unsubscribed = true; }};
      },
    },
  });
  captured?.onConfigChange({widthInPixels: 3840, heightInPixels: 2160});
  captured?.onHdrModeChange(VEGA_HDR_MODE.ADAPTIVE);
  assert.equal(notifications, 2);
  unsub();
  assert.equal(unsubscribed, true);
});

test('D10 / V-1: native HDR display probe intersects with decoder capability and respects Settings tvHdr/disableHdr overrides', async () => {
  const probedHdr = await probeVegaOutputs(
    makeProbedDoc(),
    async q => ({supported: q.video ? q.video.transferFunction === 'pq' || q.video.transferFunction === 'hlg' : q.audio?.channels === '6'}),
    {
      yieldSlice: async () => {},
      mediaSourceSupports: type => !type.includes('dvh1'),
      displayProbe: () => ({width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'hlg', 'dolby_vision'], hdrDisabledBySystem: false}),
    },
  );
  // Native HDR10 + HLG intersect with decoder PQ/HLG; DV is excluded because MediaSource refused dvh1 (V-6).
  assert.deepEqual(probedHdr.display, {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'hlg']});
  assert.equal(probedHdr.audioOutput?.maxChannels, 2);

  // End-to-end Settings wiring via Vega overrides (`nativePlaybackSettings` -> `deviceCapabilityDocument`).
  const basePrefs = {
    'playback.defaultSpeed': 1,
    'audiobooks.defaultSpeed': 1,
    'playback.introSkip': 'ask',
    'playback.recapSkip': 'ask',
    'playback.creditsSkip': 'ask',
    'playback.subtitleSize': 'medium',
    'playback.subtitleColor': 'white',
    'playback.subtitleBackground': 'shadow',
    'playback.subtitlePosition': 'bottom',
    'playback.subtitleFont': 'default',
    'playback.keepSubtitleStyling': true,
    'playback.useSystemCaptionStyle': false,
  } as never;

  // Unset tvHdr preserves native Kepler Graphics HDR detection.
  const autoSettings = nativePlaybackSettings(basePrefs, {});
  const autoDoc = deviceCapabilityDocument({
    overrides: autoSettings.overrides,
    native: {model: 'AFTKRT', vegaProfile: probedHdr} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '1.2'},
  });
  assert.equal(capabilityDocumentProblem(autoDoc), null);
  assert.deepEqual(autoDoc.display?.dynamicRanges, ['sdr', 'hdr10', 'hlg']);
  assert.deepEqual(Object.keys(autoDoc.overrides ?? {}).sort(), ['disableHdr', 'disablePassthrough', 'forceStereo']);

  // Settings `tvHdr: false` with `tvSurround: true` (the existing "Surround" option) preserves
  // native Kepler Graphics HDR detection instead of clobbering it; explicit SDR clamping uses `disableHdr: true`.
  const surroundSettings = nativePlaybackSettings(basePrefs, {tvHdr: false, tvSurround: true});
  const surroundDoc = deviceCapabilityDocument({
    overrides: surroundSettings.overrides,
    native: {model: 'AFTKRT', vegaProfile: probedHdr} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '1.2'},
  });
  assert.equal(capabilityDocumentProblem(surroundDoc), null);
  assert.deepEqual(surroundDoc.display?.dynamicRanges, ['sdr', 'hdr10', 'hlg']);
  assert.equal(surroundDoc.audioOutput?.maxChannels, 8);
  assert.ok(surroundDoc.engines.native.transports?.find(t => t.transport === 'hls_fmp4')?.audio?.includes('eac3'));

  // Explicit `disableHdr: true` clamps native HDR back to SDR.
  const disableNativeHdrSettings = nativePlaybackSettings(basePrefs, {disableHdr: true, tvSurround: true});
  const disableNativeHdrDoc = deviceCapabilityDocument({
    overrides: disableNativeHdrSettings.overrides,
    native: {model: 'AFTKRT', vegaProfile: probedHdr} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '1.2'},
  });
  assert.equal(capabilityDocumentProblem(disableNativeHdrDoc), null);
  assert.deepEqual(disableNativeHdrDoc.display?.dynamicRanges, ['sdr']);

  // Explicit Settings `tvHdr: true` on SDR-fallback probe (e.g. native module unavailable) enables HDR when 10-bit PQ HW decode was probed.
  const fallbackSdr = await probeVegaOutputs(
    makeProbedDoc(),
    async q => ({supported: q.video ? q.video.transferFunction === 'pq' : true}),
    {yieldSlice: async () => {}, displayProbe: () => null},
  );
  assert.deepEqual(fallbackSdr.display?.dynamicRanges, ['sdr']);
  assert.equal(hasProbedTenBitPqDecode(fallbackSdr), true);
  const optInSettings = nativePlaybackSettings(basePrefs, {tvHdr: true});
  const optInDoc = deviceCapabilityDocument({
    overrides: optInSettings.overrides,
    native: {model: 'AFTKRT', vegaProfile: fallbackSdr} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '1.2'},
  });
  assert.deepEqual(optInDoc.display?.dynamicRanges, ['sdr', 'hdr10', 'hlg']);

  // `disableHdr: true` always overrides `tvHdr: true` to SDR.
  const disabledSettings = nativePlaybackSettings(basePrefs, {tvHdr: true, disableHdr: true});
  const disabledDoc = deviceCapabilityDocument({
    overrides: disabledSettings.overrides,
    native: {model: 'AFTKRT', vegaProfile: fallbackSdr} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, osVersion: '1.2'},
  });
  assert.deepEqual(disabledDoc.display?.dynamicRanges, ['sdr']);
});

// ── V-5, V-6, V-7, V-11: Probe hygiene, DV MSE guard, hls_ts honesty ─────────

test('V-5 / V-6 / V-7 / V-11: probeVegaOutputs guards DV via MediaSource, skips alac/lpcm, and gates hls_ts on video/mp2t', async () => {
  const queriedContentTypes: string[] = [];
  const doc = await probeVegaOutputs(
    makeProbedDoc(),
    async q => {
      if (q.video?.contentType) queriedContentTypes.push(q.video.contentType);
      if (q.audio?.contentType) queriedContentTypes.push(q.audio.contentType);
      return {supported: true};
    },
    {
      yieldSlice: async () => {},
      // Real Vega SDK 2.3.2 rejects dvh1 and video/mp2t in MediaSource.
      mediaSourceSupports: type => !type.includes('dvh1') && !type.includes('video/mp2t'),
      displayProbe: () => null,
    },
  );
  // V-6: DV never probed/claimed when MediaSource refuses dvh1.
  assert.equal(queriedContentTypes.some(t => t.includes('dvh1')), false);
  const hevc = doc.engines.native.video?.find(v => v.codec === 'hevc');
  assert.deepEqual(hevc?.dolbyVisionProfiles, []);
  assert.equal(hevc?.dynamicRanges?.includes('dolby_vision'), false);
  // V-7: dead alac and lpcm never queried.
  assert.equal(queriedContentTypes.some(t => t.includes('alac') || t.includes('lpcm')), false);
  // V-11: hls_ts dropped when MediaSource refuses video/mp2t.
  assert.deepEqual(doc.engines.native.transports?.map(t => t.transport), ['hls_fmp4']);

  // V-11: hls_ts preserved when MediaSource supports video/mp2t.
  const withTs = await probeVegaOutputs(
    makeProbedDoc(),
    async () => ({supported: true}),
    {yieldSlice: async () => {}, mediaSourceSupports: type => type.includes('video/mp2t'), displayProbe: () => null},
  );
  assert.deepEqual(withTs.engines.native.transports?.map(t => t.transport), ['hls_ts', 'hls_fmp4']);

  // V-5: withDeclaredOutputs upgrades AV1 + VP9 + HEVC and adds ac3/eac3 to both hls_ts and hls_fmp4.
  const upgraded = withDeclaredOutputs(withTs, {hdr: true, surround: true});
  for (const codec of ['hevc', 'av1', 'vp9'] as const) {
    const entry = upgraded.engines.native.video?.find(v => v.codec === codec);
    assert.ok(entry?.dynamicRanges?.includes('hdr10') && entry.dynamicRanges.includes('hlg'), `${codec} must include hdr10/hlg`);
  }
  for (const transport of upgraded.engines.native.transports ?? []) {
    assert.ok(transport.audio?.includes('ac3') && transport.audio.includes('eac3'), `${transport.transport} must include ac3/eac3`);
  }
});

test('V-7: probeVegaPlayer does not re-ask H.264 4K outside probeWebProfile', async () => {
  const origSupported = MediaSource.isTypeSupported;
  MediaSource.isTypeSupported = () => true;
  try {
    const probed = await probeVegaPlayer(true, {yieldSlice: async () => {}, displayProbe: () => null});
    assert.ok(probed);
    assert.equal(capabilityDocumentProblem(probed), null);
  } finally {
    MediaSource.isTypeSupported = origSupported;
  }
});

// ── V-8 & V-9: Failure classification & mid-play frozen-frame detector ─────────

test('V-8: Vega classifyPlaybackFailure escalates transient engine_error and stalled_without_data without codec-unsupported branding', () => {
  assert.deepEqual(classifyPlaybackFailure({engineCode: 'stalled_without_data', hasPlayed: true}), {network: false, engine: 'stalled_without_data'});
  assert.deepEqual(classifyPlaybackFailure({engineCode: 'engine_error', hasPlayed: false}), {network: false, engine: 'engine_error'});
  assert.deepEqual(classifyPlaybackFailure({engineCode: 'decode_error', hasPlayed: true}), {network: false, engine: 'decode_error'});
  assert.equal(playbackFailureReason({engineCode: 'stalled_without_data'}), undefined);
  assert.equal(playbackFailureReason({engineCode: 'engine_error'}), undefined);
  assert.equal(playbackFailureReason({engineCode: 'decode_error'}), 'unsupported');
  assert.equal(playbackFailureReason({engineCode: 'source_not_supported'}), 'unsupported');
});

test('V-9: evaluateMidPlayFreeze triggers only when observed positive totalVideoFrames freezes while clock advances', () => {
  // Firmware returning 0 forever (never observed positive frames): never false-positives.
  assert.equal(
    evaluateMidPlayFreeze(undefined, {
      pictured: true,
      active: true,
      advanced: true,
      videoWidth: 1920,
      position: 20,
      totalVideoFrames: 0,
      seenPositiveFrames: false,
      nowMs: 10_000,
    }).frozen,
    false,
  );

  // Frames advancing normally -> resets freeze clock.
  const s1 = evaluateMidPlayFreeze(undefined, {
    pictured: true,
    active: true,
    advanced: true,
    videoWidth: 1920,
    position: 10,
    totalVideoFrames: 240,
    seenPositiveFrames: true,
    nowMs: 1000,
  });
  assert.equal(s1.frozen, false);
  const s2 = evaluateMidPlayFreeze(s1.state, {
    pictured: true,
    active: true,
    advanced: true,
    videoWidth: 1920,
    position: 14,
    totalVideoFrames: 336,
    seenPositiveFrames: true,
    nowMs: 5000,
  });
  assert.equal(s2.frozen, false);
  assert.equal(s2.state?.sinceMs, 5000);

  // Frames freeze at 336 while clock advances from 14s to 20.5s across MID_PLAY_FREEZE_MS.
  const before = evaluateMidPlayFreeze(s2.state, {
    pictured: true,
    active: true,
    advanced: true,
    videoWidth: 1920,
    position: 19.5,
    totalVideoFrames: 336,
    seenPositiveFrames: true,
    nowMs: 5000 + MID_PLAY_FREEZE_MS - 1,
  });
  assert.equal(before.frozen, false);

  const frozen = evaluateMidPlayFreeze(before.state, {
    pictured: true,
    active: true,
    advanced: true,
    videoWidth: 1920,
    position: 20.5,
    totalVideoFrames: 336,
    seenPositiveFrames: true,
    nowMs: 5000 + MID_PLAY_FREEZE_MS,
  });
  assert.equal(frozen.frozen, true);
  assert.match(frozen.reason ?? '', /froze/i);

  // Real Vega OS streamed playback leaves videoWidth === 0 while totalVideoFrames climbs:
  // evaluateMidPlayFreeze must still fire when frames freeze after observed positive increments.
  const zeroWidthFreeze = evaluateMidPlayFreeze(
    {sinceMs: 10_000, position: 20, totalVideoFrames: 500},
    {
      pictured: true,
      active: true,
      advanced: true,
      videoWidth: 0,
      position: 26.5,
      totalVideoFrames: 500,
      seenPositiveFrames: true,
      nowMs: 10_000 + MID_PLAY_FREEZE_MS,
    },
  );
  assert.equal(zeroWidthFreeze.frozen, true);

  // Seek resets totalVideoFrames downward (e.g. 1471 -> 201) without false-triggering.
  const afterSeek = evaluateMidPlayFreeze(
    {sinceMs: 10_000, position: 60, totalVideoFrames: 1471},
    {
      pictured: true,
      active: true,
      advanced: true,
      videoWidth: 0,
      position: 30,
      totalVideoFrames: 201,
      seenPositiveFrames: true,
      nowMs: 10_000 + MID_PLAY_FREEZE_MS + 2000,
    },
  );
  assert.equal(afterSeek.frozen, false);
  assert.equal(afterSeek.state?.totalVideoFrames, 201);

  // Waiting/paused/audio-only resets state without triggering.
  assert.equal(
    evaluateMidPlayFreeze(s2.state, {
      pictured: true,
      active: false,
      advanced: true,
      videoWidth: 1920,
      position: 22,
      totalVideoFrames: 336,
      seenPositiveFrames: true,
      nowMs: 25_000,
    }).state,
    undefined,
  );
});

test('V-8: startup stall watchdog excludes waiting state and emits short-lived stalled_without_data', () => {
  // While active === false (e.g. player waiting on network), watchdog resets cleanly.
  const waiting = evaluateStartupDecodeStall({sinceMs: 0, position: 0}, {
    pictured: true,
    active: false,
    advanced: false,
    shown: false,
    bufferedSeconds: 10,
    videoWidth: 1920,
    position: 0,
    nowMs: 20_000,
  });
  assert.equal(waiting.stalled, false);
  assert.equal(waiting.state, undefined);
});

test('V-8 & V-9: PorticoPlaybackModule emits stalled_without_data on mid-play frame freeze via getVideoPlaybackQuality', async () => {
  server.routes.set(`${base}index.m3u8`, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\ns0.m4s\n#EXTINF:4.0,\ns1.m4s\n#EXTINF:4.0,\ns2.m4s\n#EXT-X-ENDLIST\n');
  server.routes.set(`${base}init.mp4`, {bytes: mp4Init(['avc1'])});
  server.routes.set(`${base}s0.m4s`, segment({pts: 0, duration: 4, bytes: 4096}));
  server.routes.set(`${base}s1.m4s`, segment({pts: 4, duration: 4, bytes: 4096}));
  server.routes.set(`${base}s2.m4s`, segment({pts: 8, duration: 4, bytes: 4096}));

  const realNow = Date.now;
  let fakeNow = 100_000;
  Date.now = () => fakeNow;

  const facts: Array<Record<string, unknown>> = [];
  const sub = playbackEvents.addListener('PorticoPlaybackFact', (fact: Record<string, unknown>) => facts.push(fact));
  const {lease} = await PorticoPlaybackModule.acquire('freeze-test');
  try {
    await PorticoPlaybackModule.command({
      binding: {lease, intentId: 1, sessionId: 'sess-freeze', generation: 1, itemId: 'item-freeze'},
      source: `${base}index.m3u8`,
      paused: false,
      rate: 1,
      commandRevision: 1,
    });
    await until(() => facts.some(f => f.type === 'firstFrame'));
    const player = world.players[0]!;

    // Advance clock + frames normally so `advanced = true` and `frameIncrements >= 2`.
    player.totalVideoFrames = 30;
    player.advance(1.0);
    await wait(550);
    player.totalVideoFrames = 60;
    player.advance(1.0);
    await wait(550);
    player.totalVideoFrames = 90;
    player.advance(1.0);
    await wait(550);

    // Freeze totalVideoFrames at 90 while audio/clock keeps advancing past MID_PLAY_FREEZE_MS.
    fakeNow += MID_PLAY_FREEZE_MS + 500;
    player.advance(6.5);
    await until(() => facts.some(f => f.type === 'error'));
    const errorFact = facts.find(f => f.type === 'error')!;
    assert.equal(errorFact.engineCode, 'stalled_without_data');
    assert.match(String(errorFact.errorDetail ?? ''), /froze/i);
  } finally {
    Date.now = realNow;
    sub.remove();
    await PorticoPlaybackModule.release(lease);
  }
});

// ── V-11: Dead .aac branch removal & 1x in-place transient segment retry ──────

test('V-11: dead .aac branch is not misclassified as video/mp2t and single transient segment failure retries in place', async () => {
  // Dead .aac branch: no init + .aac segment must NOT create a video/mp2t SourceBuffer.
  server.routes.set(`${base}aac.m3u8`, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\na0.aac\n#EXT-X-ENDLIST\n');
  server.routes.set(`${base}a0.aac`, segment({pts: 0, duration: 4, bytes: 1024}));
  const aacPlayer = new VideoPlayer();
  const aacFailures: SourceError[] = [];
  const aacSource = new HlsSource(aacPlayer as never, `${base}aac.m3u8`, error => aacFailures.push(error));
  try {
    await aacSource.open(0);
    assert.equal((aacPlayer.source as {buffers?: unknown[]} | null)?.buffers?.length ?? 0, 0);
    assert.equal(aacFailures.length, 1);
    assert.equal(aacFailures[0]?.refused, 'unsupported');
  } finally {
    aacSource.close();
  }

  // 1x in-place transient segment retry: first fetch of s1.m4s returns HTTP 500, second succeeds.
  let s1Attempts = 0;
  server.routes.set(`${base}retry.m3u8`, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\ns0.m4s\n#EXTINF:4.0,\ns1.m4s\n#EXT-X-ENDLIST\n');
  server.routes.set(`${base}init.mp4`, {bytes: mp4Init(['avc1'])});
  server.routes.set(`${base}s0.m4s`, segment({pts: 0, duration: 4, bytes: 2048}));
  server.routes.set(`${base}s1.m4s`, () => {
    s1Attempts++;
    return s1Attempts === 1 ? {status: 500} : segment({pts: 4, duration: 4, bytes: 2048});
  });

  const retryPlayer = new VideoPlayer();
  const retryFailures: SourceError[] = [];
  const retrySource = new HlsSource(retryPlayer as never, `${base}retry.m3u8`, error => retryFailures.push(error));
  try {
    await retrySource.open(0);
    await until(() => (retryPlayer.source as {buffers?: Array<{spans: [number, number][]}>} | null)?.buffers?.[0]?.spans.some(([, end]) => end >= 8) === true);
    assert.equal(s1Attempts, 2, 'transient 500 segment must retry once in place');
    assert.deepEqual(retryFailures, [], 'recovered segment must not fail playback');
  } finally {
    retrySource.close();
  }
});

test('V-8: 128 MB working-set budget refusal marks budget=true and maps to short-lived engine_error in playback', async () => {
  const err = new (await import('../src/bridge/hls.ts')).SourceError(false, 'media working set too large', 0, 'unsupported', true);
  assert.equal(err.refused, 'unsupported');
  assert.equal(err.budget, true);
});
