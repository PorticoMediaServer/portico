/**
 * The shared TV text field (`TVTextField`) over this app's own shims: Select mounts an input that
 * takes focus and brings the system keyboard up, and until the keyboard is done nothing on the
 * screen may take focus from it, whether the screen's guide or a control that has just appeared.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {fieldSpec} from '@portico/design';
import {createVegaFabricHarness} from './fabric-harness.ts';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Harness = Awaited<ReturnType<typeof createVegaFabricHarness>>;

/** The television's focus: one view has it, and moving it blurs that one and focuses the next. */
async function screen(guided = true) {
  let focused: number | undefined;
  /** What the app asked focus to go to, in order. */
  const asked: string[] = [];
  const name = (tag: number) => [...h.tagByTestId].find(([, held]) => held === tag)?.[0] ?? String(tag);
  const move = async (tag: number | undefined) => {
    if (focused === tag) return;
    const before = focused;
    focused = tag;
    // Two events, with everything the first sets off done before the second.
    if (before !== undefined) { h.propsByTag.get(before)?.onBlur?.({}); await wait(5); }
    if (tag !== undefined) h.propsByTag.get(tag)?.onFocus?.({});
    await wait(5);
  };
  const h: Harness = await createVegaFabricHarness({
    getFocused: () => focused,
    focus: tag => { asked.push(name(tag)); void move(tag); },
    blur: tag => { if (focused === tag) void move(undefined); },
  });
  const {React} = h;
  const native = {
    View: 'View', Text: 'Text', TextInput: h.TextInput, Platform: {OS: 'kepler'}, Keyboard: h.keyboard, useTVEventHandler: () => {},
    StyleSheet: {create: (value: unknown) => value, flatten: (value: unknown) => Object.assign({}, ...[value].flat(9).filter(Boolean))},
  };
  const colors = new Proxy({}, {get: () => '#ffffff'}), type = new Proxy({}, {get: () => ({})});
  const {TVTextField} = await h.load('../../native/src-next/kit/controls/TVTextField.tsx', {
    'react-native': native,
    '@portico/design': {fieldSpec},
    './Focusable': {Focusable: React.forwardRef(({preferredFocus, disabled, children, testID, onPress, onFocus, onBlur}: any, ref) =>
      React.createElement(h.Pressable, {ref, testID, preferredFocus, focusable: !disabled, onPress, onFocus, onBlur}, children))},
    './control-model': {colorAlpha: () => '#ffffff'},
    './FormError': {FormError: () => null},
    '../Icon': {Icon: () => null},
    '../theme': {useTheme: () => ({colors, type})},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({interactive: true})},
  });
  // Before anyone is signed in, a page stands outside the shell and has no front screen's guide around it.
  const show = async (field: object | null, result = false, button = true) => {
    await h.render(React.createElement(guided ? h.TVFocusGuideView : React.Fragment, guided ? {testID: 'page', focusable: true, autoFocus: true} : null,
      button && React.createElement(h.Pressable, {testID: 'button', focusable: true}),
      field && React.createElement(TVTextField, {testID: 'field', nativeID: 'input', value: 'dune', ...field}),
      result && React.createElement(h.Pressable, {testID: 'result', focusable: true, preferredFocus: true})));
    await h.drainFrames();
  };
  const tag = (id: string) => h.tagByTestId.get(id)!;
  /** The input the keyboard writes to: the newest one, as each turn at typing mounts its own. */
  const input = () => [...h.propsByTag].filter(([, props]) => props.nativeID === 'input').at(-1)!;
  const select = async () => {
    await move(tag('field'));
    asked.length = 0;
    h.propsByTag.get(tag('field'))!.onPress();
    await wait(20);
    await h.drainFrames();
    assert.equal(input()[1].autoFocus, true);
    // Focus leaves the drawn field first, and the input has it a moment later.
    await move(undefined);
    await wait(30);
    await move(input()[0]);
  };
  return {h, asked, show, select, move, tag, input, get focused() { return focused === undefined ? undefined : name(focused); }};
}

test('the keyboard keeps focus while results arrive under it, and Back gives it to them', async () => {
  const s = await screen();
  try {
    await s.show({});
    await s.select();
    assert.equal(s.h.typing.isTyping(), true);
    await s.show({}, true);
    await wait(100);
    assert.deepEqual(s.asked, [], 'neither the page nor the result took focus from the input');
    // The system closes the keyboard with this press and gives the app the same press.
    assert.equal(s.h.backHandler.press(), true, 'Back is the keyboard\'s, not the screen\'s');
    s.h.keyboard.hide();
    await s.h.drainFrames();
    assert.equal(s.h.typing.isTyping(), false);
    await wait(300);
    assert.equal(s.focused, 'result');
    // Volta would let Up and Down into it, and bring the keyboard up over a field nobody opened.
    assert.deepEqual([...s.h.propsByTag.values()].filter(props => props.nativeID === 'input' && !props.autoFocus), [], 'a field at rest has no input on the screen');
    await wait(400);
    assert.equal(s.h.backHandler.press(), false, 'the next Back is the screen\'s');
  } finally {
    await s.h.dispose();
  }
});

test('with nothing else asking, focus goes back to the field when the keyboard closes', async () => {
  const s = await screen();
  try {
    await s.show({});
    await s.select();
    s.h.keyboard.hide();
    await s.h.drainFrames();
    await wait(100);
    assert.equal(s.focused, 'field');
    assert.equal(s.h.typing.isTyping(), false);
  } finally {
    await s.h.dispose();
  }
});

test('with no guide around the page, Back still gives focus to the field and not to its hidden input', async () => {
  const s = await screen(false);
  try {
    await s.show({});
    await s.select();
    // The system reports the keyboard hidden, and does not blur the input.
    s.h.keyboard.hide();
    await s.h.drainFrames();
    await wait(100);
    assert.equal(s.focused, 'field');
    assert.deepEqual([...s.h.propsByTag.values()].filter(props => props.nativeID === 'input' && !props.autoFocus), []);
    // The viewer moves on, and focus is not pulled back once the keyboard has given up Back.
    await s.move(s.tag('button'));
    await wait(900);
    assert.equal(s.focused, 'button');
  } finally {
    await s.h.dispose();
  }
});

test('with no guide around the page, a page that replaces a submitted form late gets focus', async () => {
  const s = await screen(false);
  try {
    await s.show({onSubmitEditing: () => {}}, false, false);
    await s.select();
    s.input()[1].onSubmitEditing({nativeEvent: {text: 'dune'}});
    await s.show({editable: false}, false, false); // the server is being asked: nothing can take focus
    await s.move(undefined);
    await wait(800);
    assert.equal(s.focused, undefined);
    await s.show(null);
    await wait(50);
    assert.equal(s.focused, 'button');
  } finally {
    await s.h.dispose();
  }
});

test('focus the viewer or a page has placed after typing is left where it is', async () => {
  const s = await screen(false);
  try {
    await s.show({onSubmitEditing: () => {}});
    await s.select();
    s.input()[1].onSubmitEditing({nativeEvent: {text: 'dune'}});
    await s.move(s.tag('button'));
    await wait(600);
    s.asked.length = 0;
    await s.show({}, false);
    await s.move(undefined);
    await wait(100);
    assert.deepEqual(s.asked, [], 'the hand-over ended with that landing');
  } finally {
    await s.h.dispose();
  }
});

test('a form that is submitted and goes away leaves focus on the screen, not nowhere', async () => {
  const s = await screen();
  try {
    await s.show({onSubmitEditing: () => {}});
    await s.select();
    s.input()[1].onSubmitEditing({nativeEvent: {text: 'dune'}});
    await s.show(null);
    await s.move(undefined); // the view that had focus is gone
    assert.equal(s.h.typing.isTyping(), false, 'an input removed while it had the keyboard has ended its turn');
    await wait(700);
    await s.h.drainFrames();
    assert.equal(s.focused, 'button');
  } finally {
    await s.h.dispose();
  }
});

test('an input that never gets the focus it asked for does not keep Back for ever', async () => {
  const s = await screen();
  try {
    await s.show({});
    await s.move(s.tag('field'));
    s.h.propsByTag.get(s.tag('field'))!.onPress();
    await wait(20);
    await s.h.drainFrames();
    assert.equal(s.h.typing.isTyping(), true);
    s.h.keyboard.hide(); // that of another field, closing late
    await wait(1600);
    assert.equal(s.h.typing.isTyping(), false);
  } finally {
    await s.h.dispose();
  }
});
