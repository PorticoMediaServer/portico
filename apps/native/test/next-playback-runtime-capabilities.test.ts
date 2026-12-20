/** Capability documents for Apple and Android single-engine players, and feature parsing.
 * The checks use the shared package's admission rules (`capabilityDocumentProblem`), matching the server. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {deviceCapabilityDocument, probedDevice} from '../src-next/platform/playback/capability-document.ts';
import {nativeEngineFeatures, parseEngineFeatures} from '../src-next/platform/playback/engine-features.ts';
import {capabilityDocumentProblem} from '../../../packages/client-core/src/client-profile.ts';

const documentProblem = capabilityDocumentProblem;

const nativeFacts = {
  model: 'AppleTV14,1',
  osVersion: '26.1',
  hardwareDecode: {hevc: true, av1: false, dolbyVision: true},
  hdrModes: {hdr10: true, hlg: true, dolbyVision: true},
  eligibleForHDRPlayback: true,
  screen: {width: 3840, height: 2160, maxFrameRate: 60},
  audio: {maxOutputChannels: 8, route: 'hdmi', spatial: false},
};
const tv = {television: true, pad: false, osVersion: '26.1'};

test('the Apple capability document carries the native profile, screen, output, and overrides', () => {
  const d = deviceCapabilityDocument({native: nativeFacts, appVersion: '0.1.0', device: tv});
  assert.equal(documentProblem(d), null);
  assert.equal(d.version, 2);
  assert.equal(d.engineSetting, 'automatic');
  assert.equal(d.client.form, 'tv');
  assert.equal(d.client.family, 'apple');
  assert.equal(d.engines.native.name, 'avplayer');
  assert.equal(d.engines.mpv, undefined);
  assert.deepEqual([...d.engines.native.subtitleRendering!], ['text']);
  assert.equal(d.engines.native.embeddedAudioSwitching, true);
  assert.equal(d.engines.native.toneMapsHdr, true, 'AVPlayer with hardware HEVC tone-maps for a standard-range screen');
  assert.deepEqual(d.engines.native.video!.find(v => v.codec === 'hevc')!.codecTags, ['hvc1', 'dvh1']);
  assert.ok(!d.engines.native.transports!.find(t => t.transport === 'direct')!.containers!.includes('mkv'));
  assert.deepEqual(d.display, {width: 3840, height: 2160, dynamicRanges: ['sdr', 'hdr10', 'hlg', 'dolby_vision'], maxFrameRate: 60});
  assert.deepEqual(d.audioOutput, {route: 'hdmi', maxChannels: 8, spatial: false});
  assert.ok(d.audioDecode!.some(a => a.codec === 'flac'));
  assert.deepEqual(d.overrides, {forceStereo: false, disablePassthrough: false, disableHdr: false});
  assert.deepEqual(probedDevice(d), {audioPassthrough: false, hdr: true});
});

test('the viewer\'s overrides travel in the document', () => {
  const d = deviceCapabilityDocument({overrides: {forceStereo: true, disableHdr: true}, native: nativeFacts, appVersion: '0.1.0', device: tv});
  assert.equal(documentProblem(d), null);
  assert.equal(d.engineSetting, 'automatic');
  assert.equal(d.engines.mpv, undefined);
  assert.deepEqual(d.overrides, {forceStereo: true, disablePassthrough: false, disableHdr: true});
});

test('an unprobed Apple tablet claims only conservative native defaults', () => {
  const d = deviceCapabilityDocument({native: null, appVersion: '0.1.0', device: {television: false, pad: true}});
  assert.equal(documentProblem(d), null);
  assert.equal(d.engines.mpv, undefined);
  assert.equal(d.engineSetting, 'automatic');
  assert.equal(d.client.form, 'tablet');
  assert.ok(!d.engines.native.toneMapsHdr, 'nothing probed: nothing claimed');
});

test('an Android/Fire TV device publishes single-engine Media3 with bitmap subtitles and optional libass ASS', () => {
  const d = deviceCapabilityDocument({native: null, appVersion: '0.1.0', device: {television: true, pad: false, family: 'firetv'}});
  assert.equal(documentProblem(d), null);
  assert.equal(d.client.family, 'firetv');
  assert.equal(d.engines.native.name, 'exoplayer');
  assert.deepEqual([...d.engines.native.subtitleRendering!], ['text', 'pgs', 'vobsub', 'dvb']);
  assert.equal(d.engineSetting, 'automatic');
  assert.equal(d.engines.mpv, undefined);

  const withAss = deviceCapabilityDocument({
    native: {libassAvailable: true} as never,
    appVersion: '0.1.0',
    device: {television: true, pad: false, family: 'firetv'},
  });
  assert.equal(documentProblem(withAss), null);
  assert.deepEqual([...withAss.engines.native.subtitleRendering!], ['text', 'pgs', 'vobsub', 'dvb', 'ass']);
  assert.equal(withAss.engines.mpv, undefined);
});

test('parseEngineFeatures reads native engine capabilities safely', () => {
  assert.deepEqual(parseEngineFeatures(undefined), nativeEngineFeatures);
  const parsed = parseEngineFeatures({
    pictureInPicture: false,
    airPlayVideo: false,
    liveChannels: true,
    musicSessions: true,
    audioTrackSwitching: true,
    subtitleRendering: ['text', 'ass', 'pgs', 'vobsub', 'dvb', 'smell'],
    chapters: true,
  });
  assert.equal(parsed.pictureInPicture, false);
  assert.equal(parsed.airPlayVideo, false);
  assert.equal(parsed.audioTrackSwitching, true);
  assert.deepEqual(parsed.subtitleRendering, ['text', 'ass', 'pgs', 'vobsub', 'dvb']);
  assert.equal(parseEngineFeatures({pictureInPicture: 'no'}).pictureInPicture, true, 'a value of the wrong type falls back');
});
