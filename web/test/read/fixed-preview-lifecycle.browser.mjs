import assert from 'node:assert/strict';

// Source only: caller owns the page, origin and all browser/server lifecycle.
/** A fixed-page book's thumbnails live in one place, the Pages list in its side panel. Only the part of
 * the list in view is read, and what a thumbnail holds is given back when it leaves the list. */
export async function checkFixedPreviewLifecycle(page, origin) {
  await page.goto(`${origin}/dev/kit?family=cards&case=reference&capture=true`, {waitUntil: 'networkidle'});
  await page.evaluate(async () => {
    const fixture = await import('/test/fixtures/fixed-preview-lifecycle.tsx');
    window.disposeFixedPreviewLifecycle = fixture.mountFixedPreviewLifecycle();
  });
  const observe = () => page.evaluate(() => window.fixedPreviewLifecycle.observations());
  /** The observations once nothing has been read, drawn or given back for a moment. */
  const settled = async () => {
    for (let last = '', same = 0; ;) {
      const now = await observe(), seen = JSON.stringify(now);
      same = seen === last ? same + 1 : 0; last = seen;
      if (same === 4) return now;
      await page.waitForTimeout(60);
    }
  };
  const run = (name, ...args) => page.evaluate(([name, args]) => window.fixedPreviewLifecycle[name](...args), [name, args]);
  const host = page.locator('[data-fixed-preview-fixture]');
  const openPages = () => host.getByRole('button', {name: 'Pages', exact: true}).first().click();
  const indexes = (o, source = o.source) => o.reads.filter(r => r.source === source).map(r => r.index).sort((a, b) => a - b);
  try {
    await host.getByRole('button', {name: 'Pages', exact: true}).first().waitFor();
    assert.deepEqual((await settled()).reads, [], 'no thumbnail is read before the list is opened');

    await openPages();
    const initial = await settled(), first = indexes(initial);
    assert.ok(first.includes(10), 'the list opens at the page being read');
    assert.ok(first.length < 40, 'only the part of the list near the view is read');
    assert.deepEqual(first, [...new Set(first)], 'each thumbnail is read once');
    assert.ok(initial.reads.every(r => r.width === 180));
    assert.ok(initial.displayed.length > 0);
    assert.equal(initial.elsewhere, 0, 'the list is the only place a thumbnail is drawn');

    await run('rerender'); await run('advance', 11);
    const unchanged = await settled();
    assert.equal(unchanged.reads.length, initial.reads.length, 'turning a page reads no thumbnail again');
    assert.deepEqual([unchanged.displayed, unchanged.revoked], [initial.displayed, []]);

    await run('scroll', true);
    const scrolled = await settled();
    assert.ok(indexes(scrolled).includes(39));
    assert.ok(initial.displayed.some(url => scrolled.revoked.includes(url)), 'thumbnails that left the list are given back');
    assert.ok(scrolled.displayed.every(url => !scrolled.revoked.includes(url)));

    // A thumbnail still being read when its book is replaced says nothing to the next book.
    await run('defer', 0); await run('scroll', false);
    const waiting = await settled(), pending = waiting.reads.at(-1).source;
    await run('replace');
    const replaced = await settled();
    assert.notEqual(replaced.source, waiting.source);
    assert.equal(replaced.reads.findLast(r => r.source === pending && r.index === 0).aborted, true);
    await run('reject');
    if (!(await settled()).displayed.length) await openPages();
    const successor = await settled();
    assert.ok(successor.displayed.length > 0);
    assert.deepEqual(successor.errors, []);
    assert.ok(waiting.created.every(url => successor.revoked.includes(url)));

    // One that cannot be read leaves its own tile blank; the book and the other thumbnails stay.
    await run('scroll', true); await settled();
    await run('defer', 0); await run('scroll', false);
    const before = await settled();
    await run('reject');
    const failed = await settled();
    assert.deepEqual(failed.errors, []);
    assert.deepEqual(failed.displayed, before.displayed);

    await run('retire');
    await page.waitForFunction(() => {
      const o = window.fixedPreviewLifecycle.observations();
      return o.listeners === 0 && o.created.every(url => o.revoked.includes(url));
    });
    const retired = await observe();
    assert.ok(retired.created.every(url => retired.revoked.filter(value => value === url).length === 1));
  } finally {
    await page.evaluate(() => window.disposeFixedPreviewLifecycle?.());
  }
}
