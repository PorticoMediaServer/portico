import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ReadingAnnotationService} from '@core/reading-annotation-service.ts';
import {componentModule} from '../helpers/component-harness.mjs';
import {all, createRenderer, one, tick, tree} from '../helpers/interaction-harness.mjs';

const entry = {id: 'mark', kind: 'highlight', location: {format: 'epub', cfi: 'epubcfi(/6/2)', progression: .1}, text: 'Words', note: 'Old', colour: 'yellow', createdAt: 1, updatedAt: 1};

/** The list as the reader draws it, over the real annotation service and a server that can refuse. */
async function notes() {
  const h = createRenderer(), sent: any[] = [], errors: unknown[] = [], server = {entries: [entry], revision: 1, refuse: undefined as unknown, unreadable: undefined as unknown};
  const port = {manifest: {sourceId: 'src', revision: 'rev', canAnnotate: true}, signal: new AbortController().signal,
    annotations: async () => {if (server.unreadable) throw server.unreadable; return {sourceId: 'src', sourceRevision: 'rev', revision: server.revision, entries: server.entries.map(row => ({...row})), nextCursor: ''};},
    mutateAnnotation: async (change: any) => {sent.push(change); if (server.refuse) throw server.refuse; server.revision++; server.entries = server.entries.map(row => row.id === change.id ? {...row, note: change.note} : row);}};
  const service = new ReadingAnnotationService(port as never, () => true);
  let snapshot: any = {status: 'ready', sourceId: 'src', sourceRevision: 'rev', toc: [], location: null, selection: null};
  const controller = {getSnapshot: () => snapshot, subscribe: () => () => {}, navigate: async () => {}};
  const screen = await componentModule(new URL('../../src/screens/read/ReaderAnnotations.tsx', import.meta.url), {react: h.react,
    '@i18n': {defaultI18n: {t: (key: string) => key, date: () => '', percent: String, number: String}},
    '../../kit/controls': {Button: 'Button'}, '../../kit/overlays/Dialog': {Dialog: 'Dialog'}, '../../kit/overlays': {Menu: 'Menu', MenuItem: 'MenuItem'},
    '../../kit/reader/ReaderPanel': {ReaderAnnotations: 'Highlights', ReaderBookmarks: 'Bookmarks', ReaderPanelEmpty: 'Empty', ReaderPanelSection: 'Section'}});
  await service.load();
  const signal = new AbortController().signal;
  const list = () => tree(h.render(() => screen.ReaderAnnotationList({kind: 'highlight', service, state: service.getSnapshot(), controller, reportError: (error: unknown) => errors.push(error), signal})));
  const button = (view: unknown, label: string) => all(view, 'Button').find((node: any) => String(node.props.children) === label);
  return {h, screen, server, sent, errors, service, controller, list, button, turn: () => {snapshot = {...snapshot, selection: null, location: {page: 2}};}};
}

test('a note whose save failed keeps its words and can be saved again', async t => {
  const f = await notes(); t.after(() => f.h.dispose());
  f.list(); one(f.list(), 'Highlights').props.entries[0].onMore({});
  all(f.list(), 'MenuItem').find((node: any) => String(node.props.children) === 'next.reader.annotationEdit').props.onSelect(); f.list();
  one(f.list(), 'textarea').props.onChange({currentTarget: {value: 'A long new note'}});
  f.server.refuse = f.server.unreadable = new Error('offline');
  const dialog = () => one(f.list(), 'Dialog'), save = () => f.button(tree(dialog().props.footer), 'next.reader.annotationSave');
  save().props.onClick(); await tick(); await tick();
  assert.equal(one(f.list(), 'textarea').props.value, 'A long new note'); assert.equal(save().props.disabled, true, 'nothing may be based on a list that could not be read');
  f.server.refuse = f.server.unreadable = undefined;
  one(f.list(), 'textarea').props.onChange({currentTarget: {value: 'A long new note, finished'}});
  await f.service.load(); assert.equal(save().props.disabled, false);
  save().props.onClick(); await tick(); await tick();
  assert.equal(f.server.entries[0].note, 'A long new note, finished'); assert.equal(all(f.list(), 'Dialog').length, 0, 'saved, so it closes');
});

test('turning the page after marking keeps the mark and leaves marking available; a refused mark is reported', async t => {
  const f = await notes(); t.after(() => f.h.dispose());
  const content = {...entry, id: 'new'}, at = f.controller.getSnapshot();
  const saved = f.screen.changeAnnotation(f.service, content, {revision: 1, signal: new AbortController().signal, isCurrent: () => f.controller.getSnapshot() === at});
  f.turn(); f.server.entries = [...f.server.entries, content];
  assert.equal(await saved, true); assert.equal(f.service.getSnapshot().revision, 2); assert.equal(f.service.getSnapshot().error, undefined);
  f.server.refuse = new Error('refused');
  await assert.rejects(f.screen.changeAnnotation(f.service, {...entry, id: 'other'}, {revision: 2, signal: new AbortController().signal, isCurrent: () => true}), /refused/);
  assert.equal(f.service.getSnapshot().revision, 2, 'marking stays available after a refusal');
});
