/** Android Media3 capability document: hardware/software video decoder limits, HDMI passthrough,
 * HDR10+ gating, native bitmap subtitles, and dynamic libass ASS capability. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {deviceCapabilityDocument, probedDevice} from '../src-next/platform/playback/capability-document.ts';
import {capabilityDocumentProblem} from '../../../packages/client-core/src/client-profile.ts';

const GiB = 1024 ** 3;

/** What `PorticoCapabilities.facts()` answers on a television box with a receiver: a hardware HEVC
 * decoder, only a software AV1 decoder, AC-3 both decoded on the device and taken by the receiver. */
const boxFacts = {
  model: 'Box', osVersion: '14',
  memoryBytes: 2 * GiB, processorCount: 4,
  decoders: [
    {codec: 'h264', hardware: true, maxWidth: 4096, maxHeight: 2160, maxFrameRate: 60, profiles: ['high'], maxLevel: 52, tenBit: false, hdr: []},
    {codec: 'hevc', hardware: true, maxWidth: 4096, maxHeight: 2160, maxFrameRate: 60, profiles: ['main', 'main_10'], maxLevel: 153, tenBit: true, hdr: ['hdr10', 'hlg']},
    {codec: 'av1', hardware: false, maxWidth: 4096, maxHeight: 4096, maxFrameRate: 120, profiles: ['main'], tenBit: true, hdr: ['hdr10']},
  ],
  audioDecoders: [{codec: 'aac', maxChannels: 8}, {codec: 'ac3', maxChannels: 6}, {codec: 'eac3', maxChannels: 8}],
  displayHdr: ['hdr10', 'hlg'], screen: {width: 3840, height: 2160, maxFrameRate: 60},
  passthrough: [{codec: 'ac3', maxChannels: 6}, {codec: 'dts', maxChannels: 6}],
  audio: {maxOutputChannels: 8, route: 'hdmi'},
} as const;
const box = {television: true, pad: false, family: 'androidtv', osVersion: '14'} as const;

test('Android Media3 advertises bitmap subtitles and dynamic libass ASS, and never advertises mpv', () => {
  const withoutLibass = deviceCapabilityDocument({native: {...boxFacts, libassAvailable: false} as never, appVersion: '0.1.0', device: box});
  assert.equal(capabilityDocumentProblem(withoutLibass), null);
  assert.equal(withoutLibass.engines.native.name, 'exoplayer');
  assert.equal(withoutLibass.engines.mpv, undefined);
  assert.deepEqual([...withoutLibass.engines.native.subtitleRendering!], ['text', 'pgs', 'vobsub', 'dvb']);
  assert.equal(withoutLibass.engines.native.embeddedAudioSwitching, true);
  assert.equal(probedDevice(withoutLibass).audioPassthrough, true);
  assert.ok(JSON.stringify(withoutLibass).length < 64 * 1024);

  const withLibass = deviceCapabilityDocument({native: {...boxFacts, libassAvailable: true} as never, appVersion: '0.1.0', device: box});
  assert.equal(capabilityDocumentProblem(withLibass), null);
  assert.equal(withLibass.engines.mpv, undefined);
  assert.deepEqual([...withLibass.engines.native.subtitleRendering!], ['text', 'pgs', 'vobsub', 'dvb', 'ass']);
});

test('unprobed Android Media3 codecs fall back conservatively to 1080p30 and never claim 4K60', () => {
  const unprobed = deviceCapabilityDocument({native: null, appVersion: '0.1.0', device: box});
  assert.equal(capabilityDocumentProblem(unprobed), null);
  for (const v of unprobed.engines.native.video!) {
    assert.ok(typeof v.maxWidth === 'number' && v.maxWidth <= 1920, `${v.codec} maxWidth must be <= 1920 when unprobed`);
    assert.ok(typeof v.maxHeight === 'number' && v.maxHeight <= 1080, `${v.codec} maxHeight must be <= 1080 when unprobed`);
    assert.ok(typeof v.maxFrameRate === 'number' && v.maxFrameRate <= 30, `${v.codec} maxFrameRate must be <= 30 when unprobed`);
  }

  const partialProbe = deviceCapabilityDocument({
    native: {...boxFacts, decoders: [{codec: 'hevc', hardware: true, profiles: ['main'], tenBit: false, hdr: []}]} as never,
    appVersion: '0.1.0',
    device: box,
  });
  const hevc = partialProbe.engines.native.video!.find(v => v.codec === 'hevc')!;
  assert.deepEqual([hevc.maxWidth, hevc.maxHeight, hevc.maxFrameRate], [1920, 1080, 30]);
});

test('Android Media3 advertises hdr10plus only when both display and codec report HDR10+', () => {
  const displayOnly = deviceCapabilityDocument({
    native: {...boxFacts, displayHdr: ['hdr10', 'hdr10plus']} as never,
    appVersion: '0.1.0',
    device: box,
  });
  assert.ok(!displayOnly.display?.dynamicRanges?.includes('hdr10plus'), 'display-only HDR10+ must not be advertised');
  assert.ok(displayOnly.engines.native.video!.every(v => !v.dynamicRanges?.includes('hdr10plus')));

  const codecOnly = deviceCapabilityDocument({
    native: {
      ...boxFacts,
      displayHdr: ['hdr10', 'hlg'],
      decoders: [{codec: 'hevc', hardware: true, maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, tenBit: true, hdr: ['hdr10', 'hdr10plus', 'hlg']}],
    } as never,
    appVersion: '0.1.0',
    device: box,
  });
  assert.ok(!codecOnly.display?.dynamicRanges?.includes('hdr10plus'));
  assert.ok(!codecOnly.engines.native.video!.find(v => v.codec === 'hevc')!.dynamicRanges?.includes('hdr10plus'), 'codec-only HDR10+ must not be advertised');

  const both = deviceCapabilityDocument({
    native: {
      ...boxFacts,
      displayHdr: ['hdr10', 'hdr10plus', 'hlg'],
      decoders: [{codec: 'hevc', hardware: true, maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, tenBit: true, hdr: ['hdr10', 'hdr10plus', 'hlg']}],
    } as never,
    appVersion: '0.1.0',
    device: box,
  });
  assert.ok(both.display?.dynamicRanges?.includes('hdr10plus'), 'display HDR10+ allowed when both display and codec support it');
  assert.ok(both.engines.native.video!.find(v => v.codec === 'hevc')!.dynamicRanges?.includes('hdr10plus'), 'codec HDR10+ allowed when both display and codec support it');
});

test('a codec Android decodes only in software is declared at what software keeps up with, or left out', () => {
  const light = deviceCapabilityDocument({native: boxFacts as never, appVersion: '0.1.0', device: box});
  assert.equal(light.engines.native.video!.find(v => v.codec === 'av1'), undefined, 'a 2 GB box does not keep up with software AV1');
  assert.ok(light.engines.native.transports!.every(t => !(t.video ?? []).includes('av1')));
  assert.equal(light.engines.native.video!.find(v => v.codec === 'hevc')!.maxWidth, 4096, 'the hardware decoder is untouched');

  const standard = deviceCapabilityDocument({native: {...boxFacts, memoryBytes: 4 * GiB} as never, appVersion: '0.1.0', device: box});
  const av1 = standard.engines.native.video!.find(v => v.codec === 'av1')!;
  assert.deepEqual([av1.maxWidth, av1.maxHeight, av1.maxFrameRate], [1920, 1080, 30]);
  assert.equal(av1.evidence, 'declared', 'an estimate, and marked as one');
});

test('a codec the receiver takes as a bitstream is still declared as decoded when the device decodes it', () => {
  const d = deviceCapabilityDocument({native: boxFacts as never, appVersion: '0.1.0', device: box});
  assert.ok(d.engines.native.audioPassthrough!.some(a => a.codec === 'ac3'));
  assert.ok(d.engines.native.audioPassthrough!.some(a => a.codec === 'dts'));
  assert.equal(d.engines.native.audio!.find(a => a.codec === 'ac3')?.maxChannels, 6, 'the device\'s own AC-3 decoder');
  assert.equal(d.engines.native.audio!.find(a => a.codec === 'dts'), undefined, 'no DTS decoder on the device: bitstream only');
  assert.ok(d.engines.native.audio!.every(a => !('passthrough' in a)));
});
