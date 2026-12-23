// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

test('phone PIN keeps one real numeric input, strips non-digits and submits the fourth digit once', async () => {
  const {PhonePINEntry} = await screenModule(new URL('../src-next/kit/accounts/PhonePINEntry.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'ios'}, View: 'View', TextInput: 'TextInput', StyleSheet: {absoluteFill: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0}}},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 390})},
  });
  const completed: string[] = [];
  let setValue: (value: string) => void = () => {}, tree: any;
  const host = createFabricHookHost(() => {
    const [value, set] = React.useState('');
    setValue = set;
    tree = PhonePINEntry({value, onChange: set, onComplete: (code: string) => completed.push(code)});
  });
  await act(() => host.mount());
  try {
    const input = () => nodes(tree).find(node => node.type === 'TextInput');
    assert.equal(input().props.keyboardType, 'number-pad');
    assert.equal(input().props.maxLength, 4);
    assert.equal(input().props.accessibilityLabel, defaultI18n.t('pin.fourDigit'));
    await act(() => input().props.onChangeText('1'));
    await act(() => input().props.onChangeText('12a'));
    assert.deepEqual(completed, [], 'a partial or non-numeric entry never submits');
    await act(() => input().props.onChangeText('1234'));
    assert.deepEqual(completed, ['1234'], 'the fourth digit submits once');
    await act(() => input().props.onChangeText('12345'));
    assert.deepEqual(completed, ['1234'], 'an overlong edit does not submit again');
    await act(() => setValue(''));
    await act(() => input().props.onChangeText('1234'));
    assert.deepEqual(completed, ['1234', '1234'], 'a cleared wrong PIN can be entered again');
  } finally {await host.unmount();}
});

test('on an iPad the drawn number pad starts with nothing focused, so the system\'s floating bar never covers 0 and Delete', async () => {
  const field = async (Platform: any) => {
    let blurred = 0, tree: any, set: (value: string) => void = () => {};
    const {PhonePINEntry} = await screenModule(new URL('../src-next/kit/accounts/PhonePINEntry.tsx', import.meta.url), {
      react: {...React, default: React}, 'react-native': {Platform, Text: 'Text', View: 'View', TextInput: 'TextInput', StyleSheet: {absoluteFill: {}}},
      '../../../../../packages/i18n/src': {defaultI18n}, '../theme': {useTheme: () => createTheme({isTV: false, width: 820})},
    });
    const host = createFabricHookHost(() => {const [value, change] = React.useState(''); set = change; tree = PhonePINEntry({value, onChange: change, softKeyboard: false});});
    await act(() => host.mount());
    const input = () => nodes(tree).find(node => node.type === 'TextInput');
    (input().props.ref ?? input().ref).current = {blur: () => {blurred++;}};
    return {input, host, blurred: () => blurred, pad: (value: string) => act(() => set(value))};
  };
  const pad = await field({OS: 'ios', isPad: true});
  try {
    const props = pad.input().props;
    assert.equal(props.autoFocus, false); assert.equal(props.disableKeyboardShortcuts, true); assert.equal(props.textContentType, 'none');
    await act(() => props.onChangeText('1')); assert.equal(pad.blurred(), 0, 'a hardware keyboard keeps typing');
    await pad.pad('12'); assert.equal(pad.blurred(), 1, 'the pad lets the field go');
  } finally {await pad.host.unmount();}
  for (const phone of [{OS: 'ios'}, {OS: 'android'}]) {
    const other = await field(phone);
    try {assert.equal(other.input().props.autoFocus, true); assert.equal(other.input().props.disableKeyboardShortcuts, undefined); await other.pad('1'); assert.equal(other.blurred(), 0);}
    finally {await other.host.unmount();}
  }
});
