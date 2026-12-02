import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '../../i18n/src/index.ts';

test('approved Search frame copy is present in the actual runtime catalogue', () => {
  for (const [key, drawn] of [
    ['next.search.browseByGenre', 'Browse by genre'],
    ['next.search.browseInstead', 'Browse instead'],
    ['next.search.preferToTalk', 'Voice search'],
    ['next.search.remoteMicrophoneHelp', 'Hold the microphone button on your remote to search by voice.'],
  ] as const) assert.equal(defaultI18n.t(key), drawn);
});
