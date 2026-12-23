import test from 'node:test';
import assert from 'node:assert/strict';
import {createReaderBack, readerBackAnswer, readerBackProbe, READER_BACK_WAIT_MS} from '../src-next/kit/reading/reader-back.ts';
import {appleReaderEntry} from '../src-next/screens/read/asset-origin.ts';

// Android's Back inside a book: the page closes its own open panel first, and the book closes only when none was open.
const answer = (press: number, closed: boolean) => JSON.stringify({kind: 'reader-back', press, closed});

test('Back closes the panel open inside the book, and leaves the book when the page had none open', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let left = 0; const asked: string[] = [];
  const back = createReaderBack(script => {asked.push(script); return true;}, () => {left++;});
  back.back();
  back.back();
  assert.equal(asked.length, 1, 'a second press while the page is answering is the same Back');
  assert.equal(back.receive(appleReaderEntry, answer(1, true)), true);
  t.mock.timers.tick(READER_BACK_WAIT_MS * 2);
  assert.equal(left, 0, 'the page closed its panel: the book stays open');
  back.back(); back.receive(appleReaderEntry, answer(2, false));
  assert.equal(left, 1, 'nothing was open inside: the book closes');
  t.mock.timers.tick(READER_BACK_WAIT_MS * 2);
  assert.equal(left, 1, 'once');
});

test('a page that cannot answer never holds the viewer in the book, and a late or foreign answer changes nothing', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let left = 0, reachable = true;
  const back = createReaderBack(() => reachable, () => {left++;});
  back.back(); t.mock.timers.tick(READER_BACK_WAIT_MS);
  assert.equal(left, 1, 'no answer in time');
  assert.equal(back.receive(appleReaderEntry, answer(1, false)), true, 'the late answer is still this channel\'s message');
  assert.equal(left, 1);
  back.back();
  assert.equal(back.receive('https://book.invalid/chapter.xhtml', answer(2, true)), false, 'a book\'s own page cannot answer for the reader');
  assert.equal(back.receive(appleReaderEntry, answer(1, true)), true);
  t.mock.timers.tick(READER_BACK_WAIT_MS);
  assert.equal(left, 2, 'an answer to an earlier press does not settle this one');
  reachable = false; back.back();
  assert.equal(left, 3, 'no page to ask: leave at once');
  reachable = true; back.back(); back.dispose(); t.mock.timers.tick(READER_BACK_WAIT_MS);
  assert.equal(left, 3, 'a closed reader does not leave twice');
});

test('only a short, well-formed answer from the reader\'s own page is read', () => {
  assert.deepEqual(readerBackAnswer(appleReaderEntry, answer(4, true)), {press: 4, closed: true});
  for (const message of ['', 'null', '[]', '{"kind":"reader-back"}', '{"kind":"other","press":1,"closed":true}', '{"kind":"reader-back","press":"1","closed":true}', answer(1, true) + ' '.repeat(200)])
    assert.equal(readerBackAnswer(appleReaderEntry, message), undefined, message.slice(0, 40));
  assert.match(readerBackProbe(7), /press:7,/);
});

test('the probe sends Escape to the panel on top and reports whether there was one', () => {
  const run = (panels: any[]) => {
    const sent: string[] = [];
    const window = {ReactNativeWebView: {postMessage: (message: string) => sent.push(message)}};
    const document = {activeElement: undefined, querySelectorAll: () => panels};
    class KeyboardEvent {type: string; key: string; constructor(type: string, init: {key: string}) {this.type = type; this.key = init.key;}}
    new Function('window', 'document', 'KeyboardEvent', readerBackProbe(3))(window, document, KeyboardEvent);
    return JSON.parse(sent[0]!);
  };
  const keys: string[] = [];
  const panel = (name: string, over: Record<string, unknown> = {}) => ({inert: false, getAttribute: () => 'open', contains: () => false, dispatchEvent: (event: {key: string}) => keys.push(`${name}:${event.key}`), ...over});
  assert.deepEqual(run([]), {kind: 'reader-back', press: 3, closed: false});
  assert.deepEqual(run([panel('contents'), panel('menu')]), {kind: 'reader-back', press: 3, closed: true});
  assert.deepEqual(keys, ['menu:Escape'], 'the last one opened, once');
  assert.equal(run([panel('hidden', {inert: true}), panel('closing', {getAttribute: () => 'closed'})]).closed, false, 'a panel already closed is not one');
});
