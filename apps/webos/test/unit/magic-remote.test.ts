import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CURSOR_HIDDEN, CURSOR_SHOWN, installMagicRemote} from '../../src/magic-remote.ts';

/**
 * A window with the guard installed, and the core's listeners registered after it on the same
 * target (as `start()` runs before the core's input): what reaches `core` is what the core sees.
 */
function setUp() {
  const document = new EventTarget();
  const window = Object.assign(new EventTarget(), {document});
  const root = {dataset: {} as Record<string, string>};
  const remote = installMagicRemote(window as unknown as Window, root as unknown as HTMLElement);
  const core: string[] = [];
  for (const type of ['keydown', 'keyup', 'mouseover']) window.addEventListener(type, event => core.push(`${type}:${describe(event)}`));
  const key = (type: 'keydown' | 'keyup', keyCode: number) => {
    const event = Object.assign(new Event(type, {cancelable: true}), {keyCode, which: keyCode});
    window.dispatchEvent(event);
    return event;
  };
  const mouse = (type: 'mousemove' | 'mouseover', clientX: number, clientY: number) => window.dispatchEvent(Object.assign(new Event(type), {clientX, clientY}));
  const cursor = (visibility: unknown) => document.dispatchEvent(Object.assign(new Event('cursorStateChange'), {detail: {visibility}}));
  return {remote, root, core, key, mouse, cursor};
}
const describe = (event: Event) => String((event as Event & {keyCode?: number}).keyCode ?? (event as Event & {clientX?: number}).clientX);

test('the cursor starts hidden, and its state is on the document element', () => {
  const {remote, root} = setUp();
  assert.equal(remote.pointing(), false);
  assert.equal(root.dataset.webosPointer, 'off');
});

test('cursorStateChange shows and hides the cursor', () => {
  const {remote, root, cursor} = setUp();
  cursor(true);
  assert.equal(remote.pointing(), true);
  assert.equal(root.dataset.webosPointer, 'on');
  cursor('yes');
  assert.equal(remote.pointing(), true, 'a detail that is not a boolean changes nothing');
  cursor(false);
  assert.equal(remote.pointing(), false);
});

test('the oldest sets\' cursor codes 1536 and 1537 switch the mode and never reach the core', () => {
  const {remote, core, key} = setUp();
  assert.ok(key('keydown', CURSOR_SHOWN).defaultPrevented);
  key('keyup', CURSOR_SHOWN);
  assert.equal(remote.pointing(), true);
  key('keydown', CURSOR_HIDDEN);
  key('keyup', CURSOR_HIDDEN);
  assert.equal(remote.pointing(), false);
  assert.deepEqual(core, []);
});

test('a hidden cursor never takes focus: Chromium re-reporting a resting pointer is held back', () => {
  const {core, mouse, key, cursor} = setUp();
  cursor(true);
  mouse('mouseover', 500, 300);
  assert.deepEqual(core, ['mouseover:500'], 'the shown cursor\'s hover reaches the core');
  key('keydown', 39);
  key('keyup', 39);
  // The row scrolled under the resting cursor: the same position, a different control.
  mouse('mouseover', 500, 300);
  assert.deepEqual(core, ['mouseover:500', 'keydown:39', 'keyup:39']);
});

test('the page scrolling under a resting cursor never moves focus, even while it is shown', () => {
  const {remote, core, mouse, cursor} = setUp();
  cursor(true);
  mouse('mouseover', 500, 300);
  // Focus moved, the row scrolled into place, and Chromium re-reports the card now under the pointer.
  mouse('mouseover', 500, 300);
  mouse('mouseover', 500, 300);
  assert.equal(remote.pointing(), true);
  assert.deepEqual(core, ['mouseover:500']);
});

test('a real move shows the cursor again, even before webOS says so', () => {
  const {remote, core, mouse, cursor} = setUp();
  cursor(true);
  mouse('mousemove', 500, 300);
  cursor(false);
  mouse('mouseover', 500, 300);
  assert.deepEqual(core, []);
  mouse('mouseover', 640, 300);
  assert.equal(remote.pointing(), true);
  assert.deepEqual(core, ['mouseover:640']);
});

test('OK presses once: Enter is the pointer\'s click while the cursor is shown, the remote\'s otherwise', () => {
  const {core, key, cursor} = setUp();
  key('keydown', 13);
  key('keyup', 13);
  assert.deepEqual(core, ['keydown:13', 'keyup:13'], '5-way mode: Enter is OK');
  cursor(true);
  assert.ok(key('keydown', 13).defaultPrevented);
  // The cursor hiding between the press and the release still keeps the release from the core.
  cursor(false);
  key('keyup', 13);
  assert.deepEqual(core, ['keydown:13', 'keyup:13']);
});

test('arrows switch to 5-way mode', () => {
  const {remote, key, cursor} = setUp();
  cursor(true);
  key('keydown', 40);
  assert.equal(remote.pointing(), false);
});

test('stop removes every listener', () => {
  const {remote, core, key, cursor} = setUp();
  remote.stop();
  cursor(true);
  assert.equal(remote.pointing(), false);
  key('keydown', CURSOR_SHOWN);
  assert.deepEqual(core, ['keydown:1536']);
});
