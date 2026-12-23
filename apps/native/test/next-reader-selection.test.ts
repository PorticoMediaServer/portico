import test from 'node:test';
import assert from 'node:assert/strict';
import * as clientCore from '../../../packages/client-core/src/index.ts';
import {hiddenSelectionMenu, readerPageMessage, readerSelectionScript} from '../src-next/kit/reading/reader-selection.ts';
import {androidReaderEntry, appleReaderEntry, readerDelivery, readerNavigationAllowed} from '../src-next/screens/read/asset-origin.ts';
import {fabricHost, React} from './helpers/fabric-host.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

(globalThis as Record<string, unknown>).__DEV__ = false;
type Theme = 'light' | 'sepia' | 'dark' | 'black';
const preferences = (theme: Theme) => ({values: {'reading.theme': theme}}) as any;
const copied: string[] = [];
const guestView = () => screenModule(new URL('../src-next/kit/reading/ReadingGuestView.tsx', import.meta.url), {
  './reader-selection': {hiddenSelectionMenu: () => hiddenSelectionMenu('android'), readerPageMessage, readerSelectionScript, copySelection: (text: string) => copied.push(text)},
  './reader-back': {createReaderBack: () => ({})},
  react: {...React, default: React, useRef: (current: unknown) => ({current}), useEffect: () => {}}, 'react-native-webview': {default: 'WebView'},
  '../../../../../packages/client-core/src': {...clientCore, createReadingHost: () => ({}), readingPreferences: (value: any) => ({theme: value.values['reading.theme']})},
  '../../../../../packages/client-core/src/route-identity': {routeBase64: () => 'route'},
  '../../platform/server-connections': {nativeRouteCrypto: {random: () => new Uint8Array(24)}},
  '../../platform/reading-highlights-save': {readingHighlightsSavePort: () => ({})},
  '../../screens/read/asset-origin': {readerNavigationAllowed, readerDelivery},
  '../../screens/read/startup-diagnostics': {readerStartupDiagnostic: () => undefined, readerStartupProbe: ''},
});

/** Runs the injected script against a small page and returns what it told the app. */
function page() {
  const sent: any[] = [], handlers = new Map<string, (event: any) => void>(), timers: (() => void)[] = [];
  const window: any = {ReactNativeWebView: {postMessage: (message: string) => sent.push(JSON.parse(message))}}, navigator: any = {};
  const document: any = {activeElement: {tagName: 'BODY'}, addEventListener: (type: string, run: (event: any) => void) => {assert.equal(handlers.has(type), false, 'listens once'); handlers.set(type, run);}};
  const run = () => new Function('window', 'document', 'navigator', 'setTimeout', readerSelectionScript)(window, document, navigator, (work: () => void) => timers.push(work));
  run(); run();
  const fire = (type: string, event = {}) => {handlers.get(type)!(event); for (const work of timers.splice(0)) work();};
  return {sent, navigator, fire, focus(node: object) {document.activeElement = node; fire('focusin');}, leave() {document.activeElement = {tagName: 'BODY'}; fire('focusout');}};
}

test('the page\'s own Copy reaches the device\'s clipboard, whatever the web view offers', async () => {
  const {sent, navigator} = page();
  await navigator.clipboard.writeText('a line, "quoted"\nand the next');
  assert.deepEqual(sent, [{kind: 'reader-copy', text: 'a line, "quoted"\nand the next'}]);
});

test('the page says when a note or the search field is in use, and only when that changes', () => {
  const {sent, fire, focus, leave} = page();
  focus({tagName: 'BUTTON'}); assert.deepEqual(sent, []);
  focus({tagName: 'TEXTAREA'}); focus({tagName: 'INPUT'}); leave(); leave();
  assert.deepEqual(sent.splice(0), [{kind: 'reader-typing', typing: true}, {kind: 'reader-typing', typing: false}]);
  fire('pointerdown', {target: {tagName: 'TEXTAREA'}});
  assert.deepEqual(sent.splice(0), [{kind: 'reader-typing', typing: true}], 'a long press opens the menu before the field has the focus');
  fire('pointerdown', {target: {tagName: 'P'}});
  assert.deepEqual(sent, [{kind: 'reader-typing', typing: false}]);
});

test('only the reader\'s own page is listened to, and only for its own messages', () => {
  for (const url of [appleReaderEntry, androidReaderEntry, appleReaderEntry + '#place'])
    assert.deepEqual(readerPageMessage(url, '{"kind":"reader-copy","text":"words"}'), {kind: 'reader-copy', text: 'words'});
  assert.deepEqual(readerPageMessage(appleReaderEntry, '{"kind":"reader-typing","typing":true}'), {kind: 'reader-typing', typing: true});
  assert.deepEqual(readerPageMessage(androidReaderEntry, '{"kind":"reader-theme","theme":"sepia"}'), {kind: 'reader-theme', theme: 'sepia'});
  assert.equal(readerPageMessage('https://book.invalid/chapter.xhtml', '{"kind":"reader-copy","text":"words"}'), undefined);
  for (const message of ['', 'null', '{"kind":"reader-copy"}', '{"kind":"reader-copy","text":""}', '{"kind":"reader-copy","text":4}', '{"kind":"reader-typing","typing":"yes"}', '{"kind":"reader-copy","text":"cut', '{"kind":"page"}', '{"kind":"reader-theme"}', '{"kind":"reader-theme","theme":"toString"}'])
    assert.equal(readerPageMessage(appleReaderEntry, message), undefined, message);
});

test('the system\'s selection menu is hidden only over a book with its own bar, and never while typing', async () => {
  const {ReadingGuestView} = await guestView(), received: string[] = [], typed: boolean[] = [], themes: string[] = [];
  const show = (more: object, typing = false) => {
    const reader = {receive: (message: string) => received.push(message), onTheme: (theme: string) => themes.push(theme), ...more};
    return ReadingGuestView({url: appleReaderEntry, view: {current: null}, reader, currentReader: () => reader, backgroundColor: '#000', observeBridge() {}, onFailure() {}, typing, onTyping: (now: boolean) => typed.push(now)}).props;
  };
  assert.deepEqual(show({marksWords: true}).menuItems, []);
  assert.equal('menuItems' in show({marksWords: true}, true), false, 'Paste stays while a note is typed');
  assert.equal('menuItems' in show({marksWords: false}), false, 'without the bar the system menu is the only Copy');
  assert.deepEqual(Object.keys(hiddenSelectionMenu('ios')), ['suppressMenuItems'], 'Apple\'s long press still marks the words');
  const {onMessage} = show({marksWords: true}), say = (data: string) => onMessage({nativeEvent: {url: appleReaderEntry, data}});
  say('{"kind":"reader-typing","typing":true}'); say('{"kind":"reader-copy","text":"words"}'); say('{"kind":"reader-theme","theme":"light"}'); say('for the book');
  assert.deepEqual([typed, copied, themes, received], [[true], ['words'], ['light'], ['for the book']]);
});

test('a book has its own bar for marked words only when they can be kept', async () => {
  const {createReadingGuestBridge} = await guestView();
  const notes = {annotations: async () => {}, mutateAnnotation: async () => {}};
  const built = (manifest: object, session: object = notes) => {
    const {marksWords, themed} = createReadingGuestBridge({session: {manifest, ...session}, preferences: () => preferences('dark')}, {current: null}, () => {});
    return [marksWords, themed];
  };
  assert.deepEqual(built({format: 'epub', canAnnotate: true}), [true, true]);
  assert.deepEqual(built({format: 'pdf', canAnnotate: true}), [true, false]);
  assert.deepEqual(built({format: 'cbz', canAnnotate: true}), [false, false]);
  assert.deepEqual(built({format: 'epub'}), [false, true]);
  assert.deepEqual(built({format: 'epub', canAnnotate: true}, {}), [false, true]);
});

test('status icons turn dark over a light page, follow the theme, and turn back when the book is covered', async t => {
  const {readingPageIsLight, readingThemeIsLight} = await guestView(), fabric = await fabricHost(), react = {...React, default: React}; t.after(() => fabric.unmount());
  let theme: Theme = 'dark', left = false, themed = true, hook: any, say: (theme: Theme) => void = () => {}; const listeners = new Set<() => void>();
  const {useReaderGuest} = await screenModule(new URL('../src-next/pages/shared/reading/useReaderGuest.ts', import.meta.url), {
    react, 'react-native': {NativeModules: {PorticoReaderAssets: {bundle: async () => ({url: 'reader'})}}, useWindowDimensions: () => ({width: 390, height: 844}), Platform: {OS: 'ios'}},
    '../../../platform/keyboard': {useKeyboardHeight: () => 0},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0})}, '../../../platform/platformPosture': {usePlatformPosture: () => ({status: 'unavailable'})},
    '../../../screens/read/asset-origin': {readerAssetEntry: () => true},
    '../../../kit/reading/ReadingGuestView': {nativeSafeTop: () => '', readingPageIsLight, readingThemeIsLight, createReadingGuestBridge: ({onTheme}: any) => (say = onTheme, {themed, dispose() {}, setActive() {}, setCrease() {}, confirm() {}})},
  });
  const owner = () => ({current: () => true, attach: () => ({current: () => true, onRetire() {}, release() {}, initialProgress: {progress: null}, session: {manifest: {}, signal: new AbortController().signal}})});
  const port = {getSnapshot: () => {if (left) throw new Error('retired'); return preferences(theme);}, subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};}};
  function Reader({owner, active}: {owner: any; active: boolean}) {hook = useReaderGuest({owner, active, preferences: port, onBack() {}, onSettings() {}}); return null;}
  let current = owner();
  const draw = async (active = true) => {await fabric.render(React.createElement(Reader, {owner: current, active})); await fabric.settle(); await fabric.settle();};
  const choose = async (next: Theme) => {theme = next; for (const listener of [...listeners]) listener(); await fabric.settle(); return hook.lightPage;};
  await draw(); assert.equal(hook.lightPage, false);
  assert.deepEqual([await choose('light'), await choose('sepia'), await choose('black'), await choose('light')], [true, true, false, true]);
  await draw(false); assert.equal(hook.lightPage, false, 'a covered book does not speak for the page over it');
  await draw(); assert.equal(hook.lightPage, true);
  const drawn = async (next: Theme) => {say(next); await fabric.settle(); return hook.lightPage;};
  assert.deepEqual([await drawn('dark'), await choose('sepia'), await drawn('sepia')], [false, false, true], 'the open page\'s own theme goes before the saved one');
  theme = 'dark'; current = owner(); await draw(); assert.equal(hook.lightPage, false, 'a book opened again starts from the saved theme');
  await choose('light'); assert.equal(hook.lightPage, true);
  left = true; for (const listener of [...listeners]) listener(); await fabric.settle();
  assert.equal(hook.lightPage, false, 'preferences that can no longer be read are not a failure');
  left = false; themed = false; current = owner(); await draw();
  assert.equal(hook.lightPage, false, 'a PDF or a comic keeps its dark surround in every theme');
});

test('the layer draws the status bar the open page needs', async () => {
  const {LayerStatusBar} = await screenModule(new URL('../src-next/kit/shell/Layer.tsx', import.meta.url), {
    react: {...React, default: React}, 'react-native': {StatusBar: 'StatusBar', View: 'View'}, '../theme': {useTheme: () => ({colors: {}})},
    '../artwork/Surfaces': {AmbientArt: 'AmbientArt', StandardBackdrop: 'StandardBackdrop'}, '../../shell/tv-backdrop': {TVRouteBackdropTransparentContext: {}},
  });
  assert.equal(LayerStatusBar({kind: 'page'}).props.barStyle, 'light-content');
  assert.equal(LayerStatusBar({kind: 'page', lightPage: true}).props.barStyle, 'dark-content');
});

test('the open page is told how much of it Android\'s keyboard covers, and Apple\'s is left to its own web view', async t => {
  const {nativeKeyboard} = await guestView();
  assert.equal(nativeKeyboard(312.4), "document.documentElement&&document.documentElement.style.setProperty('--native-keyboard','312px');true;");
  assert.match(nativeKeyboard(-1), /'0px'/);
  for (const OS of ['android', 'ios']) {
    const fabric = await fabricHost(); t.after(() => fabric.unmount());
    let height = 0, hook: any; const told: string[] = [];
    const {useReaderGuest} = await screenModule(new URL('../src-next/pages/shared/reading/useReaderGuest.ts', import.meta.url), {
      react: {...React, default: React}, 'react-native': {NativeModules: {}, useWindowDimensions: () => ({width: 1280, height: 800}), Platform: {OS}},
      '../../../platform/keyboard': {useKeyboardHeight: (follows: boolean) => follows ? height : 0},
      'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0})}, '../../../platform/platformPosture': {usePlatformPosture: () => ({status: 'unavailable'})},
      '../../../screens/read/asset-origin': {readerAssetEntry: () => true},
      '../../../kit/reading/ReadingGuestView': {nativeSafeTop: () => '', nativeKeyboard: String, readingPageIsLight: () => false, readingThemeIsLight: () => false},
    });
    const owner = {current: () => false, attach: () => ({current: () => false, onRetire() {}, release() {}})}, preferences = {getSnapshot: () => ({}), subscribe: () => () => {}};
    function Reader({at}: {at: number}) {height = at; hook = useReaderGuest({owner, active: true, preferences, onBack() {}, onSettings() {}} as any); hook.view.current ??= {injectJavaScript: (script: string) => told.push(script)}; return null;}
    for (const at of [0, 320, 320, 0]) {await fabric.render(React.createElement(Reader, {at})); await fabric.settle();}
    assert.deepEqual(told, OS === 'android' ? ['320', '0'] : []);
  }
});
