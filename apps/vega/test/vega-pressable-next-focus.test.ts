import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import * as React from 'react';
import * as focusShim from '../src/shims/focus.tsx';
import type {KeplerFocusManagerLike, NextFocusMap} from '../src/shims/focus.tsx';

async function loadPressableShim() {
  const filePath = fileURLToPath(new URL('../src/shims/pressable.tsx', import.meta.url));
  const source = await readFile(filePath, 'utf8');
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true},
    fileName: filePath,
  });
  const modules: Record<string, unknown> = {
    react: {...React, default: React},
    '@amazon-devices/react-native-kepler': {Pressable: 'Pressable'},
    './focus': focusShim,
    './canvas': {wrapCanvasMeasure: <T,>(value: T) => value},
    './snap': {useSnap: () => undefined},
    './typing': {isTyping: () => false, preferAfterTyping: () => {}},
  };
  const mod = {exports: {} as Record<string, any>};
  compileFunction(outputText, ['require', 'exports', 'module'], {filename: filePath})(
    (specifier: string) => {
      if (specifier in modules) return modules[specifier];
      throw new Error(`Unexpected import in pressable shim test: ${specifier}`);
    },
    mod.exports,
    mod,
  );
  return mod.exports as {
    guardedSyncKeplerNextFocus: (
      node: unknown,
      desired: NextFocusMap,
      applied: NextFocusMap,
      appliedFromTag: {current: number | null},
      available: boolean,
      manager?: KeplerFocusManagerLike,
    ) => boolean;
    notePressableTagAttached: (tag: number | null) => void;
    notePressableTagDetached: (tag: number | null) => void;
    resetPressableTagTracking: () => void;
    sanitizeKeplerNextFocusTag: (raw: unknown) => number | undefined;
  };
}

test('PR D (BUG-095): guardedSyncKeplerNextFocus deduplicates unchanged writes and rejects detached/invalid fromTag and toTag values', async () => {
  const {
    guardedSyncKeplerNextFocus,
    notePressableTagAttached,
    notePressableTagDetached,
    resetPressableTagTracking,
    sanitizeKeplerNextFocusTag,
  } = await loadPressableShim();

  resetPressableTagTracking();
  const setCalls: Array<[number, number, string]> = [];
  const clearCalls: Array<[number, string | undefined]> = [];
  const manager: KeplerFocusManagerLike = {
    setNextFocus: (from, to, dir) => setCalls.push([from, to, dir]),
    clearNextFocus: (from, dir) => clearCalls.push([from, dir]),
  };

  const fromNode = {_nativeTag: 10};
  const applied: NextFocusMap = {};
  const appliedFromTag = {current: null as number | null};

  // Initial attach & sync writes once.
  notePressableTagAttached(10);
  notePressableTagAttached(20);
  notePressableTagAttached(30);
  assert.equal(guardedSyncKeplerNextFocus(fromNode, {up: 20, down: 30}, applied, appliedFromTag, true, manager), true);
  assert.deepEqual(setCalls, [[10, 20, 'up'], [10, 30, 'down']]);

  // Repeating identical desired tags is a 0-call no-op (no C++ TurboModule spam).
  setCalls.length = 0;
  clearCalls.length = 0;
  assert.equal(guardedSyncKeplerNextFocus(fromNode, {up: 20, down: 30}, applied, appliedFromTag, true, manager), false);
  assert.deepEqual(setCalls, []);
  assert.deepEqual(clearCalls, []);

  // Unmounting target tag 30 causes sanitizeKeplerNextFocusTag(30) -> undefined and clears down instead of writing stale toTag!
  notePressableTagDetached(30);
  assert.equal(sanitizeKeplerNextFocusTag(30), undefined);
  assert.equal(sanitizeKeplerNextFocusTag(0), undefined);
  assert.equal(sanitizeKeplerNextFocusTag(-5), undefined);
  assert.equal(guardedSyncKeplerNextFocus(fromNode, {up: 20, down: 30}, applied, appliedFromTag, true, manager), true);
  assert.deepEqual(setCalls, [], 'never calls FocusManager.setNextFocus with detached toTag 30');
  assert.deepEqual(clearCalls, [[10, 'down']], 'clears stale down link cleanly');

  // Re-attaching a recycled tag 30 allows it again.
  notePressableTagAttached(30);
  assert.equal(sanitizeKeplerNextFocusTag(30), 30);

  // Detaching fromNode (tag 10) blocks any further setNextFocus/clearNextFocus calls on stale fromTag 10!
  setCalls.length = 0;
  clearCalls.length = 0;
  notePressableTagDetached(10);
  assert.equal(guardedSyncKeplerNextFocus(fromNode, {up: 20, down: 30}, applied, appliedFromTag, true, manager), false);
  assert.deepEqual(setCalls, [], 'never calls FocusManager.setNextFocus on detached fromTag 10');
  assert.deepEqual(clearCalls, [], 'never calls FocusManager.clearNextFocus on detached fromTag 10');

  resetPressableTagTracking();
});
