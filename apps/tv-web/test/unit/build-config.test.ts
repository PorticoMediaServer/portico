import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {globForContext, replacementOf, replacementsFor, withNativeStyleNames} from '../../vite/config.ts';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.resolve(app, '../..');

test('a shared screen file the TV browser replaces resolves to its replacement', () => {
  const shared = path.join(repo, 'apps/native/src-next/platform/device-platform.ts');
  const replacement = path.join(app, 'src/overrides/native-next/platform/device-platform.ts');
  assert.equal(replacementOf(shared, path.join(repo, 'apps/native/src-next/shell/TVRail.tsx')), replacement);
  // The replacement itself still reaches the file it stands in for.
  assert.notEqual(replacementOf(shared, replacement), replacement);
});

test('a file with no replacement is left alone', () => {
  const shared = path.join(repo, 'apps/native/src-next/shell/TVRail.tsx');
  assert.deepEqual(replacementsFor(shared), []);
  assert.equal(replacementOf(shared, path.join(repo, 'apps/native/src-next/shell/Shell.tsx')), shared);
});

test('Metro\'s require.context becomes an import.meta.glob of the same files', () => {
  // The development gallery's pattern (`apps/native/src-next/dev/gallery-registry.ts`).
  assert.equal(globForContext('^\\.\\/families\\/.*\\.gallery\\.tsx?$'), './families/**/*.gallery.{ts,tsx}');
  assert.equal(globForContext('(screens|frames)\\/.*'), undefined);
});

test('React Native\'s gradient style is renamed to the web\'s, and a changed preprocessor stops the build', () => {
  const code = 'var PROPERTIES_STANDARD = {\n  end: \'insetInlineEnd\',\n};';
  assert.match(withNativeStyleNames(code), /experimental_backgroundImage: 'backgroundImage'/);
  assert.throws(() => withNativeStyleNames('var STANDARD = {};'), /style preprocessor has changed/);
});
