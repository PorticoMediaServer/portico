import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {globForContext, replacementOf, replacementsFor, tvWebConfig, withNativeStyleNames} from '../../vite/config.ts';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.resolve(app, '../..');

test('a shared screen file the TV browser replaces resolves to its replacement', () => {
  const shared = path.join(repo, 'apps/native/src-next/platform/device-platform.ts');
  const replacement = path.join(app, 'src/overrides/native-next/platform/device-platform.ts');
  assert.equal(replacementOf(shared, path.join(repo, 'apps/native/src-next/shell/TVRail.tsx')), replacement);
  // The replacement itself still reaches the file it stands in for.
  assert.notEqual(replacementOf(shared, replacement), replacement);
});

test('sign-in uses the TV-web installation, not the Fire TV app\'s', () => {
  const shared = path.join(repo, 'apps/native/src-next/platform/installation.ts');
  assert.equal(replacementOf(shared, path.join(repo, 'apps/native/src-next/platform/installation-host.ts')),
    path.join(app, 'src/overrides/native-next/platform/installation.ts'));
});

test('no Fire TV replacement that names the device as a Fire TV reaches the TV-web build', () => {
  // The Fire TV app's replacements fill in wherever TV-web has none. One that reads the Fire TV
  // app's platform word (`apps/vega/src/platform.ts`) would report an LG, Samsung or Xbox as `vega`.
  const fireTv = path.join(repo, 'apps/vega/src/overrides/native-next');
  const fireTvPlatform = path.join(repo, 'apps/vega/src/platform');
  const files = fs.readdirSync(fireTv, {recursive: true, encoding: 'utf8'}).filter(name => /\.tsx?$/.test(name));
  const naming = files.filter(name => [...fs.readFileSync(path.join(fireTv, name), 'utf8').matchAll(/from\s+'([^']+)'/g)]
    .some(([, specifier]) => specifier!.startsWith('.') && path.resolve(path.dirname(path.join(fireTv, name)), specifier!) === fireTvPlatform));
  assert.ok(naming.length >= 2, 'the Fire TV replacements that name the platform were found');
  for (const name of naming) {
    const shared = path.join(repo, 'apps/native/src-next', name);
    assert.ok(replacementsFor(shared)[0]?.startsWith(path.join(app, 'src/overrides') + path.sep), `${name} has a TV-web replacement`);
  }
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

test('source maps stay out of a build unless asked for', () => {
  // They are several times the bundle's size: a family's package carries only what the set runs.
  assert.equal(tvWebConfig({mode: 'production'}).build?.sourcemap, false);
  assert.equal(tvWebConfig({mode: 'production', adapter: path.join(repo, 'apps/webos/src/platform.ts')}).build?.sourcemap, false);
  assert.equal(tvWebConfig({mode: 'production', sourcemap: true}).build?.sourcemap, true);
});
