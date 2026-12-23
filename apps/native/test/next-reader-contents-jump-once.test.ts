import test from 'node:test';
import assert from 'node:assert/strict';
import {screenModule} from './helpers/screen-harness.mjs';
import {fabricHost, React} from './helpers/fabric-host.mjs';

/** A reader page whose web view can die and be built again, over a session that saves places. */
test('a chapter chosen on the book page is opened once; a page built again goes to the saved place', async t => {
  const fabric = await fabricHost(), react = {...React, default: React}; t.after(() => fabric.unmount());
  const built: any[] = []; let saves = true, hook: any;
  const {useReaderGuest} = await screenModule(new URL('../src-next/pages/shared/reading/useReaderGuest.ts', import.meta.url), {
    react, 'react-native': {NativeModules: {PorticoReaderAssets: {bundle: async () => ({url: 'reader'})}}, useWindowDimensions: () => ({width: 390, height: 844}), Platform: {OS: 'ios'}},
    '../../../platform/keyboard': {useKeyboardHeight: () => 0},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0})}, '../../../platform/platformPosture': {usePlatformPosture: () => ({status: 'unavailable'})},
    '../../../screens/read/asset-origin': {readerAssetEntry: () => true},
    '../../../kit/reading/ReadingGuestView': {nativeSafeTop: () => '', readingPageIsLight: () => false, createReadingGuestBridge: (options: any) => {built.push(options); return {dispose() {}, setActive() {}, setCrease() {}, confirm() {}};}},
  });
  const owner = () => ({current: () => true, attach: () => ({current: () => true, onRetire() {}, release() {}, initialProgress: {progress: null},
    session: {manifest: {}, signal: new AbortController().signal, saveProgress: async (request: any) => ({saved: saves, progress: request})}})});
  const preferences = {getSnapshot: () => ({}), subscribe: () => () => {}}, contentsTarget = Object.freeze({sourceId: 'source', sourceRevision: '1', index: 4});
  function Reader({owner}: {owner: any}) {hook = useReaderGuest({owner, active: true, preferences, onBack() {}, onSettings() {}, contentsTarget}); return null;}
  let current = owner();
  const draw = async () => {await fabric.render(React.createElement(Reader, {owner: current})); await fabric.settle(); await fabric.settle();};
  const rebuild = async () => {hook.onFailure(); await fabric.settle(); hook.retryOriginal(); await fabric.settle(); await fabric.settle();};
  await draw();
  assert.equal(built.length, 1); assert.strictEqual(built[0].initialContentsTarget, contentsTarget);
  await rebuild();
  assert.equal(built.length, 2); assert.strictEqual(built[1].initialContentsTarget, contentsTarget, 'the chapter was never reached, so it is still where to open');
  saves = false; assert.deepEqual(await built[1].session.saveProgress({page: 1}), {saved: false, progress: {page: 1}});
  await rebuild(); assert.strictEqual(built[2].initialContentsTarget, contentsTarget, 'with history paused there is no saved place to go to instead');
  saves = true; await built[2].session.saveProgress({page: 90});
  await rebuild();
  assert.equal(built.length, 4); assert.equal(built[3].initialContentsTarget, undefined, 'reading goes on from page 90');
  current = owner(); await draw();
  assert.equal(built.at(-1).initialContentsTarget, undefined, 'the same page opened again after its session ended does not jump back either');
});
