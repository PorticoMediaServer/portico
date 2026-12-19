import test from 'node:test';
import assert from 'node:assert/strict';
import {foregroundArtwork} from '../src/artwork/media-sources.ts';

test('a picture address from the rebuilt server is canonicalized onto the 2 sharp tiers (small or large)', () => {
  const identity = {serverId: 'srv', viewerId: 'prf', authorityKey: 'key'};
  const poster = foregroundArtwork('/v1/images/1349d1964a87981e', 380, 2 / 3, identity);
  assert.equal(poster?.url, '/v1/images/1349d1964a87981e?size=small');
  assert.equal(foregroundArtwork('/v1/images/1349d1964a87981e', 400, 2 / 3, identity)?.url, poster?.url, 'cards share the exact canonical small URL');
  assert.equal(foregroundArtwork('/v1/images/1349d1964a87981e', 1280, 16 / 9, identity)?.url, '/v1/images/1349d1964a87981e?size=large');
  assert.equal(foregroundArtwork('/v1/images/1349d1964a87981e', 1920, 16 / 9, identity)?.url, '/v1/images/1349d1964a87981e?size=large', 'backdrops share the exact canonical large URL');
  assert.equal(foregroundArtwork('/v1/images/1349d1964a87981e', 920, 3, identity, 'small')?.url, '/v1/images/1349d1964a87981e?size=small', 'clearlogos can pin strictly to small');
  // The server names its pictures; an address of any other shape is not fetched.
  assert.equal(foregroundArtwork('/v1/images/../admin', 380, 1, identity), undefined);
  assert.equal(foregroundArtwork('https://elsewhere.test/v1/images/abc', 380, 1, identity), undefined);
});
