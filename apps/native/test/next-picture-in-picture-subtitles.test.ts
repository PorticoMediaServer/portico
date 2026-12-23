import test from 'node:test';
import assert from 'node:assert/strict';
import {Platform} from 'react-native';
import {NativeExternalPresentation} from '../src-next/platform/playback/runtime-external.ts';

const fence = {kind: 'queue', sessionId: 'session', itemId: 'item', entryId: 'entry', generation: 1} as any;
const lifetime = () => ({signal: new AbortController().signal, isCurrent: () => true});

/** A film with a subtitle this app draws, on a presentation the engine has named. */
function film() {
  const changes: any[] = [];
  let generation = 1;
  const binding = () => ({lease: 'lease', intentId: 1, sessionId: 'session', generation, itemId: 'item'});
  const session = () => ({id: 'session', kind: 'vod', versionId: 'version', generation, queue: {queueId: 'queue', entryId: 'entry'},
    presentation: {generation, audioTrackId: 'audio', subtitle: {trackId: 'track', delivery: generation === 1 ? 'device' : 'burn'}, subtitles: []}});
  const resource = {id: 'track', sourceId: 'source', enabled: true, retired: false, deliveries: []};
  const external = new NativeExternalPresentation({pictureInPictureControls: true, autoPictureInPicture: () => true, isRetired: () => false, active: () => true,
    matches: () => true, startEpoch: () => 1, lease: () => 'lease', currentSession: session,
    subtitles: () => ({plan: {mode: 'track', renderer: 'client', sessionId: 'session', generation, sourceId: 'source', offsetUs: '0', selected: resource, resources: [resource]}}),
    playback: {getSnapshot: () => ({intentId: 1, itemId: 'item', phase: 'ready', session: {id: 'session', generation}})},
    path: {controller: {getSnapshot: () => ({observation: {generation, positionMs: 1000, state: 'playing'}})}},
    queue: {currentSession: session, getSnapshot: () => ({view: {queue: {id: 'queue', currentEntryId: 'entry', currentPlaybackId: 'session'}}}),
      changePlayback: async (choices: unknown) => {changes.push(choices); generation = 2; return session();}},
    snapshot: () => ({externalPresentationBinding: binding()}), subscribe: () => () => {}, publish: () => {}} as any);
  return {external, changes};
}
async function on<T>(os: string, run: () => Promise<T>): Promise<T> {
  const previous = Platform.OS;
  (Platform as {OS: string}).OS = os;
  try {return await run();} finally {(Platform as {OS: string}).OS = previous;}
}

test('Picture in Picture on Android keeps the session, because its window shows the subtitles this app draws', () => on('android', async () => {
  const f = film();
  assert.equal(await f.external.requestPictureInPicture(fence, lifetime()), true);
  assert.deepEqual(f.changes, []);
}));

test('Picture in Picture on Apple still burns in subtitles its window cannot draw', () => on('ios', async () => {
  const f = film();
  assert.equal(await f.external.requestPictureInPicture(fence, lifetime()), true);
  assert.deepEqual(f.changes, [{subtitleTrackId: 'track', subtitleDelivery: 'burn', subtitleOffsetMs: 0}]);
}));
