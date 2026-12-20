// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {startupWait} from '../src-next/shell/startup-recovery.ts';

type Node = {type: any; props: Record<string, any>};
const all = (value: any): Node[] => Array.isArray(value) ? value.flatMap(all) : value && typeof value === 'object' && 'props' in value
  ? [value, ...all(value.props.children)] : [];

async function boot(options: {os?: string; platform?: string; isPad?: boolean; reduce?: boolean; freshMotion?: boolean} = {}) {
  const animations: {value: any; config: any; complete?: (result: {finished: boolean}) => void; stopped: boolean}[] = [];
  const repeats: {value: any; animation: any; numberOfReps?: number; reverse?: boolean; reduceMotion?: string; stopped: boolean}[] = [];
  const cancelled: any[] = [], announcements: string[] = [];
  const makeMotion = () => ({reduce: options.reduce === true, duration: (name: string) => options.reduce ? 160 : name === 'slow' ? 320 : name === 'quick' ? 120 : 180});
  const stableMotion = makeMotion();
  const theme = {platform: options.platform ?? 'phone', isTV: options.platform === 'tv', textScale: 1,
    colors: {ink: '#071018', text: '#edf5fa', textSecondary: '#bfcbd4', accentStrong: '#5cb3e2'}};
  const inert = {visible: true, interactive: false, root: true}, live = {...inert, interactive: true};
  const linear = (value: number) => value;
  const {StartupBoot} = await screenModule(new URL('../src-next/shell/StartupBoot.tsx', import.meta.url), {'./startup-recovery': {startupWait},
    react: {...React, default: React},
    'react-native': {Image: 'Image', Text: 'Text', View: 'View', Platform: {OS: options.os ?? 'ios', isPad: options.isPad},
      StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}},
      AccessibilityInfo: {announceForAccessibility: (message: string) => {announcements.push(message);}}},
    'react-native-svg': {default: 'Svg', Circle: 'Circle'},
    // Boot exit, spinner and messages all run on Reanimated (UI thread): shared values record each timing/repeat.
    'react-native-reanimated': {default: {View: 'ReanimatedView'}, Easing: {linear, bezier: (...values: number[]) => values},
      ReduceMotion: {Never: 'never'},
      useSharedValue: (initial: number) => React.useRef((() => {
        let current = initial; const box: any = {};
        Object.defineProperty(box, 'value', {get: () => current, set: (next: any) => {
          if (next && typeof next === 'object' && next.kind === 'repeat') {
            const repeat = {value: box, animation: next.animation, numberOfReps: next.numberOfReps, reverse: next.reverse, reduceMotion: next.reduceMotion, stopped: false};
            repeats.push(repeat); box.running = repeat;
            current = next.animation?.kind === 'sequence' ? next.animation.steps.at(-1).toValue : next.animation?.toValue ?? current;
          } else if (next && typeof next === 'object' && 'toValue' in next) {
            const animation = {value: box, config: {...next.config, toValue: next.toValue}, complete: next.callback ? (result: {finished: boolean}) => next.callback(result.finished) : undefined, stopped: false};
            animations.push(animation); box.running = animation; current = next.toValue;
          } else current = next;
        }});
        return box;
      })()).current,
      withTiming: (toValue: number, config: object, callback?: (finished: boolean) => void) => ({toValue, config, callback}),
      withDelay: (delay: number, animation: any) => ({...animation, config: {...animation.config, delay}}),
      withSequence: (...steps: any[]) => ({kind: 'sequence', steps}),
      withRepeat: (animation: any, numberOfReps?: number, reverse?: boolean, callback?: (finished: boolean) => void, reduceMotion?: string) => ({kind: 'repeat', animation, numberOfReps, reverse, callback, reduceMotion}),
      cancelAnimation: (box: any) => {cancelled.push(box); if (box.running) box.running.stopped = true;},
      runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
      useAnimatedStyle: (fn: () => object) => fn()},
    '../../../../packages/i18n/src': {defaultI18n: {t: (key: string, values?: {server: string}) => key === 'accounts.brand' ? 'Portico' : key === 'status.loading' ? 'Loading' : key === 'next.boot.connecting' ? 'Connecting' : key === 'next.boot.stillConnecting' ? 'Still connecting' : `Connecting to ${values!.server}`}},
    '../kit/artwork': {ColourBackdrop: 'ColourBackdrop'},
    '../kit/theme': {useTheme: () => theme, nativeType: (value: unknown) => value}, '../kit/useMotion': {useMotion: () => options.freshMotion ? makeMotion() : stableMotion},
    '../kit/overlays/OverlayPaintContext': {OverlayPaintProvider: 'OverlayPaintProvider', OVERLAY_PAINT_INERT: inert, OVERLAY_PAINT_LIVE: live},
  });
  let props: any = {active: true, waiting: startupWait(0, true), serverName: 'Test server', children: React.createElement('Destination'), onHidden: () => {hidden++;}};
  let tree: any, hidden = 0;
  const previousRequire = Object.getOwnPropertyDescriptor(globalThis, 'require');
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (path: string) => {assert.equal(path, '../../assets/wordmark.png'); return 'wordmark';}});
  const restoreRequire = () => {if (previousRequire) Object.defineProperty(globalThis, 'require', previousRequire); else Reflect.deleteProperty(globalThis, 'require');};
  const host = createFabricHookHost(() => {tree = StartupBoot(props);});
  try {await act(() => host.mount());} catch (error) {await host.unmount(); restoreRequire(); throw error;}
  return {host: {unmount: async () => {await host.unmount(); restoreRequire();}}, animations, repeats, cancelled, announcements, linear, hidden: () => hidden, tree: () => tree, nodes: () => all(tree),
    async update(next: Record<string, unknown>) {props = {...props, ...next}; await act(() => host.rerender());}};
}

for (const [name, options, width, shape, spinner] of [
  ['phone', {os: 'ios'}, 176, 'top', 28],
  ['iPad', {os: 'ios', platform: 'tablet', isPad: true}, 224, 'side', 32],
  ['Android tablet', {os: 'android', platform: 'tablet'}, 176, 'side', 32],
  ['Apple TV', {os: 'ios', platform: 'tv'}, 640, 'side', 64],
  // The 1920 design canvas: 640 units are 320 dp (640 px at 1080p).
  ['Android TV', {os: 'android', platform: 'tv'}, 640, 'side', 64],
] as const)
test(`${name} boot uses the bound wordmark and backdrop geometry without moving the wordmark for its spinner`, async () => {
  const f = await boot(options);
  try {
    const image = f.nodes().find(node => node.type === 'Image')!;
    assert.equal(image.props.style.width, width); assert.equal(image.props.style.height, width * 405 / 1774);
    assert.ok(f.nodes().find(node => node.type === 'Layer'), 'boot stands on a layer of its own while it covers the shell');
    const before = {...image.props.style}; await f.update({waiting: startupWait(1_000, true)});
    assert.deepEqual(f.nodes().find(node => node.type === 'Image')!.props.style, before);
    assert.equal(f.nodes().find(node => node.type?.name === 'BootSpinner')!.props.size, spinner);
    const overlay = f.nodes().find(node => node.props.testID === 'native-startup-boot')!;
    assert.equal(overlay.props.focusable, false); assert.equal(overlay.props.accessibilityLabel, 'Portico, Loading');
    assert.equal(f.nodes().find(node => node.type === 'OverlayPaintProvider')!.props.mode.interactive, false);
  } finally {await f.host.unmount();}
});

for (const reduce of [false, true])
test(`${reduce ? 'reduced' : 'ordinary'} handoff keeps content fixed, blocks input until the layer leaves, and focuses only after commit`, async () => {
  const f = await boot({reduce});
  try {
    await f.update({active: false});
    // The overlay's fade carries the completion; the content's entrance is the delayed timing.
    const fade = f.animations.find(animation => animation.config.toValue === 0 && animation.complete)!;
    const enter = f.animations.find(animation => animation.config.delay !== undefined)!;
    assert.equal(fade.config.duration, reduce ? 160 : 320);
    assert.equal(enter.config.delay, reduce ? 0 : 60); assert.equal(enter.config.duration, reduce ? 160 : 320);
    assert.equal(f.animations.some(animation => animation.config.toValue === 1.05), !reduce);
    assert.equal(f.hidden(), 0); assert.equal(f.nodes()[1]!.props.importantForAccessibility, 'no-hide-descendants');
    await act(() => fade.complete!({finished: true}));
    assert.equal(f.nodes().some(node => node.props.testID === 'native-startup-boot'), false);
    assert.equal(f.nodes().find(node => node.type === 'OverlayPaintProvider')!.props.mode.interactive, true);
    assert.equal(f.nodes()[1]!.props.importantForAccessibility, 'auto'); assert.equal(f.hidden(), 1);
  } finally {await f.host.unmount();}
});

test('a retired fade completion cannot hide or focus a later boot opening', async () => {
  const f = await boot();
  try {
    await f.update({active: false}); const old = f.animations.find(animation => animation.complete)!;
    await f.update({active: true}); assert.equal(old.stopped, true);
    await act(() => old.complete!({finished: true}));
    assert.equal(f.hidden(), 0); assert.ok(f.nodes().find(node => node.props.testID === 'native-startup-boot'));
  } finally {await f.host.unmount();}
});

test('boot announces its short waiting messages without changing the deadline or server facts', async () => {
  const f = await boot();
  try {
    await f.update({waiting: startupWait(3_000, true)}); await f.update({waiting: startupWait(8_000, true)});
    assert.deepEqual(f.announcements, ['Connecting to Test server', 'Still connecting']);
  } finally {await f.host.unmount();}
});

test('BootSpinner rotates on the Reanimated UI thread, ignores unstable motion objects, and cancels on hide and unmount', async () => {
  const f = await boot({freshMotion: true});
  const BootSpinner = f.nodes().find(node => node.type?.name === 'BootSpinner')!.type;
  let spinnerProps = {shown: false, size: 64, stroke: 5};
  let spinnerTree: any;
  const spinnerHost = createFabricHookHost(() => {spinnerTree = BootSpinner(spinnerProps);});
  try {
    await act(() => spinnerHost.mount());
    assert.equal(spinnerTree.type, 'ReanimatedView');
    assert.equal(f.repeats.length, 0, 'hidden spinner must not start a UI-thread repeat');
    assert.equal(f.animations.length, 0, 'hidden spinner must not start an opacity fade on mount');

    spinnerProps = {...spinnerProps, shown: true};
    await act(() => spinnerHost.rerender());
    assert.equal(f.repeats.length, 1);
    const spin = f.repeats[0]!;
    assert.equal(spin.numberOfReps, -1);
    assert.equal(spin.reverse, false);
    assert.equal(spin.reduceMotion, 'never');
    assert.equal(spin.animation.toValue, 360);
    assert.equal(spin.animation.config.duration, 1_000);
    assert.equal(spin.animation.config.easing, f.linear);
    assert.equal(spin.animation.config.reduceMotion, 'never');
    assert.equal(spin.stopped, false);
    assert.equal(f.animations.length, 1);
    assert.equal(f.animations[0]!.config.toValue, 1);
    assert.equal(f.animations[0]!.config.duration, 320);
    assert.equal(f.animations[0]!.config.reduceMotion, 'never');

    // Unrelated rerenders with a fresh motion object must not restart or cancel the active loop.
    await act(() => spinnerHost.rerender());
    assert.equal(f.repeats.length, 1);
    assert.equal(spin.stopped, false);
    assert.deepEqual(spinnerTree.props.style[1].transform, [{rotate: '360deg'}]);

    // Hiding stops the repeat and fades opacity out.
    spinnerProps = {...spinnerProps, shown: false};
    await act(() => spinnerHost.rerender());
    assert.equal(spin.stopped, true);
    assert.equal(f.repeats.length, 1);
    assert.equal(f.animations.at(-1)!.config.toValue, 0);

    // Showing again starts a fresh repeat that is cancelled on unmount.
    spinnerProps = {...spinnerProps, shown: true};
    await act(() => spinnerHost.rerender());
    assert.equal(f.repeats.length, 2);
    const secondSpin = f.repeats[1]!;
    assert.equal(secondSpin.stopped, false);
    await spinnerHost.unmount();
    assert.equal(secondSpin.stopped, true);
    assert.equal(f.animations.at(-1)!.stopped, true);
  } finally {
    await spinnerHost.unmount();
    await f.host.unmount();
  }
});

test('BootSpinner pulses opacity on the UI thread under reduced motion and cancels cleanly', async () => {
  const f = await boot({reduce: true});
  const BootSpinner = f.nodes().find(node => node.type?.name === 'BootSpinner')!.type;
  let spinnerProps = {shown: true, size: 28, stroke: 2.5};
  let spinnerTree: any;
  const spinnerHost = createFabricHookHost(() => {spinnerTree = BootSpinner(spinnerProps);});
  try {
    await act(() => spinnerHost.mount());
    assert.equal(f.repeats.length, 1);
    const pulse = f.repeats[0]!;
    assert.equal(pulse.numberOfReps, -1);
    assert.equal(pulse.reverse, false);
    assert.equal(pulse.reduceMotion, 'never');
    assert.equal(pulse.animation.kind, 'sequence');
    assert.equal(pulse.animation.steps.length, 2);
    assert.equal(pulse.animation.steps[0].toValue, 1);
    assert.equal(pulse.animation.steps[0].config.duration, 800);
    assert.equal(pulse.animation.steps[0].config.easing, f.linear);
    assert.equal(pulse.animation.steps[0].config.reduceMotion, 'never');
    assert.equal(pulse.animation.steps[1].toValue, 0.4);
    assert.equal(pulse.animation.steps[1].config.duration, 800);
    assert.equal(pulse.animation.steps[1].config.easing, f.linear);
    assert.equal(pulse.animation.steps[1].config.reduceMotion, 'never');
    assert.deepEqual(spinnerTree.props.style[1].transform, [{rotate: '0deg'}]);

    spinnerProps = {...spinnerProps, shown: false};
    await act(() => spinnerHost.rerender());
    assert.equal(pulse.stopped, true);
  } finally {
    await spinnerHost.unmount();
    await f.host.unmount();
  }
});

test('BootMessage fades on Reanimated and cancels on unmount', async () => {
  const f = await boot();
  const BootMessage = f.nodes().find(node => node.type?.name === 'BootMessage')!.type;
  let msgProps = {visible: false, size: 15, children: 'Connecting'};
  let msgTree: any;
  const msgHost = createFabricHookHost(() => {msgTree = BootMessage(msgProps);});
  try {
    await act(() => msgHost.mount());
    assert.equal(msgTree.type, 'ReanimatedView');
    assert.equal(f.animations.length, 0);

    msgProps = {...msgProps, visible: true};
    await act(() => msgHost.rerender());
    assert.equal(f.animations.length, 1);
    assert.equal(f.animations[0]!.config.toValue, 1);
    assert.equal(f.animations[0]!.config.duration, 180);
    assert.equal(f.animations[0]!.config.reduceMotion, 'never');

    await msgHost.unmount();
    assert.equal(f.animations[0]!.stopped, true);
  } finally {
    await msgHost.unmount();
    await f.host.unmount();
  }
});
