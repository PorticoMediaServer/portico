import test from 'node:test';
import assert from 'node:assert/strict';
import {ReadingAnnotationService} from '../src/reading-annotation-service.ts';
import type {ReadingAnnotation, ReadingAnnotationMutation, ReadingAnnotationsPage} from '../src/reading-annotations.ts';

const mark = (id: string, note = '') => ({id, kind: 'highlight' as const, location: {format: 'epub', cfi: 'epubcfi(/6/2)', progression: 0.1}, text: 'words', note, colour: 'yellow' as const});

/** A book whose server keeps what it is sent; `answer` and `list` stand in for the network. */
function book(options: {answer?: (request: ReadingAnnotationMutation, apply: () => void) => Promise<void> | void; list?: () => void} = {}) {
  const entries = new Map<string, ReadingAnnotation>(); let revision = 1, open = true;
  const life = new AbortController();
  const page = (): ReadingAnnotationsPage => ({sourceId: 's', sourceRevision: 'r', revision, entries: [...entries.values()], nextCursor: ''});
  const service = new ReadingAnnotationService({manifest: {sourceId: 's', revision: 'r', canAnnotate: true}, signal: life.signal,
    annotations: async () => {options.list?.(); return page();},
    mutateAnnotation: async request => {
      const apply = () => {
        if (request.operation === 'delete') entries.delete(request.id);
        else {const {operation: _operation, expectedRevision: _expected, ...content} = request; entries.set(request.id, {...content, createdAt: 1, updatedAt: 1});}
        revision++;
      };
      if (options.answer) await options.answer(request, apply); else apply();
      return {revision};
    }}, () => open);
  return {service, entries, close() {open = false;}};
}
const intent = (service: ReadingAnnotationService, isCurrent = () => true, signal = new AbortController().signal) => ({revision: service.getSnapshot().revision, signal, isCurrent});

test('turning the page once a mark is sent neither loses it nor stops the next one', async () => {
  let send!: () => void; const page = new AbortController();
  const {service} = book({answer: (_request, apply) => new Promise(resolve => {send = () => {apply(); resolve();};})});
  await service.load();
  let onPage = true;
  const writing = service.write(mark('a'), intent(service, () => onPage, page.signal));
  onPage = false; page.abort(); send();
  assert.equal(await writing, true);
  const state = service.getSnapshot();
  assert.deepEqual([state.entries.map(entry => entry.id), state.revision, state.saving, state.error], [['a'], 2, false, undefined]);
});

test('a mark for a page already left is never sent', async () => {
  let sent = 0; const {service} = book({answer: () => {sent++;}});
  await service.load(); const page = new AbortController(); page.abort();
  assert.equal(await service.write(mark('a'), intent(service, () => false)), false);
  assert.equal(await service.write(mark('a'), intent(service, () => true, page.signal)), false);
  // Left as the save began, while the screen was being told of it.
  let current = true; const off = service.subscribe(() => {current = false;});
  assert.equal(await service.write(mark('a'), intent(service, () => current)), false); off();
  assert.equal(sent, 0);
  assert.deepEqual([service.getSnapshot().saving, service.getSnapshot().revision, service.getSnapshot().error], [false, 1, undefined]);
});

test('an answer that never came is settled by the list', async () => {
  let arrives = true;
  const {service, entries} = book({answer: (_request, apply) => {if (arrives) apply(); throw new TypeError('Failed to fetch');}});
  await service.load();
  assert.equal(await service.write(mark('a', 'kept'), intent(service)), true, 'the server had made it');
  assert.equal(service.getSnapshot().error, undefined);
  arrives = false;
  assert.equal(await service.write(mark('a', 'changed'), intent(service)), false);
  assert.equal(service.getSnapshot().entries[0]!.note, 'kept');
  assert.ok(service.getSnapshot().error); assert.equal(service.getSnapshot().revision, 2, 'it can be tried again');
  assert.equal(await service.write({id: 'a', remove: true}, intent(service)), false);
  arrives = true;
  assert.equal(await service.write({id: 'a', remove: true}, intent(service)), true); assert.equal(entries.size, 0);
});

test('with neither an answer nor a list, nothing more is changed until the list is read', async () => {
  let away = false;
  const {service} = book({answer: () => {throw new TypeError('Failed to fetch');}, list: () => {if (away) throw new TypeError('Failed to fetch');}});
  await service.load(); away = true;
  assert.equal(await service.write(mark('a'), intent(service)), false);
  assert.deepEqual([service.getSnapshot().revision, service.getSnapshot().saving], [undefined, false]); assert.ok(service.getSnapshot().error);
  away = false; await service.load();
  assert.deepEqual([service.getSnapshot().revision, service.getSnapshot().error], [1, undefined]);
});

test('a book closed while a mark is being saved reports nothing', async () => {
  let send!: () => void; const reading = book({answer: (_request, apply) => new Promise(resolve => {send = () => {apply(); resolve();};})});
  await reading.service.load();
  const writing = reading.service.write(mark('a'), intent(reading.service)); let told = 0; reading.service.subscribe(() => {told++;});
  reading.close(); send();
  assert.equal(await writing, false); assert.equal(told, 0);
});
