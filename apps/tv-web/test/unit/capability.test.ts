import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setShowsHdr, tvWebCapabilityDocument, type TvWebCapabilityInput} from '../../src/media/capability.ts';
import {capabilityDocumentProblem, webDeclaredProfile, type CapabilityDocument} from '../../../../packages/client-core/src/client-profile.ts';

const declared = (): CapabilityDocument => {
  const document = webDeclaredProfile({family: 'tv-web', form: 'tv', platform: 'webos', os: 'web', app: 'portico-tv-web', engine: 'hls.js'});
  return {...document, engines: {native: {...document.engines.native, audioPassthrough: [{codec: 'ac3', maxChannels: 6}, {codec: 'eac3', maxChannels: 8}]}}};
};

const probed = (): CapabilityDocument => ({
  version: 2,
  client: {family: 'tv-web', form: 'tv'},
  display: {width: 3840, height: 2160, dynamicRanges: ['sdr']},
  audioOutput: {maxChannels: 2},
  engines: {native: {
    name: 'hls.js', evidence: 'probed',
    video: [
      {codec: 'h264', profiles: ['high'], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, dynamicRanges: ['sdr'], evidence: 'probed'},
      {codec: 'hevc', profiles: ['main10'], bitDepths: [8, 10], maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, dynamicRanges: ['sdr', 'hdr10'], evidence: 'probed'},
    ],
    audio: [{codec: 'aac', maxChannels: 2, evidence: 'probed'}, {codec: 'eac3', maxChannels: 8, evidence: 'probed'}],
    transports: [{transport: 'hls_fmp4', containers: ['fmp4'], video: ['h264', 'hevc'], audio: ['aac', 'eac3']}],
  }},
});

const input = (overrides: Partial<TvWebCapabilityInput> = {}): TvWebCapabilityInput => ({
  declared: declared(), info: {}, probed: null, transmuxesTs: true, engine: {name: 'hls.js', version: '1.7.2'}, appVersion: '0.1.0', ...overrides,
});

test('with nothing probed, the floor: H.264 and AAC over HLS, stereo, a TV', () => {
  const document = tvWebCapabilityDocument(input());
  assert.equal(capabilityDocumentProblem(document), null);
  assert.equal(document.client.form, 'tv');
  assert.equal(document.client.appVersion, '0.1.0');
  const native = document.engines.native;
  assert.equal(native.evidence, 'declared');
  assert.deepEqual(native.video?.map(codec => codec.codec), ['h264']);
  assert.deepEqual(native.transports?.map(transport => transport.transport), ['hls_fmp4', 'hls_ts']);
  assert.equal(document.audioOutput?.maxChannels, 2);
  assert.deepEqual(native.audioPassthrough, []);
});

test('direct play is never offered: the stream readers play HLS only', () => {
  const document = tvWebCapabilityDocument(input({probed: probed()}));
  assert.ok(!document.engines.native.transports?.some(transport => transport.transport === 'direct'));
});

test('MPEG-TS is offered only when every stream reader in use turns it into fragmented MP4', () => {
  const document = tvWebCapabilityDocument(input({transmuxesTs: false}));
  assert.deepEqual(document.engines.native.transports?.map(transport => transport.transport), ['hls_fmp4']);
});

test('the probe\'s codecs replace the floor, and its fragmented MP4 codecs are the stream\'s', () => {
  const document = tvWebCapabilityDocument(input({probed: probed()}));
  const native = document.engines.native;
  assert.equal(native.evidence, 'probed');
  assert.deepEqual(native.video?.map(codec => codec.codec), ['h264', 'hevc']);
  assert.deepEqual(native.transports?.[0]?.video, ['h264', 'hevc']);
  assert.deepEqual(native.transports?.[0]?.audio, ['aac', 'eac3']);
});

test('passthrough only for formats the set passes on and the stream can carry', () => {
  const document = tvWebCapabilityDocument(input({probed: probed(), info: {audio: {maxChannels: 8, passthrough: ['ac3', 'eac3']}}}));
  // AC-3 is not in the probed stream audio; E-AC-3 is.
  assert.deepEqual(document.engines.native.audioPassthrough?.map(format => format.codec), ['eac3']);
  assert.equal(document.audioOutput?.route, 'hdmi');
  assert.equal(document.audioOutput?.maxChannels, 8);
  const none = tvWebCapabilityDocument(input({probed: probed(), info: {audio: {maxChannels: 2}}}));
  assert.deepEqual(none.engines.native.audioPassthrough, []);
  assert.equal(none.audioOutput?.route, undefined);
});

test('the set\'s own display and HDR answers win over the probe', () => {
  const info = {display: {width: 1920, height: 1080, hdr: {hdr10: true, hlg: true, dolbyVision: false}}};
  assert.equal(setShowsHdr(info), true);
  assert.equal(setShowsHdr({display: {width: 1920, height: 1080, hdr: {hdr10: false, hlg: false, dolbyVision: false}}}), false);
  const document = tvWebCapabilityDocument(input({probed: probed(), info}));
  assert.equal(document.display?.width, 1920);
  assert.deepEqual(document.display?.dynamicRanges, ['sdr', 'hdr10', 'hlg']);
});

test('output channels stay between stereo and 7.1', () => {
  assert.equal(tvWebCapabilityDocument(input({info: {audio: {maxChannels: 16}}})).audioOutput?.maxChannels, 8);
  assert.equal(tvWebCapabilityDocument(input({info: {audio: {maxChannels: 1}}})).audioOutput?.maxChannels, 2);
});

test('a probe the server would refuse is left out, and the floor stands', () => {
  const broken = probed();
  broken.engines.native.video = [{codec: 'h264', maxWidth: -5, evidence: 'probed'} as never];
  const document = tvWebCapabilityDocument(input({probed: broken}));
  assert.equal(capabilityDocumentProblem(document), null);
});
