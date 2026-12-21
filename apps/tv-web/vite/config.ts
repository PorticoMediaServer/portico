/**
 * The build of the shared TV screens for television browsers. A family's app (`apps/webos`,
 * `apps/tizen`, `apps/xbox`) builds with this same configuration and differs only in its platform
 * adapter (`scripts/build-platform.mjs`).
 *
 * The screens are the TV app's (`apps/native/src-next`), read in place and never copied, as the Fire
 * TV app reads them (`apps/vega/metro.config.js`):
 *
 * 1. `react-native` is `src/shims/react-native.ts`: react-native-web plus the television exports
 *    (focus guides, remote keys, Portico's modules) the shared screens use. Native libraries with no
 *    browser build are replaced by the files in `src/shims`; Amazon's SDK, which the Fire TV bridge
 *    is written against, by the browser stand-ins in `src/sdk`.
 * 2. A shared file that cannot be right in a television browser is replaced by the file at the same
 *    path under `src/overrides/native-next` (or `packages`, or `vega` for the Fire TV bridge). Where
 *    TV-web has none, the Fire TV app's own replacement (`apps/vega/src/overrides/native-next`) is
 *    used: both run the screens without React Native's native runtime. Each replacement may import
 *    the file it replaces (to wrap it): that import resolves to the next file down the chain.
 * 3. Every bare import, from anywhere in the repository, resolves to this app's node_modules, so the
 *    shared sources never need apps/native's or the root's installs.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import legacy from '@vitejs/plugin-legacy';
import {transformWithOxc, type Plugin, type UserConfig} from 'vite';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(app, '../..');
const nextSrc = path.join(repo, 'apps/native/src-next');
const nativeApp = path.join(repo, 'apps/native');
const vegaApp = path.join(repo, 'apps/vega');
const vegaSrc = path.join(vegaApp, 'src');
const packages = path.join(repo, 'packages');
const overrides = path.join(app, 'src/overrides');
const shims = path.join(app, 'src/shims');
const sdk = path.join(app, 'src/sdk');
const shim = path.join(shims, 'react-native.ts');
const entry = path.join(app, 'src/main.tsx');
const local = createRequire(path.join(app, 'package.json'));

/** Native libraries with no browser build, and Amazon's SDK, by the name the sources import. */
const replaced: Readonly<Record<string, string>> = {
  'react-native-reanimated': path.join(shims, 'reanimated/index.ts'),
  'react-native-worklets': path.join(shims, 'reanimated/index.ts'),
  '@react-native-community/blur': path.join(shims, 'blur.tsx'),
  '@react-native-masked-view/masked-view': path.join(shims, 'masked-view.tsx'),
  'react-native-screens': path.join(shims, 'screens.tsx'),
  'react-native-safe-area-context': path.join(shims, 'safe-area.tsx'),
  'react-native-gesture-handler': path.join(shims, 'gesture-handler.tsx'),
  'react-native-webview': path.join(shims, 'webview.tsx'),
  '@react-native/assets-registry/registry': path.join(shims, 'assets-registry.ts'),
  '@amazon-devices/react-native-kepler': path.join(sdk, 'kepler.ts'),
  '@amazon-devices/react-native-w3cmedia': path.join(sdk, 'w3cmedia.tsx'),
  '@amazon-devices/keplerscript-netmgr-lib': path.join(sdk, 'netmgr.ts'),
  '@amazon-devices/keplercrypto': path.join(sdk, 'crypto.ts'),
  '@amazon-devices/kepler-file-system': path.join(sdk, 'file-system.ts'),
  '@amazon-devices/react-native-device-info': path.join(sdk, 'device-info.ts'),
  '@amazon-devices/kepler-system-info': path.join(sdk, 'system-info.ts'),
  '@amazon-devices/kepler-graphics': path.join(sdk, 'graphics.ts'),
  '@portico/design': path.join(packages, 'design/src/index.ts'),
};

/** Files read by the Fire TV sources that mean this app's own here. */
const remapped: Readonly<Record<string, string>> = {
  [path.join(vegaApp, 'app.json')]: path.join(app, 'src/app-settings.json'),
  [path.join(vegaApp, 'package.json')]: path.join(app, 'package.json'),
};

const within = (dir: string, file: string) => file === dir || file.startsWith(dir + path.sep);

/** The replacement roots, most specific first, for a file under each shared root. */
const chains: readonly (readonly [string, readonly string[]])[] = [
  [nextSrc, [path.join(overrides, 'native-next'), path.join(vegaSrc, 'overrides/native-next')]],
  [packages, [path.join(overrides, 'packages')]],
  [vegaSrc, [path.join(overrides, 'vega')]],
];

/** The files that stand in for `file`, most specific first (empty when it is used as it is). */
export function replacementsFor(file: string): string[] {
  for (const [root, roots] of chains) {
    if (!within(root, file)) continue;
    const relative = path.relative(root, file).replace(/\.(tsx?|jsx?)$/, '');
    const found: string[] = [];
    for (const replacements of roots) {
      for (const extension of ['.ts', '.tsx']) {
        const candidate = path.join(replacements, relative + extension);
        if (fs.existsSync(candidate)) { found.push(candidate); break; }
      }
    }
    return found;
  }
  return [];
}

/** What an import of `file` from `importer` resolves to: the first replacement, or the next one
 * below the importer when a replacement imports the file it replaces. */
export function replacementOf(file: string, importer: string): string {
  const chain = replacementsFor(file);
  const at = chain.indexOf(importer);
  if (at < 0) return chain[0] ?? file;
  return chain[at + 1] ?? file;
}

function resolver(adapter: string): Plugin {
  return {
    name: 'portico-tv-web-resolve',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith('\0')) return null;
      if (source === '@portico/tv-platform') return adapter;
      if (source === 'react-native') return importer === shim ? this.resolve('react-native-web', entry, {...options, skipSelf: true}) : shim;
      if (replaced[source]) return replaced[source];
      if (source === 'react-native-svg' && !importer.includes(`${path.sep}react-native-svg${path.sep}`)) return local.resolve('react-native-svg/lib/module/ReactNativeSVG.web.js');
      if (source.startsWith('@/')) return this.resolve(path.join(nextSrc, source.slice(2)), importer, {...options, skipSelf: true});
      if (source.startsWith('.') || path.isAbsolute(source)) {
        const resolved = await this.resolve(source, importer, {...options, skipSelf: true});
        if (!resolved || resolved.external) return resolved;
        const id = resolved.id.split('?')[0]!;
        if (remapped[id]) return remapped[id];
        const replacement = replacementOf(id, importer);
        return replacement === id ? resolved : replacement;
      }
      // Bare imports from sources outside this app: this app's node_modules.
      if (!within(app, importer) && !/^[a-z]+:/.test(source)) return this.resolve(source, entry, {...options, skipSelf: true});
      return null;
    },
  };
}

const ASSET = /\.(png|jpe?g|gif|webp|svg|ttf|otf|woff2?)$/;
const CONTEXT = /\brequire\.context\(\s*(['"])\.\/\1\s*,\s*true\s*,\s*\/((?:\\\/|[^/])+)\/\s*\)/g;

/** The file pattern a `require.context` expression names, for `import.meta.glob`; undefined when
 * the expression uses more of the regular-expression language than a file pattern can say. */
export function globForContext(expression: string): string | undefined {
  let rest = expression.replace(/^\^/, '').replace(/\$$/, '');
  if (rest.startsWith('\\.\\/')) rest = rest.slice(4);
  let extension = '';
  const optional = /\\\.([tj])sx\?$/.exec(rest);
  if (optional) { extension = `.{${optional[1]}s,${optional[1]}sx}`; rest = rest.slice(0, optional.index); }
  rest = rest.replace(/\.\*/g, '**/*').replace(/\\\//g, '/').replace(/\\\./g, '.');
  if (/[\\()[\]|+?^$]/.test(rest)) return undefined;
  return `./${rest}${extension}`;
}
const REQUIRE = /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g;

/**
 * The shared sources load assets, JSON and a few screens with `require`, as Metro allows. Each
 * literal `require` becomes an import (an asset's URL, a JSON document, or a module's exports), and
 * `typeof require === 'function'` is true, as it is under Metro.
 */
function requireAsImport(): Plugin {
  const sources = [nextSrc, vegaSrc, packages, nativeApp];
  return {
    name: 'portico-tv-web-require',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0]!;
      if (!/\.(tsx?|jsx?)$/.test(file) || file.includes(`${path.sep}node_modules${path.sep}`) || !sources.some(root => within(root, file))) return null;
      if (!code.includes('require')) return null;
      // Metro's `require.context`: the same files, found by Vite at build time.
      const original = code;
      code = code.replace(CONTEXT, (match, _quote, expression: string) => {
        const glob = globForContext(expression);
        if (!glob) return match;
        return `((modules) => Object.assign((key) => modules[key], {keys: () => Object.keys(modules).filter(key => /${expression}/.test(key))}))(import.meta.glob(${JSON.stringify(glob)}, {eager: true}))`;
      });
      const imports: string[] = [];
      const names = new Map<string, string>();
      const lines = code.split('\n').map(line => {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return line;
        return line.replace(/typeof require === ['"]function['"]/g, 'true').replace(REQUIRE, (_match, _quote, specifier: string) => {
          let name = names.get(specifier);
          if (!name) {
            name = `__porticoRequire${names.size}`;
            names.set(specifier, name);
            const whole = ASSET.test(specifier) || specifier.endsWith('.json');
            imports.push(whole ? `import ${name} from ${JSON.stringify(specifier)};` : `import * as ${name} from ${JSON.stringify(specifier)};`);
          }
          return name;
        });
      });
      const out = imports.join('') + lines.join('\n');
      return out === original ? null : {code: out, map: null};
    },
  };
}

/** React Native libraries that publish JSX in `.js` files. */
const jsxInJs = /[\\/]node_modules[\\/]react-native-qrcode-svg[\\/].*\.js$/;
function libraryJsx(): Plugin {
  return {
    name: 'portico-tv-web-library-jsx',
    enforce: 'pre',
    async transform(code, id) {
      if (!jsxInJs.test(id)) return null;
      const result = await transformWithOxc(code, id, {lang: 'jsx', jsx: {runtime: 'automatic'}});
      return {code: result.code, map: result.map};
    },
  };
}

/**
 * React Native's `experimental_backgroundImage` (a CSS gradient: profile faces, scrims, the player's
 * shades) is CSS `backgroundImage` on the web. react-native-web passes style names it does not know
 * through unchanged, so it is added to the names its style preprocessor renames. The build stops if
 * a later react-native-web no longer has that table, rather than drawing every gradient clear.
 */
const stylePreprocessor = /[\\/]react-native-web[\\/]dist[\\/]exports[\\/]StyleSheet[\\/]preprocess\.js$/;
const RENAMED_STYLES = 'var PROPERTIES_STANDARD = {';
export function withNativeStyleNames(code: string): string {
  if (!code.includes(RENAMED_STYLES)) throw new Error('react-native-web\'s style preprocessor has changed: map experimental_backgroundImage again.');
  return code.replace(RENAMED_STYLES, `${RENAMED_STYLES}\n  experimental_backgroundImage: 'backgroundImage',`);
}
function nativeStyleNames(): Plugin {
  return {
    name: 'portico-tv-web-native-style-names',
    enforce: 'pre',
    transform(code, id) {
      return stylePreprocessor.test(id) ? {code: withNativeStyleNames(code), map: null} : null;
    },
  };
}

/**
 * Television apps are opened from `file://` (LG, Samsung), where a module script is refused as a
 * cross-origin request: the build is one classic script, loaded in order with `defer`.
 */
function classicScripts(): Plugin {
  return {
    name: 'portico-tv-web-classic-scripts',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler: html => html
        .replace(/<script type="module" crossorigin src=/g, '<script defer src=')
        .replace(/<link rel="stylesheet" crossorigin href=/g, '<link rel="stylesheet" href='),
    },
  };
}

/** Build notes about libraries' own module directives and imports that are already in the bundle. */
const quiet = new Set(['MODULE_LEVEL_DIRECTIVE', 'INEFFECTIVE_DYNAMIC_IMPORT']);

export type TvWebBuildOptions = Readonly<{
  mode: string;
  /** The platform adapter module (`apps/<family>/src/platform.ts`); the generic one when absent. */
  adapter?: string;
  /** Where the build is written. */
  outDir?: string;
  /** Write source maps beside the bundle (`TV_WEB_SOURCEMAP=1`). Off by default: they are several
   * times the bundle's size and would otherwise be packaged into every `.ipk`, `.wgt` and Xbox app. */
  sourcemap?: boolean;
}>;

/** The oldest television engines in support run Chromium 79 (LG webOS 6). */
export const BROWSER_TARGET = 'chrome79';

export function tvWebConfig(options: TvWebBuildOptions): UserConfig {
  const production = options.mode === 'production';
  return {
    root: app,
    // One compiler configuration for every source (shared ones included): see the file.
    tsconfig: path.join(app, 'tsconfig.build.json'),
    base: './',
    plugins: [
      resolver(options.adapter ?? path.join(app, 'src/platform/default-adapter.ts')),
      requireAsImport(),
      libraryJsx(),
      nativeStyleNames(),
      // Syntax is compiled down to the target; the built-in functions the bundle uses that those
      // engines lack (Array.prototype.at, structuredClone…) are added from core-js.
      legacy({renderLegacyChunks: false, modernPolyfills: true, modernTargets: ['chrome >= 79']}),
      classicScripts(),
    ],
    resolve: {
      extensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.mjs', '.js', '.jsx', '.json'],
      dedupe: ['react', 'react-dom', 'react-native-web'],
    },
    oxc: {jsx: {runtime: 'automatic'}},
    define: {
      __DEV__: JSON.stringify(!production),
      'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
      global: 'globalThis',
    },
    server: {fs: {allow: [repo]}},
    // The development server pre-bundles libraries without the plugins above: the style names are
    // added there too.
    optimizeDeps: {rolldownOptions: {plugins: [nativeStyleNames()]}},
    build: {
      target: BROWSER_TARGET,
      outDir: options.outDir ?? path.join(app, 'dist'),
      emptyOutDir: true,
      sourcemap: options.sourcemap === true,
      chunkSizeWarningLimit: 8000,
      assetsInlineLimit: 0,
      modulePreload: false,
      rolldownOptions: {
        output: {format: 'iife', codeSplitting: false},
        onLog(level, log, handler) {
          if (log.code && quiet.has(log.code)) return;
          handler(level, log);
        },
      },
    },
    experimental: {
      // An asset's address is relative to the page, which a classic script can read.
      renderBuiltUrl: (filename, {hostType}) => (hostType === 'js' ? {runtime: `new URL(${JSON.stringify(filename)}, document.baseURI).href`} : {relative: true}),
    },
  };
}
