import test from 'node:test';
import assert from 'node:assert/strict';
import * as filterNamesCore from '@core/filter-value-names.ts';
import * as errorsCore from '@core/presentation/errors.ts';
import * as browseToolbarCore from '@core/presentation/browse-toolbar.ts';
import type {BrowseNode} from '@core/browse.ts';
import type {LibraryContentApi} from '@core/library-content.ts';
import {defaultI18n} from '@i18n';
import * as controllerModule from '../src/screens/browse/controller.ts';
import {createInputCadence} from '../src/screens/browse/input-cadence.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer, one, tree} from './helpers/interaction-harness.mjs';

const {BrowseController, chosenQuery} = controllerModule;
const settle = async () => {for (let n = 0; n < 8; n++) await new Promise<void>(resolve => setImmediate(resolve));};
const film = {id: 'film', kind: 'movie', title: 'Film', libraryId: 'lib', addedAt: '2026-11-12T00:00:00Z', images: {}, state: {}};
const api: LibraryContentApi = {request: async <T>(path: string) => {
  const url = new URL(path, 'https://server.test');
  if (url.pathname === '/v1/libraries/lib') return {id: 'lib', name: 'Films', kind: 'movies', views: [{kind: 'movie'}],
    sorts: [{id: 'title', order: 'asc'}, {id: 'added', order: 'desc'}], filters: [{id: 'genre', type: 'tag'}, {id: 'year', type: 'number'}, {id: 'title', type: 'string'}, {id: 'watched', type: 'boolean'}]} as T;
  if (url.pathname === '/v1/items') return {items: [film], total: 1} as T;
  if (url.pathname === '/v1/facets') return {facet: 'letter', values: [{value: 'F', count: 1}]} as T;
  throw Object.assign(new Error('not found'), {status: 404, code: 'not_found'});
}};
async function grid(predicates: readonly BrowseNode[] = []) {
  const controller = new BrowseController(api, {libraryId: 'lib', pivot: 'movies', ...(predicates.length ? {predicates} : {})}, () => true);
  await controller.load(); await settle();
  assert.equal(controller.getSnapshot().phase, 'ready', String(controller.getSnapshot().error));
  return controller;
}
const has = (value: string): BrowseNode => ({variant: 'predicate', field: 'genre', operator: 'contains-any', value: [value]}) as BrowseNode;
const values = (nodes: readonly BrowseNode[]) => nodes.map(node => 'field' in node ? `${node.field}:${JSON.stringify(node.value)}` : 'group');

test('a second choice made before the first one\'s titles arrive is added to it', async () => {
  const controller = await grid(), asked: (readonly BrowseNode[])[] = [];
  controller.routeQueries(query => {asked.push(query.predicates);});
  assert.equal(controller.setQuery([controller.parseNode({field: 'genre', operator: 'contains-any', value: ['Drama']})]), true);
  const waiting = controller.getSnapshot();
  assert.deepEqual(waiting.predicates, [], 'the titles on screen are still the old query\'s');
  assert.deepEqual(values(chosenQuery(waiting).predicates), ['genre:["Drama"]'], 'the control already shows the choice');
  controller.setQuery([...chosenQuery(waiting).predicates, controller.parseNode({field: 'year', operator: 'equals', value: 1999})], undefined, waiting);
  assert.deepEqual(values(asked.at(-1)!), ['genre:["Drama"]', 'year:1999']);
  // A new order alone keeps the filters still on their way.
  const sort = {field: 'added', direction: 'desc'} as never;
  controller.setQuery(chosenQuery(controller.getSnapshot()).predicates, sort);
  assert.deepEqual([values(asked.at(-1)!).length, chosenQuery(controller.getSnapshot()).sort], [2, sort]);
  controller.dropAsked();
  assert.deepEqual(chosenQuery(controller.getSnapshot()).predicates, [], 'an address that did not move shows the grid\'s own filters again');
  controller.dispose();
});

test('undoing a choice before it arrives leaves nothing on its way', async () => {
  const controller = await grid();
  controller.routeQueries(() => {});
  controller.setQuery([has('Drama')]);
  assert.ok(controller.getSnapshot().asked);
  controller.setQuery([]);
  assert.equal(controller.getSnapshot().asked, undefined);
  controller.dispose();
});

test('typed filter text stays in the field through its own request, and text typed meanwhile reaches the next grid', async context => {
  const first = await grid(), asked: (readonly BrowseNode[])[] = [];
  first.routeQueries(query => {asked.push(query.predicates);});
  const h = createRenderer(), reported: unknown[] = [];
  const fields = [{id: 'genre', labelKey: 'filter.field.genre', type: 'string', operators: ['equals'], controlHint: 'text'}];
  const mod = await componentModule(new URL('../src/screens/browse/Filters.tsx', import.meta.url), {
    react: h.react, '@i18n': {defaultI18n}, './controller': controllerModule, './input-cadence': {createInputCadence},
    '@core/filter-value-names.ts': filterNamesCore, '@core/presentation/errors.ts': errorsCore, '@core/presentation/browse-toolbar.ts': browseToolbarCore,
    '../../kit/browse': {FilterBuilder: 'FilterBuilder'},
  });
  let controller = first;
  const labels = {field: (f: {id: string}) => f.id, sort: () => '', quick: () => ''};
  const draw = () => tree(h.render(() => mod.useLibraryFilters({controller, model: {groups: [{id: 'title', fields}]}, labels, compact: false, open: true, canSaveView: false,
    onClose() {}, reportError: (error: unknown) => {reported.push(error);}}).children));
  const builder = () => {draw(); return one(draw(), 'FilterBuilder').props;};
  context.mock.timers.enable({apis: ['setTimeout']});
  const type = (value: string) => builder().onFieldChange('genre', {kind: 'text', value});
  type('star ');
  assert.equal(builder().fields.genre.value, 'star ');
  context.mock.timers.tick(250);
  assert.deepEqual(values(asked.at(-1)!), ['genre:"star"']);
  assert.equal(builder().fields.genre.value, 'star ', 'the field keeps what was typed while its titles are read');
  type('star w');
  // The first request answers: its grid replaces the one on screen.
  const second = await grid(asked[0]);
  second.routeQueries(query => {asked.push(query.predicates);});
  controller = second;
  assert.equal(builder().fields.genre.value, 'star w');
  context.mock.timers.tick(250);
  assert.deepEqual(values(asked.at(-1)!), ['genre:"star w"']);
  assert.deepEqual([asked.length, reported], [2, []]);
  // A grid nobody typed towards (Back, a link) takes nothing over.
  type('star wars');
  const other = await grid([has('Drama')]);
  other.routeQueries(query => {asked.push(query.predicates);});
  controller = other;
  assert.equal(builder().fields.genre.value, '');
  context.mock.timers.tick(250);
  assert.equal(asked.length, 2);
  h.dispose(); for (const each of [first, second, other]) each.dispose();
});
