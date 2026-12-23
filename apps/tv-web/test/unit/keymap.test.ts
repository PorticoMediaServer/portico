import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mergeKeymaps, remoteKeyOf, standardKeymap, tizenKeymap, webosKeymap, xboxKeymap} from '../../src/input/keymap.ts';

test('a keyboard drives the app: arrows, Enter, Escape and Backspace', () => {
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 37}), 'left');
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 40}), 'down');
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 13}), 'select');
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 27}), 'back');
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 8}), 'back');
  assert.equal(remoteKeyOf(standardKeymap, {key: 'MediaPlayPause'}), 'playPause');
});

test('the key name answers when the code is unknown or absent', () => {
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 0, key: 'ArrowUp'}), 'up');
  assert.equal(remoteKeyOf(standardKeymap, {key: 'GoBack'}), 'back');
  assert.equal(remoteKeyOf(standardKeymap, {keyCode: 9999, key: 'Unidentified'}), undefined);
});

test('LG remotes: Back 461, media and colour keys', () => {
  assert.equal(remoteKeyOf(webosKeymap, {keyCode: 461}), 'back');
  assert.equal(remoteKeyOf(webosKeymap, {keyCode: 415}), 'play');
  assert.equal(remoteKeyOf(webosKeymap, {keyCode: 19}), 'pause');
  assert.equal(remoteKeyOf(webosKeymap, {keyCode: 417}), 'fastForward');
  assert.equal(remoteKeyOf(webosKeymap, {keyCode: 403}), 'red');
});

test('Samsung remotes: Back 10009, play/pause 10252, Tools as options', () => {
  assert.equal(remoteKeyOf(tizenKeymap, {keyCode: 10009}), 'back');
  assert.equal(remoteKeyOf(tizenKeymap, {keyCode: 10252}), 'playPause');
  assert.equal(remoteKeyOf(tizenKeymap, {keyCode: 10135}), 'options');
  assert.equal(remoteKeyOf(tizenKeymap, {keyCode: 406}), 'blue');
  assert.equal(remoteKeyOf(tizenKeymap, {keyCode: 427}), 'channelUp');
});

test('Xbox controllers delivered as keys: A, B, the D-pad and the stick', () => {
  assert.equal(remoteKeyOf(xboxKeymap, {keyCode: 195}), 'select');
  assert.equal(remoteKeyOf(xboxKeymap, {keyCode: 196}), 'back');
  assert.equal(remoteKeyOf(xboxKeymap, {keyCode: 203}), 'up');
  assert.equal(remoteKeyOf(xboxKeymap, {keyCode: 214}), 'left');
  assert.equal(remoteKeyOf(xboxKeymap, {key: 'GamepadMenu'}), 'options');
});

test('merged keymaps: a later map wins for the same code, and names from every map stay', () => {
  const merged = mergeKeymaps(standardKeymap, webosKeymap, tizenKeymap, xboxKeymap);
  assert.equal(remoteKeyOf(merged, {keyCode: 461}), 'back');
  assert.equal(remoteKeyOf(merged, {keyCode: 10009}), 'back');
  assert.equal(remoteKeyOf(merged, {keyCode: 196}), 'back');
  assert.equal(remoteKeyOf(merged, {key: 'ArrowRight'}), 'right');
  assert.equal(remoteKeyOf(merged, {key: 'GamepadB'}), 'back');
  assert.equal(remoteKeyOf(mergeKeymaps({codes: {13: 'select'}}, {codes: {13: 'info'}}), {keyCode: 13}), 'info');
  assert.ok(Object.isFrozen(merged.codes));
});
