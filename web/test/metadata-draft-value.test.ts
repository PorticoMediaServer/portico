import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import type {RepairData} from '../../packages/client-core/src/metadata-repair.ts';
import {metadataDraftValue, patchMetadataDraft, rebaseMetadataDraft} from '../src/screens/metadata/draft-value.ts';

test('lock-only list edits preserve the displayed saved values', () => {
  const data = {schema: [{field: 'genres', type: 'list'}, {field: 'title', type: 'text'}],
    snapshot: {fields: {genres: {value: '', values: ['Drama', 'Science fiction']}, title: {value: 'Dune'}}}} as unknown as RepairData;
  assert.equal(metadataDraftValue(data, 'genres'), 'Drama, Science fiction');
  assert.equal(metadataDraftValue(data, 'title'), 'Dune');
  assert.equal(metadataDraftValue(data, 'missing'), '');
  assert.equal(metadataDraftValue(null, 'genres'), '');
});

test('editing locks the value and explicit unlock retains that edited value', () => {
  const data = {schema: [{field: 'title', type: 'text'}], snapshot: {fields: {title: {value: 'Dune', locked: false}}}} as unknown as RepairData;
  const edited = patchMetadataDraft(data, 'title', undefined, {value: 'Dune: Part One'});
  assert.deepEqual(edited, {value: 'Dune: Part One', locked: true});
  assert.deepEqual(patchMetadataDraft(data, 'title', edited, {locked: false}), {value: 'Dune: Part One', locked: false});
});

test('a list lock toggle retains saved list values', () => {
  const data = {schema: [{field: 'tags', type: 'list'}], snapshot: {fields: {tags: {value: '', values: ['Space', 'Desert'], locked: false}}}} as unknown as RepairData;
  assert.deepEqual(patchMetadataDraft(data, 'tags', undefined, {locked: true}), {value: 'Space, Desert', values: ['Space', 'Desert'], locked: true});
});

test('list values containing commas survive lock-only and chip edits intact', () => {
  const data = {schema: [{field: 'tags', type: 'list'}], snapshot: {fields: {tags: {value: '', values: ['Rock, classic'], locked: false}}}} as unknown as RepairData;
  const locked = patchMetadataDraft(data, 'tags', undefined, {locked: true});
  assert.deepEqual(locked.values, ['Rock, classic']);
  assert.deepEqual(patchMetadataDraft(data, 'tags', locked, {values: ['Rock, classic', 'Road trip']}).values, ['Rock, classic', 'Road trip']);
});

test('edits survive a save someone else got in before: theirs is shown, yours is still waiting', () => {
  const read = (title: string, year: string, genres: string[], schema = ['title', 'year', 'genres']) => ({
    schema: schema.map(field => ({field, type: field === 'genres' ? 'list' : 'text'})),
    snapshot: {fields: {title: {value: title, locked: false}, year: {value: year, locked: false}, genres: {value: '', values: genres, locked: false}}},
  }) as unknown as RepairData;
  const before = read('Dune', '2020', ['Drama']), after = read('Dune: Part One', '2021', ['Drama', 'Adventure']);
  const draft = {title: patchMetadataDraft(before, 'title', undefined, {value: 'Dune (2021)'}), year: patchMetadataDraft(before, 'year', undefined, {locked: true}),
    genres: patchMetadataDraft(before, 'genres', undefined, {values: ['Science fiction']})};
  const kept = rebaseMetadataDraft(before, after, draft);
  assert.deepEqual(kept.title, {value: 'Dune (2021)', locked: true});
  assert.deepEqual(kept.year, {value: '2021', locked: true}, 'a lock alone holds the value the title has now');
  assert.deepEqual(kept.genres!.values, ['Science fiction']); assert.equal(kept.genres!.value, 'Science fiction');
  assert.deepEqual(Object.keys(rebaseMetadataDraft(before, read('Dune', '2020', [], ['title']), draft)), ['title'], 'a field the title no longer has is dropped');
});
