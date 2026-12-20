import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeOfflineTracks} from '../src-next/platform/playback/offline-tracks.ts';
import type {StoredSubtitle} from '../src-next/platform/offline-subtitle-files.ts';

const binding = {intentId: 1, sessionId: 'local:copy:1', generation: 1};
const directory = 'file:///Downloads/copy/';
const subtitle = (patch: Partial<StoredSubtitle> = {}): StoredSubtitle => ({id: 'captions', revision: 4, language: 'en', title: 'English',
  default: true, forced: false, format: 'vtt', url: directory + 'extras/sub-captions-4.vtt', ...patch});
function tracks(subtitles: readonly StoredSubtitle[] = [subtitle()]) {
  return new NativeOfflineTracks({entryId: 'copy', itemId: 'movie', playId: 'play', fileUrl: directory + 'media', durationSeconds: 100, startSeconds: 0,
    extras: {subtitles, backdropUrl: ''}}, binding);
}

test('saved VTT selection and timing use the local file and remain one playback choice', () => {
  const local = tracks(); local.configure('native', 'one', ['text']);
  assert.equal(local.getSnapshot().subtitles.length, 1); assert.equal(local.getSnapshot().subtitleTrackId, null);
  local.choose({subtitleTrackId: 'captions', subtitleOffsetMs: 1500});
  const command = local.subtitleCommand({size: 'medium'}, true);
  assert.equal(command.documentUrl, subtitle().url); assert.equal(command.offsetUs, '1500000'); assert.equal(command.localSessionOffsetUs, '1500000'); assert.equal(command.resourceRevision, 4);
  assert.deepEqual(command.binding, binding); assert.equal(command.origin, 'sidecar');
  assert.equal(local.subtitleCommand({}, false).mode, 'off');
  assert.equal(local.subtitleCommand({}, true).documentUrl, subtitle().url);
  local.choose({subtitleTrackId: null}); assert.equal(local.subtitleCommand({}, true).mode, 'off'); assert.equal(local.getSnapshot().subtitleOffsetMs, 0);
  assert.equal(tracks().getSnapshot().subtitleTrackId, null, 'nothing is remembered per title');
});

test('a saved rich original retains its plain reading fallback and delivers its fonts when native supports ASS', () => {
  const local = tracks([subtitle({format: 'ass', url: directory + 'extras/sub.ass', textUrl: directory + 'extras/sub.vtt',
    fonts: [{name: 'font0', url: directory + 'extras/font0'}, {name: 'foreign', url: 'https://invalid.test/font'}]})]);
  local.configure('native', 'one', ['text']); local.choose({subtitleTrackId: 'captions'});
  assert.equal(local.subtitleCommand({}, true).documentUrl, directory + 'extras/sub.vtt');
  assert.equal(local.requiredRendering(), 'ass');
  local.configure('native', 'two', ['text', 'ass']);
  assert.equal(local.subtitleCommand({}, true).localSessionOffsetUs, '0');
  assert.deepEqual(local.subtitleCommand({}, true).render, {kind: 'ass', url: directory + 'extras/sub.ass', fonts: [{name: 'font0', url: directory + 'extras/font0'}]});
  assert.equal(local.subtitleCommand({}, true).documentUrl, directory + 'extras/sub.vtt', 'the saved plain reading remains available if the rich renderer refuses');
});

test('an engine without local timing support keeps the saved correction and refuses an ignored offset', () => {
  const local = tracks(); local.configure('native', 'apple', ['text'], ['text'], false);
  local.choose({subtitleTrackId: 'captions'});
  assert.equal(local.getSnapshot().subtitleTimingSupported, false);
  assert.equal(local.subtitleCommand({}, true).offsetUs, '0');
  assert.throws(() => local.choose({subtitleOffsetMs: 500}));
  local.choose({subtitleOffsetMs: 0});
  assert.equal(local.getSnapshot().subtitleOffsetMs, 0);
});

test('a failed local subtitle is reported without failing media and clears on success or Off', () => {
  const local = tracks(); local.configure('native', 'one', ['text']);
  assert.equal(local.accept({type: 'subtitleStatus', error: 'not loaded'}), undefined);
  local.choose({subtitleTrackId: 'captions'});
  assert.equal(local.accept({type: 'subtitleStatus', error: 'not loaded'}), 'changed');
  assert.equal(local.getSnapshot().subtitleError, true);
  assert.equal(local.getSnapshot().subtitleTrackId, 'captions');
  local.accept({type: 'subtitleStatus', error: ''}); assert.equal(local.getSnapshot().subtitleError, undefined);
  local.accept({type: 'subtitleStatus', error: 'not loaded'});
  local.choose({subtitleTrackId: null}); assert.equal(local.getSnapshot().subtitleError, undefined);
});

test('image captions require a real available renderer and deliver companion files when native supports VobSub', () => {
  const local = tracks([subtitle({format: 'vobsub', url: directory + 'extras/sub.idx'})]);
  local.configure('native', 'one', ['text']); assert.equal(local.getSnapshot().subtitles[0]!.unavailable, true);
  assert.throws(() => local.choose({subtitleTrackId: 'captions'}));
  local.configure('native', 'two', ['text', 'vobsub']); local.choose({subtitleTrackId: 'captions'});
  assert.equal(local.requiredRendering(), 'vobsub');
  assert.deepEqual(local.subtitleCommand({}, true).render, {kind: 'vobsub', url: directory + 'extras/sub.idx', companionUrl: directory + 'extras/sub.sub'});
});

test('files outside the admitted download and ambiguous identities are never offered', () => {
  const local = tracks([subtitle(), subtitle(), subtitle({id: 'remote', url: 'https://invalid.test/sub.vtt'}),
    subtitle({id: 'other-copy', url: 'file:///Downloads/other/sub.vtt'}), subtitle({id: 'query', url: directory + 'extras/sub.vtt?request=1'}),
    subtitle({id: 'encoded-escape', url: directory + 'extras/%2f..%2f..%2fother/sub.vtt'}),
    subtitle({id: 'valid', textUrl: 'https://invalid.test/fallback.vtt'})]);
  local.configure('native', 'one', ['text']); assert.deepEqual(local.getSnapshot().subtitles.map(track => track.id), ['valid']);
  for (const choice of [{subtitleTrackId: 'remote'}, {subtitleTrackId: 'captions'}, {quality: {mode: 'original'}}, {subtitleOffsetMs: Infinity}, {subtitleOffsetMs: 600_001}])
    assert.throws(() => local.choose(choice as any));
});

test('offline Media3 selection names its exact catalogue and an opaque actual track', () => {
  const local = tracks(); local.configure('native', 'one', ['text']);
  const fact = {type: 'mediaInfo', audioTrackCatalogRevision: 3, audioTracks: [{id: 'track-10', codec: 'aac', selected: true}, {id: 'track-11', codec: 'aac'}]};
  local.accept(fact); local.choose({audioTrackId: 'track-11'}); const command = local.localAudioCommand()!;
  assert.equal(command.catalogRevision, 3); assert.equal(command.trackId, 'track-11'); assert.equal(local.audioCommand(), null);
  const applied = {type: 'localAudioTrackApplied', audioTrackRevision: command.revision, catalogRevision: 3, trackId: 'track-11'};
  assert.equal(local.accept({...applied, catalogRevision: 2}), undefined); assert.equal(local.getSnapshot().audioTrackId, 'track-10');
  assert.equal(local.accept(applied), 'changed'); assert.equal(local.getSnapshot().audioTrackId, 'track-11');
  local.accept({...fact, audioTrackCatalogRevision: 4}); assert.equal(local.localAudioCommand(), null);
  assert.equal(local.accept(applied), undefined, 'old inventory cannot settle a new catalogue');
});

test('invalid opaque native tracks are rejected without display-text sanitization', () => {
  const local = tracks(); local.configure('native', 'new', ['text']);
  const native = local.getSnapshot();
  for (const id of ['track\u0000-id', 'x'.repeat(513)]) {
    local.accept({type: 'mediaInfo', audioTrackCatalogRevision: 1, audioTracks: [{id}]});
    assert.equal(local.getSnapshot(), native, 'an opaque native identity must never be changed by display-text sanitization');
  }
});

const sourceTrack = (trackId: string) => ({container: 'isobmff', trackId});
const nativeInventory = (revision = 3) => ({type: 'mediaInfo', audioTrackCatalogRevision: revision, audioTracks: [
  {id: 'native-first', selected: true, language: 'en', title: 'Same', sourceTrackIdentity: sourceTrack('137')},
  {id: 'native-second', language: 'en', title: 'Same', sourceTrackIdentity: sourceTrack('902')},
]});

test('a proven source choice survives native instance replacement with revision-bound readback', () => {
  const local = tracks(); local.configure('native', 'native-one', ['text']); local.accept(nativeInventory());
  local.choose({audioTrackId: 'native-second'}); const original = local.localAudioCommand()!;
  local.accept({type: 'localAudioTrackApplied', audioTrackRevision: original.revision, catalogRevision: 3, trackId: original.trackId});
  local.configure('native', 'native-two', ['text']);
  local.accept({type: 'mediaInfo', audioTrackCatalogRevision: 1, audioTracks: []});
  assert.equal(local.localAudioCommand(), null, 'empty preparing catalogue is not an identity mapping');
  local.accept({...nativeInventory(1), audioTracks: nativeInventory().audioTracks.slice().reverse().map((track, i) => ({...track, id: `replacement-${i}`}))});
  const replacement = local.localAudioCommand()!;
  assert.ok(replacement.revision > original.revision); assert.equal(replacement.catalogRevision, 1); assert.equal(replacement.trackId, 'replacement-0');
  assert.equal(local.audioCommand(), null); assert.equal(local.getSnapshot().audioTrackId, undefined);
  local.accept({type: 'localAudioTrackApplied', audioTrackRevision: replacement.revision, catalogRevision: 3, trackId: replacement.trackId});
  assert.equal(local.getSnapshot().audioTrackId, undefined);
  local.accept({type: 'localAudioTrackApplied', audioTrackRevision: replacement.revision, catalogRevision: 1, trackId: replacement.trackId});
  assert.equal(local.getSnapshot().audioTrackId, replacement.trackId);
  assert.equal(tracks().localAudioCommand(), null, 'a new playback has no title-level memory');
});

test('proof is optional and malformed source IDs never substitute for it', () => {
  for (const bad of [undefined, null, '902', {container: 'matroska', trackId: '902'}, sourceTrack('0902'), sourceTrack('2147483648'),
    sourceTrack('0'), sourceTrack('902\u0000'), {...sourceTrack('902'), ordinal: 1}]) {
    const local = tracks(); local.configure('native', 'one', ['text']);
    local.accept({...nativeInventory(), audioTracks: nativeInventory().audioTracks.map(track => ({...track, sourceTrackIdentity: bad}))});
    local.choose({audioTrackId: 'native-second'}); local.configure('native', 'two', ['text']);
    assert.equal(local.accept(nativeInventory(1)), 'changed'); assert.equal(local.localAudioCommand(), null);
    assert.equal(local.getSnapshot().audioTrackId, 'native-first', 'the replacement reports its actual selection without claiming retention');
  }
});

test('native catalogue changes re-resolve source proof and surface failure cleanly', () => {
  const local = tracks(); local.configure('native', 'one', ['text']); local.accept(nativeInventory());
  local.choose({audioTrackId: 'native-second'}); const original = local.localAudioCommand()!;
  local.accept({type: 'localAudioTrackApplied', audioTrackRevision: original.revision, catalogRevision: 3, trackId: original.trackId});
  local.configure('native', 'two', ['text']); local.accept(nativeInventory()); const native = local.localAudioCommand()!;
  local.accept(nativeInventory(4)); const refreshed = local.localAudioCommand()!;
  assert.equal(refreshed.catalogRevision, 4); assert.ok(refreshed.revision > native.revision);
  local.accept({type: 'localAudioTrackApplied', audioTrackRevision: native.revision, catalogRevision: 3, trackId: native.trackId});
  assert.equal(local.getSnapshot().audioTrackId, undefined);
  assert.equal(local.accept({type: 'localAudioTrackFailed', audioTrackRevision: refreshed.revision, catalogRevision: 4, trackId: refreshed.trackId}), 'failed');
  local.configure('native', 'three', ['text']); local.accept(nativeInventory()); assert.equal(local.localAudioCommand(), null);
});

test('an empty settled replacement inventory fails a retained choice after preparation', () => {
  const local = tracks(); local.configure('native', 'one', ['text']); local.accept(nativeInventory()); local.choose({audioTrackId: 'native-second'});
  local.configure('native', 'two', ['text']);
  const empty = {type: 'mediaInfo', audioTrackCatalogRevision: 1, audioTracks: []};
  assert.equal(local.accept(empty), 'changed'); assert.equal(local.localAudioCommand(), null);
  local.accept({type: 'ready'});
  assert.equal(local.accept(empty), 'failed'); assert.equal(local.localAudioCommand(), null);
});

test('loss of current producer proof retires retention without inventing another identity', () => {
  const local = tracks(); local.configure('native', 'one', ['text']); local.accept(nativeInventory()); local.choose({audioTrackId: 'native-second'});
  local.accept({...nativeInventory(), audioTracks: nativeInventory().audioTracks.map(track => ({...track, sourceTrackIdentity: undefined}))});
  assert.equal(local.localAudioCommand()!.trackId, 'native-second', 'the current engine command still names its real token');
  local.configure('native', 'two', ['text']); local.accept(nativeInventory(4));
  assert.equal(local.localAudioCommand(), null, 'a retired proof cannot be revived by a replacement instance');
});
