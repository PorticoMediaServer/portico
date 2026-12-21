import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {generate} from '../../scripts/licences.ts';
import {serialiseLicenceData} from '../../../../packages/client-core/src/licences/inventory.ts';

test('the licence notices the app shows are those of the packages it ships', () => {
  const shipped = readFileSync(new URL('../../src/generated/licences.json', import.meta.url), 'utf8');
  assert.equal(shipped, serialiseLicenceData(generate()), 'run: node --experimental-strip-types apps/tv-web/scripts/licences.ts');
});
