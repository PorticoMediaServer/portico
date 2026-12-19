import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {createSafeAccessibilityInfo} from '../src/shims/accessibility.ts';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('AccessibilityInfo.setAccessibilityFocus swallows Bridgeless UIManager.getConstants() null TypeError', () => {
  let calledWith: number | undefined;
  const sdk = {
    setAccessibilityFocus(reactTag: number) {
      calledWith = reactTag;
      // Mirrors legacySendAccessibilityEvent.kepler.js when BridgelessUIManager.getConstants() returns null.
      const constants = null as unknown as {AccessibilityEventTypes: {typeViewFocused: number}};
      void constants.AccessibilityEventTypes.typeViewFocused;
    },
    sendAccessibilityEvent() {},
  };

  const safe = createSafeAccessibilityInfo(sdk);
  assert.doesNotThrow(() => safe.setAccessibilityFocus(42));
  assert.equal(calledWith, 42);
});

test('AccessibilityInfo.sendAccessibilityEvent swallows legacy Paper/Bridgeless crashes', () => {
  let seen: [unknown, unknown] | undefined;
  const sdk = {
    setAccessibilityFocus() {},
    sendAccessibilityEvent(handle: unknown, eventType: unknown) {
      seen = [handle, eventType];
      throw new TypeError("Cannot read property 'AccessibilityEventTypes' of null");
    },
  };

  const safe = createSafeAccessibilityInfo(sdk);
  assert.doesNotThrow(() => safe.sendAccessibilityEvent({tag: 7}, 'focus'));
  assert.deepEqual(seen, [{tag: 7}, 'focus']);
});

test('AccessibilityInfo forwards working calls and delegates all other methods untouched', async () => {
  const calls: string[] = [];
  const sdk = {
    prefix: 'vega',
    setAccessibilityFocus(reactTag: number) {
      calls.push(`focus:${reactTag}`);
    },
    sendAccessibilityEvent(_handle: unknown, eventType: string) {
      calls.push(`event:${eventType}`);
    },
    announceForAccessibility(message: string) {
      calls.push(`announce:${this.prefix}:${message}`);
    },
    async isScreenReaderEnabled() {
      return true;
    },
    addEventListener(name: string, _handler: (v: boolean) => void) {
      calls.push(`listen:${name}`);
      return {remove() { calls.push(`remove:${name}`); }};
    },
  };

  const safe = createSafeAccessibilityInfo(sdk);
  safe.setAccessibilityFocus(99);
  safe.sendAccessibilityEvent({}, 'focus');
  safe.announceForAccessibility('Ready');
  assert.equal(await safe.isScreenReaderEnabled(), true);
  const sub = safe.addEventListener('screenReaderChanged', () => {});
  sub.remove();

  assert.deepEqual(calls, [
    'focus:99',
    'event:focus',
    'announce:vega:Ready',
    'listen:screenReaderChanged',
    'remove:screenReaderChanged',
  ]);
});

test('react-native shim explicitly exports a guarded AccessibilityInfo override', () => {
  const shimPath = path.join(appDir, 'src/shims/react-native.ts');
  const source = fs.readFileSync(shimPath, 'utf8');
  const sf = ts.createSourceFile(shimPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const exportedAccessibilityInfo = sf.statements.some(stmt => {
    if (!ts.isVariableStatement(stmt)) return false;
    const mods = ts.getModifiers(stmt);
    if (!mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
    return stmt.declarationList.declarations.some(
      decl => ts.isIdentifier(decl.name) && decl.name.text === 'AccessibilityInfo',
    );
  });

  assert.equal(exportedAccessibilityInfo, true, 'apps/vega/src/shims/react-native.ts must explicitly export AccessibilityInfo');
});
