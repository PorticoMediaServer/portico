import test from 'node:test';
import assert from 'node:assert/strict';
import {chapterAt, findFragmentNode} from '../src/epub/chapter.ts';

(globalThis as {CSS?: unknown}).CSS ??= {escape: (value: string) => value};

/** A section as a line of positions: ids sit at a position, and a range compares by the one it starts at. */
function section(ids: Record<string, number>) {
  const doc: any = {}, node = (at: number) => ({at, nodeType: 1, ownerDocument: doc});
  const range = (at = 0): any => ({at, startContainer: node(at), startOffset: 0, collapse() {},
    selectNodeContents(this: any, target: any) {this.at = target.at;}, setStart(this: any, target: any) {this.at = target.at;},
    compareBoundaryPoints(this: any, _how: number, other: any) {return Math.sign(this.at - other.at);}});
  Object.assign(doc, {body: node(0), documentElement: node(0), createRange: () => range(),
    getElementById: (id: string) => id in ids ? node(ids[id]) : null, querySelector: () => null});
  return {doc: doc as Document, visible: (at: number) => range(at) as Range};
}

test('a contents entry with no fragment is the start of its section', () => {
  const {visible} = section({});
  assert.equal(chapterAt(visible(0), [{label: 'Chapter 1'}]), 'Chapter 1');
  assert.equal(chapterAt(visible(500), [{label: 'Chapter 1'}]), 'Chapter 1');
});

test('fragmentless and fragment entries of one section are told apart by where they start', () => {
  const {visible} = section({scene: 40, coda: 90});
  const entries = [{label: 'Chapter 1'}, {label: 'Scene', fragment: 'scene'}, {label: 'Coda', fragment: 'coda'}];
  assert.equal(chapterAt(visible(10), entries), 'Chapter 1');
  assert.equal(chapterAt(visible(40), entries), 'Scene');
  assert.equal(chapterAt(visible(95), [...entries].reverse()), 'Coda', 'the order of the contents does not matter');
});

test('an engine anchor places an entry; a numeric one is the start of the section', () => {
  const {visible} = section({});
  assert.equal(chapterAt(visible(30), [{label: 'Start', anchor: 0}, {label: 'Middle', anchor: () => ({at: 20}) as unknown as Node}]), 'Middle');
  assert.equal(chapterAt(visible(10), [{label: 'Start', anchor: 0}, {label: 'Middle', anchor: () => ({at: 20}) as unknown as Node}]), 'Start');
});

test('an entry that cannot be placed is passed over and never thrown to the caller', () => {
  const {visible} = section({here: 5});
  const broken = {label: 'Broken', anchor: () => {throw new TypeError('no such place');}};
  assert.equal(chapterAt(visible(10), [broken, {label: 'Missing', fragment: 'gone'}, {label: 'Here', fragment: 'here'}]), 'Here');
  assert.equal(chapterAt(visible(10), [broken, {label: 'Missing', fragment: 'gone'}]), undefined);
  assert.equal(chapterAt(visible(10), []), undefined);
  assert.equal(chapterAt({startContainer: {ownerDocument: null}} as unknown as Range, [{label: 'Any'}]), undefined);
});

test('a fragment is found by id, or by the older name attribute', () => {
  const named = {} as Node, doc = {getElementById: () => null, querySelector: (query: string) => query === '[name="old"]' ? named : null} as unknown as Document;
  assert.equal(findFragmentNode(doc, 'old'), named); assert.equal(findFragmentNode(doc, 'other'), null);
});
