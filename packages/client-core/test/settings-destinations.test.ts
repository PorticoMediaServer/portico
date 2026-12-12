import test from 'node:test';
import assert from 'node:assert/strict';
import {porticoPublicLinks} from '../src/public-links.ts';

test('public links are canonical https destinations with a trailing slash', () => {
  assert.ok(porticoPublicLinks.terms.startsWith('https://'));
  assert.ok(porticoPublicLinks.privacy.startsWith('https://'));
  assert.ok(porticoPublicLinks.terms.endsWith('/'));
  assert.ok(porticoPublicLinks.privacy.endsWith('/'));
  assert.ok(!porticoPublicLinks.terms.includes('m3u'));
});
