// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import {focusSpec} from '@portico/design';
import {screenModule, liveOverlayPaint, hooks} from './helpers/screen-harness.mjs';
import {tvFocusEngine} from './helpers/tv-focus-engine.mjs';
import * as registryModule from '../src-next/kit/focus/registry';
import * as cellNav from '../src-next/kit/focus/cell-navigation';
import * as controlModel from '../src-next/kit/controls/control-model';
import * as dockModel from '../src-next/kit/dock/model';
import {createTheme} from '../src-next/kit/theme';

/** The real regions, controls and mini player over the TV focus model: a rail at the left, two cards and a control under
 * them, and the mini player's pill in the top right corner. */
async function page(platform: 'android' | 'tvos') {
  const engine = await tvFocusEngine({platform}), {React} = engine, e = React.createElement, react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920}), themed = {useTheme: () => theme}, motion = {useMotion: () => ({reduce: true, transforms: false, timing: () => ({duration: 0})})};
  const {useHostRef} = await screenModule(new URL('../src-next/kit/focus/useHostRef.ts', import.meta.url), {react});
  const covered = await screenModule(new URL('../src-next/kit/focus/CoveredLayer.tsx', import.meta.url), {react, 'react-native': engine.native, '../theme': themed});
  const props = new Map<string, Record<string, any>>();
  const spied = (type: any) => React.forwardRef(function Spied(own: any, ref: any) {if (own.testID) props.set(own.testID, own); return e(type, {...own, ref});});
  const native = {...engine.native, Pressable: spied(engine.native.Pressable), TVFocusGuideView: spied(engine.native.TVFocusGuideView)};
  const regions = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react, 'react-native': native, '../theme': themed, './registry': registryModule, './cell-navigation': cellNav, './CoveredLayer': covered, './useHostRef': {useHostRef}});
  const focus = {...regions, ...covered, ...registryModule};
  const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react, 'react-native': native, 'react-native-reanimated': engine.animated, '@portico/design': {focusSpec}, '../theme': themed, '../useMotion': motion,
    './control-model': controlModel, './useFocusedMenu': {useFocusedMenu() {}}, '../overlays/OverlayHost': {useInTopLayer: () => true}, '../overlays/OverlayPaintContext': liveOverlayPaint, '../focus': focus,
    '../dev-observation': {useNativeObservation: (_facts: unknown, ref: unknown) => ({ref, recordFocus() {}, recordDeclaredStyle() {}})}});
  const {NowPlayingCard} = await screenModule(new URL('../src-next/kit/dock/NowPlayingCard.tsx', import.meta.url), {
    react, 'react-native': native, 'react-native-reanimated': engine.animated, '../../platform/tv-keys': {useTVKeyEvent() {}}, '../../../../../packages/i18n/src/index': {defaultI18n: {t: (id: string) => id}},
    '../artwork': {AmbientArt: () => null, Artwork: () => null}, '../controls': {Button: () => null, Focusable}, '../Icon': {Icon: () => null}, '../theme': themed, '../focus/registry': registryModule, '../focus': focus, '../useMotion': motion,
    '../../platform/native-blur': {BlurView: () => null, glassRecipe: () => ({nativeBlur: false})}, './model': dockModel,
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String}, '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}}, '../navigation/back': {registerBack: () => () => {}},
    './visual': {dockStyles: {tvQuiet: {width: 440, height: 96}, fill: {}, text: {}, center: {}}, alpha: (color: string) => color, dockType: () => ({}), DockFacts: () => null, LevelMeter: () => null},
  });
  const registry = registryModule.createFocusRegistry(), opened: boolean[] = [];
  const fence = {kind: 'direct', sessionId: 'session', generation: 1};
  const occupant = {mode: 'music', playback: {fence, kind: 'music', queue: null, positionSeconds: 1, playing: true, expanded: false}, presentation: {fence, identity: {title: 'Song', subtitle: []}, durationSeconds: 100}};
  let railOpen = true, first = 'one', account = false;
  const control = (id: string, style: object) => e(Focusable, {key: id, focusId: id, testID: id, onPress() {}, style: {width: 300, height: 200, ...style}});
  const card = () => e(native.View, {style: {position: 'absolute', left: 1400, top: 40, width: 440, height: 96}},
    e(NowPlayingCard, {occupant, testID: 'mini', onAction() {}, onExpandedChange: (open: boolean) => opened.push(open)}));
  /** An account page: its two buttons stand in no region of their own. */
  const accountPage = () => e(focus.FocusProvider, {registry}, e(native.View, {style: {width: 1920, height: 1080}},
    e(native.View, {key: 'account', style: {position: 'absolute', left: 700, top: 500, width: 500, height: 500}}, control('confirm', {}), control('cancel', {})), card()));
  const draw = () => account ? accountPage() : e(focus.FocusProvider, {registry}, e(native.View, {style: {width: 1920, height: 1080}},
    e(focus.FocusRegion, {id: 'rail', enabled: railOpen, order: ['home'], orientation: 'vertical', style: {position: 'absolute', left: 0, top: 0, width: 160, height: 1080}}, control('home', {width: 120, height: 900})),
    e(focus.FocusRegion, {id: 'cards', order: first === 'one' ? ['one', 'two'] : ['two', 'one'], orientation: 'horizontal', edges: {left: 'rail', up: registryModule.TV_MINI_PLAYER_REGION, down: 'foot'}, stops: {up: true},
      style: {position: 'absolute', left: 200, top: 400, width: 700, height: 200, flexDirection: 'row'}}, ...(first === 'one' ? ['one', 'two'] : ['two', 'one']).map(id => control(id, {}))),
    e(focus.FocusRegion, {id: 'foot', order: ['customize'], edges: {up: 'cards'}, style: {position: 'absolute', left: 200, top: 800, width: 300, height: 200}}, control('customize', {})),
    card()));
  await engine.render(draw());
  const pill = registryModule.focusTestID('mini', JSON.stringify(['open']));
  return {engine, registry, opened, pill, strip: registryModule.focusTestID('mini', JSON.stringify(['down'])), props: (id: string) => props.get(id)!, rail: async (open: boolean) => {railOpen = open; await engine.render(draw());}, reorder: async () => {first = 'two'; await engine.render(draw());},
    account: async (open: boolean) => {account = open; await engine.render(draw());}};
}

for (const platform of ['android', 'tvos'] as const) test(`${platform}: Up from the first card reaches the mini player, which opens on OK only, and Down goes back to that card`, async () => {
  const f = await page(platform);
  try {
    await f.engine.focus('one');
    await f.engine.press('up');
    assert.equal(f.engine.focused, f.pill, 'the pill, though the rail is nearer to the first card');
    assert.deepEqual(f.opened, [], 'focus alone never opens Now Playing');
    await f.engine.press('down');
    assert.equal(f.engine.focused, 'one');
    await f.engine.press('up'); await f.engine.press('select');
    assert.deepEqual(f.opened, [true]);
  } finally {await f.engine.unmount();}
});

test('tvOS: the card with focus keeps the way into the rail while the rail is shut and after its row is put in another order', async () => {
  const f = await page('tvos');
  try {
    await f.engine.focus('one');
    const left = f.props('one').nextFocusLeft;
    assert.ok(left != null);
    await f.rail(false);
    assert.ok(f.props('one').nextFocusLeft != null, 'taken away while focused, tvOS would never put it back');
    await f.rail(true);
    await f.engine.press('left'); assert.equal(f.engine.focused, 'home');
    await f.engine.focus('one'); await f.reorder();
    assert.equal(f.props('one').nextFocusLeft, f.engine.tag('two'), 'no longer first: Left goes to the card now before it');
  } finally {await f.engine.unmount();}
});

for (const platform of ['android', 'tvos'] as const) test(`${platform}: Down from the mini player goes back to a button that stands in no region`, async () => {
  const f = await page(platform);
  try {
    await f.engine.focus('one');
    await f.account(true);
    for (const id of ['cancel', 'confirm']) {
      await f.engine.focus(id); await f.engine.focus(f.pill);
      // The model has no empty guides, so on tvOS the strip under the pill is read, not walked.
      if (platform === 'tvos') {assert.equal(f.props(f.strip).destinations[0].tag, f.engine.tag(id)); continue;}
      await f.engine.press('down');
      assert.equal(f.engine.focused, id);
    }
    await f.account(false);
    assert.equal(f.registry.looseFocus(), undefined, 'a button that is gone is not remembered');
    await f.engine.focus('two'); await f.engine.focus(f.pill);
    if (platform === 'tvos') {assert.equal(f.props(f.strip).destinations[0].tag, f.engine.tag('two')); return;}
    await f.engine.press('down'); assert.equal(f.engine.focused, 'two');
  } finally {await f.engine.unmount();}
});

test('tvOS: a card drawn while the rail is shut already points Left at it, so the way is there when the rail opens', async () => {
  const f = await page('tvos');
  try {
    const left = f.props('one').nextFocusLeft;
    assert.ok(left != null);
    // The page comes back before any focus event has said that the card holds focus, and is drawn again while the rail is shut.
    await f.rail(false); await f.rail(false);
    assert.equal(f.registry.capture(), undefined);
    assert.equal(f.props('one').nextFocusLeft, left);
    await f.engine.focus('one'); await f.rail(true);
    await f.engine.press('left'); assert.equal(f.engine.focused, 'home');
  } finally {await f.engine.unmount();}
});

test('Fire TV: a press the platform refuses asks for the target itself, and a press that moved focus or came with it does not', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 10_000});
  const h = hooks(), registry = registryModule.createFocusRegistry(), from = {regionId: 'form', childId: 'address'}, moves: string[] = [];
  let key: (event: {key: string; phase: string}) => void = () => {}, keyboard = false;
  const react = {...h.react, useEffect: (run: () => void) => {if (!started) {started = true; run();}}};
  let started = false;
  const load = async (OS: string) => (await screenModule(new URL('../src-next/kit/focus/useRefusedMove.ts', import.meta.url), {
    react, 'react-native': {Platform: {OS}, Keyboard: {isVisible: () => keyboard}}, '../../platform/tv-keys': {useTVKeyEvent: (listener: typeof key) => {key = listener;}}, './FocusRegion': {useOptionalFocusRegistry: () => registry},
  })).useRefusedMove;
  registry.attach(from, {requestTVFocus() {}}); registry.attach({regionId: 'form', childId: 'go'}, {requestTVFocus() {}});
  const use = async (OS: string) => {const hook = await load(OS); started = false; h.render(() => hook('down', from, () => {moves.push(OS); return true;}));};
  const press = (after: () => void = () => {}) => {key({key: 'down', phase: 'press'}); after(); t.mock.timers.tick(200);};
  await use('kepler');
  registry.didFocus(from);
  press(); assert.deepEqual(moves, [], 'the press that brought focus here is not a refused one');
  t.mock.timers.tick(300);
  press(() => registry.didFocus({regionId: 'form', childId: 'go'})); assert.deepEqual(moves, [], 'the platform moved focus');
  registry.didFocus(from); t.mock.timers.tick(400);
  key({key: 'up', phase: 'press'}); t.mock.timers.tick(200); assert.deepEqual(moves, [], 'another direction');
  keyboard = true; press(); assert.deepEqual(moves, [], 'the system keyboard owns the keys'); keyboard = false;
  press(); assert.deepEqual(moves, ['kepler']);
  await use('android'); t.mock.timers.tick(400); press(); assert.deepEqual(moves, ['kepler'], 'the other TVs follow the link as the key is pressed');
});
