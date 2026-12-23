import test from 'node:test';
import assert from 'node:assert/strict';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as geometry from '../src-next/kit/overlays/geometry.ts';
import * as overlayStack from '../src-next/kit/overlays/overlay-stack.ts';
import {screenModule} from './helpers/screen-harness.mjs';
import {tvFocusKit} from './helpers/tv-focus-kit.mjs';
import {tvKitOverlays} from './helpers/tv-kit-overlays.mjs';

const row = {id: 'row', orientation: 'horizontal' as const, order: ['a', 'b', 'c'], style: {flexDirection: 'row', gap: 20}};

for (const lite of [false, true]) {
  test(`Android, ${lite ? 'low-memory' : 'full'} controls: a control keeps its ring when a page over it goes`, async () => {
    const {engine, React, e, focus, Stop, ring} = await tvFocusKit({lite});
    let setOpen: (open: boolean) => void = () => {};
    const App = () => {
      const [open, set] = React.useState(false);
      setOpen = set;
      return e(focus.FocusProvider, {}, e(focus.CoveredSignal, {covered: open}, e(focus.FocusRegion, row, e(Stop, {id: 'a'}), e(Stop, {id: 'b'}))),
        open ? e(engine.native.Modal, {testID: 'page'}, e(focus.UncoveredWindow, {}, e(Stop, {id: 'inside'}))) : null);
    };
    await engine.render(e(App));
    await engine.focus('b');
    assert.equal(ring('b'), true);
    setOpen(true); await engine.settle();
    assert.equal(engine.focused, 'inside');
    assert.equal(ring('b'), false, 'a covered control draws no ring');
    setOpen(false); await engine.settle();
    assert.equal(engine.focused, 'b');
    assert.equal(ring('b'), true, 'the platform sends no event here, so the control has to remember');
    await engine.press('left');
    assert.deepEqual([ring('a'), ring('b')], [true, false]);
    await engine.unmount();
  });

  test(`Android, ${lite ? 'low-memory' : 'full'} controls: a control that is disabled and then left draws no ring once it is enabled again`, async () => {
    const {engine, React, e, focus, Stop, ring} = await tvFocusKit({lite});
    let setDisabled: (value: boolean) => void = () => {};
    const App = () => {
      const [disabled, set] = React.useState(false);
      setDisabled = set;
      return e(focus.FocusProvider, {}, e(focus.FocusRegion, row, e(Stop, {id: 'a'}), e(Stop, {id: 'b', disabled})));
    };
    await engine.render(e(App));
    await engine.focus('b');
    setDisabled(true); await engine.settle();
    await engine.focus('a');
    setDisabled(false); await engine.settle();
    assert.deepEqual([ring('a'), ring('b')], [true, false]);
    await engine.unmount();
  });
}

test('Android: after a dialog closes the registry names its opener, so removing that card moves focus to its neighbour', async () => {
  const kit = await tvFocusKit(), {engine, React, e, focus, Stop} = kit, {Dialog} = await tvKitOverlays(kit);
  let set: (next: {open?: boolean; cards?: string[]}) => void = () => {}, registry: any;
  const Probe = () => {registry = focus.useFocusRegistry(); return null;};
  const App = () => {
    const [state, update] = React.useState({open: false, cards: ['a', 'b', 'c']});
    set = next => update((now: typeof state) => ({...now, ...next}));
    return e(focus.FocusProvider, {}, e(Probe),
      e(focus.FocusRegion, {...row, order: state.cards}, state.cards.map((id: string) => e(Stop, {key: id, id}))),
      e(Dialog, {open: state.open, onOpenChange: (open: boolean) => set({open}), title: 'Remove', testID: 'dialog'}, e(Stop, {id: 'confirm'})));
  };
  await engine.render(e(App));
  await engine.focus('b');
  set({open: true}); await new Promise(resolve => setTimeout(resolve, 30)); await engine.settle();
  assert.notEqual(engine.focused, 'b', 'the dialog has focus');
  set({open: false}); await engine.settle();
  for (let i = 0; i < 4; i++) {await new Promise(resolve => setTimeout(resolve, 60)); await engine.settle();}
  assert.equal(engine.focused, 'b');
  assert.equal(registry.attachedFocus()?.childId, 'b');
  set({cards: ['a', 'c']}); await engine.settle();
  assert.equal(engine.focused, 'c', 'focus goes to the next card, not to the row\'s first');
  await engine.unmount();
});

/** The real overlay lifecycle on Vega, over a registry the test moves by hand. */
async function vegaOverlay() {
  const kit = await tvFocusKit(), {engine, React, e} = kit, react = {...React, default: React};
  const native = {...engine.native, Platform: {OS: 'kepler', isTV: true}};
  const registry = registryModule.createFocusRegistry(), asked: string[] = [];
  registry.configure({id: 'page', order: ['card', 'next']}); registry.configure({id: 'menu', order: ['first']});
  const add = (regionId: string, childId: string) => registry.attach({regionId, childId}, {requestTVFocus: () => {asked.push(childId);}});
  add('page', 'card'); add('page', 'next'); add('menu', 'first');
  const paint = await screenModule(new URL('../src-next/kit/overlays/OverlayPaintContext.tsx', import.meta.url), {react});
  const host = await screenModule(new URL('../src-next/kit/overlays/OverlayHost.tsx', import.meta.url), {react, 'react-native': native,
    '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}}, '../../platform/tv-menu': {captureTVMenuKey: () => () => {}},
    './OverlayPaintContext': paint, '../theme': {useTheme: () => kit.theme}, './geometry': geometry, './overlay-stack': overlayStack,
    '../focus': {FocusProvider: ({children}: any) => children, requestNativeFocus: registryModule.requestNativeFocus, useLayerCovered: () => false, useOptionalFocusRegistry: () => registry},
    '../navigation/back': {registerBack: () => () => {}}});
  let setOpen: (open: boolean) => void = () => {};
  const App = () => {const [open, set] = React.useState(false); setOpen = set; host.useOverlayLifecycle(open, true, () => {}, undefined, undefined, 0, 'menu'); return null;};
  registry.didFocus({regionId: 'page', childId: 'card'});
  await engine.render(e(App));
  setOpen(true); await engine.settle();
  registry.didFocus({regionId: 'menu', childId: 'first'});
  /** The menu goes and its content with it, so its focused control is already detached when the overlay closes. */
  const close = async () => {registry.attach({regionId: 'menu', childId: 'first'}, null); setOpen(false); await engine.settle(); asked.length = 0;};
  return {registry, asked, close, unmount: () => engine.unmount()};
}
const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('Vega: once focus has reached the opener, a move made before the next check is left alone', async () => {
  const {registry, asked, close, unmount} = await vegaOverlay();
  await close();
  registry.didFocus({regionId: 'page', childId: 'card'});
  registry.didFocus({regionId: 'page', childId: 'next'});
  await later(550);
  assert.deepEqual(asked, []);
  await unmount();
});
test('Vega: focus dropped elsewhere as the window goes is still brought back, until the viewer moves it', async () => {
  const {registry, asked, close, unmount} = await vegaOverlay();
  await close();
  registry.configure({id: 'rail', order: ['home', 'search']});
  for (const childId of ['home', 'search']) registry.attach({regionId: 'rail', childId}, {requestTVFocus() {}});
  registry.didFocus({regionId: 'rail', childId: 'home'});
  await later(45);
  assert.deepEqual(asked, ['card'], 'the platform dropped focus in the rail: the opener is asked again');
  registry.didFocus({regionId: 'rail', childId: 'search'});
  await later(450);
  assert.deepEqual(asked, ['card'], 'the viewer is moving: nothing pulls focus back');
  await unmount();
});
