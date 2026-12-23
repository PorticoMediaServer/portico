// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

// A book opened from its page reads through the server. With the server out of reach, the same version downloaded on this
// device opens instead of an error; nothing else on the device does.
type Entry = {id: string; itemId: string; kind: string; sourceId: string; playable: boolean};
async function fixture(entries: Entry[], over: {fails?: boolean} = {}) {
  let opened = 0, disposed = 0, release: () => void = () => {};
  const ready = new Promise<void>(resolve => {release = resolve;});
  const {useDownloadedCopy} = await screenModule(new URL('../src-next/pages/touch/reading/useDownloadedCopy.ts', import.meta.url), {
    react: {...React, default: React},
    '../../../screens/downloads/device': {createNativeDownloadsDevice: (_context: unknown, _store: unknown, options: unknown) => {
      assert.deepEqual(options, {readOnly: true}, 'looking for a copy starts no transfer');
      return {dispose: () => {disposed++;}, device: {
        open: async () => {opened++; await ready; if (over.fails) throw new Error('list_unreadable');},
        getSnapshot: () => ({entries}), playabilityReason: (entry: Entry) => entry.playable ? null : 'expired', publicationSource: (entry: Entry) => ({sourceId: entry.sourceId})}};
    }},
  });
  const context = {}; let target: any = {itemId: 'dune', sourceId: 'epub-1'}, copy: any;
  const host = createFabricHookHost(() => {copy = useDownloadedCopy(context, target);});
  await host.mount();
  return {copy: () => copy, opened: () => opened, disposed: () => disposed, unmount: () => host.unmount(),
    use: () => act(() => copy.use(target)), settle: () => act(async () => {release(); await new Promise(resolve => setImmediate(resolve));}),
    async show(next: unknown) {target = next; await host.rerender();}, target: () => target};
}
const copy = (over: Partial<Entry> = {}): Entry => ({id: 'd1', itemId: 'dune', kind: 'ebook', sourceId: 'epub-1', playable: true, ...over});

test('the downloaded copy of the same version opens when the server cannot be reached', async () => {
  const f = await fixture([copy({id: 'other', itemId: 'emma'}), copy()]);
  try {
    assert.equal(f.opened(), 0, 'a book that opens normally never reads the downloads');
    assert.equal(f.copy().target, f.target());
    await f.use();
    assert.equal(f.copy().searching, true, 'the page keeps loading while it looks');
    await f.settle();
    assert.equal(f.copy().searching, false);
    assert.deepEqual(f.copy().target, {itemId: 'dune', sourceId: 'epub-1', downloadId: 'd1'});
    assert.equal(f.disposed(), 1);
    await f.show({itemId: 'emma', sourceId: 'epub-9'});
    assert.equal(f.copy().target.downloadId, undefined, 'the next book starts from the server again');
  } finally {await f.unmount();}
});

test('another version, one that may not be opened, or a list that cannot be read leaves the server\'s own failure', async () => {
  for (const [entries, over] of [[[copy({sourceId: 'epub-2'})], {}], [[copy({playable: false})], {}], [[copy({kind: 'movie'})], {}], [[], {}], [[copy()], {fails: true}]] as const) {
    const f = await fixture([...entries], over);
    try {
      await f.use(); await f.settle();
      assert.equal(f.copy().searching, false, 'the failure shows');
      assert.equal(f.copy().target, f.target());
      assert.equal(f.disposed(), 1);
    } finally {await f.unmount();}
  }
});
