/**
 * The packaging, checked where it is written: the native package is built on Windows, so these
 * tests hold what can drift unseen on any machine. The manifests parse, every image they name
 * exists at the size the platform expects, and the host, the page and the server agree on the
 * page's origin and on the messages between host and page.
 */
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {EXIT_MESSAGE, HOST_FACTS_GLOBAL, MEMORY_WARNING_MESSAGE} from '../../src/host.ts';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.resolve(app, '../..');
const packaging = path.join(app, 'packaging');
const read = (file: string) => readFileSync(file, 'utf8');

/** A PNG's width and height, from its header. */
function pngSize(file: string): [number, number] {
  const bytes = readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', `${file} is a PNG`);
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

type Element = {name: string; attributes: Record<string, string>; children: Element[]};

/** Parses well-formed XML into elements (no entities beyond the five, no DTD), or throws why not. */
function parseXml(source: string): Element {
  const text = source.replace(/^\uFEFF/, '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/g;
  const root: Element = {name: '#document', attributes: {}, children: []};
  const open: Element[] = [root];
  let at = 0;
  for (let match = tag.exec(text); match; match = tag.exec(text)) {
    if (text.slice(at, match.index).includes('<')) throw new Error(`malformed markup before offset ${match.index}`);
    at = match.index + match[0].length;
    const [, closing, name, rest, selfClosing] = match;
    if (closing) {
      const top = open.pop();
      if (!top || top.name !== name || selfClosing || rest!.trim()) throw new Error(`</${name}> closes <${top?.name}>`);
      continue;
    }
    const attributes: Record<string, string> = {};
    for (const attribute of rest!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (attribute[1]! in attributes) throw new Error(`<${name}> repeats ${attribute[1]}`);
      attributes[attribute[1]!] = attribute[2] ?? attribute[3]!;
    }
    const element: Element = {name: name!, attributes, children: []};
    open.at(-1)!.children.push(element);
    if (!selfClosing) open.push(element);
  }
  if (text.slice(at).includes('<')) throw new Error('malformed markup at the end');
  if (open.length !== 1) throw new Error(`<${open.at(-1)!.name}> is never closed`);
  if (root.children.length !== 1) throw new Error('a document has one root element');
  return root.children[0]!;
}

const all = (element: Element, name: string): Element[] =>
  [...(element.name === name ? [element] : []), ...element.children.flatMap(child => all(child, name))];

test('the XML checker refuses what is not well formed', () => {
  assert.throws(() => parseXml('<a><b></a></b>'), /closes/);
  assert.throws(() => parseXml('<a>'), /never closed/);
  assert.throws(() => parseXml('<a/><b/>'), /one root/);
  assert.throws(() => parseXml('<a x="1" x="2"/>'), /repeats/);
  assert.throws(() => parseXml('<a><</a>'), /malformed/);
  assert.equal(parseXml('<?xml version="1.0"?><!-- note --><a x="1"><b/></a>').children[0]!.name, 'b');
});

test('the web app manifest names the app and icons that exist at their stated sizes', () => {
  const manifest = JSON.parse(read(path.join(packaging, 'web/manifest.webmanifest')));
  assert.equal(manifest.name, 'Portico');
  assert.equal(manifest.display, 'fullscreen');
  assert.equal(manifest.start_url, 'index.html', 'relative, so it works wherever the folder is served');
  assert.ok(manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    const [width, height] = icon.sizes.split('x').map(Number);
    assert.deepEqual(pngSize(path.join(packaging, 'web', icon.src)), [width, height], icon.src);
  }
});

test('the package manifest is well formed, asks for the network it needs, and its images exist at 200% scale', () => {
  const manifest = parseXml(read(path.join(packaging, 'uwp/Package.appxmanifest')));
  assert.equal(manifest.name, 'Package');
  assert.deepEqual(all(manifest, 'TargetDeviceFamily').map(family => family.attributes.Name), ['Windows.Universal']);
  assert.deepEqual(all(manifest, 'Capability').map(capability => capability.attributes.Name).sort(), ['internetClient', 'privateNetworkClientServer']);
  const [application] = all(manifest, 'Application');
  assert.equal(application!.attributes.EntryPoint, 'PorticoXbox.App');
  const visual = all(manifest, 'uap:VisualElements')[0]!.attributes;
  const tile = all(manifest, 'uap:DefaultTile')[0]!.attributes;
  const splash = all(manifest, 'uap:SplashScreen')[0]!.attributes;
  const logo = all(manifest, 'Logo')[0];
  assert.ok(logo);
  // The console runs apps at 200% scale: each image is supplied at twice its nominal size.
  const expected: [string, number, number][] = [
    [visual.Square150x150Logo!, 300, 300], [visual.Square44x44Logo!, 88, 88], [tile.Wide310x150Logo!, 620, 300],
    [splash.Image!, 1240, 600], ['Assets\\StoreLogo.png', 100, 100],
  ];
  for (const [image, width, height] of expected) {
    const file = path.join(packaging, 'uwp', image.replace(/\\/g, '/').replace(/\.png$/, '.scale-200.png'));
    assert.ok(existsSync(file), `${image} has a 200% image`);
    assert.deepEqual(pngSize(file), [width, height], image);
  }
});

test('the host\'s pages are well formed and name the classes the manifest starts', () => {
  const appPage = parseXml(read(path.join(packaging, 'uwp/App.xaml')));
  const mainPage = parseXml(read(path.join(packaging, 'uwp/MainPage.xaml')));
  assert.equal(appPage.attributes['x:Class'], 'PorticoXbox.App');
  assert.equal(mainPage.attributes['x:Class'], 'PorticoXbox.MainPage');
  assert.equal(all(mainPage, 'controls:WebView2').length, 1);
  assert.match(read(path.join(packaging, 'uwp/App.xaml.cs')), /namespace PorticoXbox\b/);
});

test('the host, the page and the server agree on the page\'s origin and on their messages', () => {
  const host = read(path.join(packaging, 'uwp/MainPage.xaml.cs'));
  const origin = /const string Origin = "([^"]+)"/.exec(host)?.[1];
  assert.equal(origin, 'http://xbox.portico.localhost');
  const cors = read(path.join(repo, 'server/internal/api/cors.go'));
  assert.equal(/const xboxAppOrigin = "([^"]+)"/.exec(cors)?.[1], origin, 'the server allows exactly the origin the host serves');
  assert.ok(host.includes(`window.${HOST_FACTS_GLOBAL} =`), 'the host sets the facts where the page reads them');
  assert.ok(host.includes(`== "${EXIT_MESSAGE}"`), 'the host closes on the page\'s exit request');
  assert.ok(host.includes(`\\"type\\":\\"${MEMORY_WARNING_MESSAGE}\\"`), 'the host warns with the page\'s message');
});

/** The host's code with comments, strings and characters blanked, for counting its brackets. */
function codeOnly(source: string): string {
  return source.replace(/\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, match => ' '.repeat(match.length));
}

test('the host\'s code keeps its safeguards (it cannot be built here, so they are checked as text)', () => {
  for (const name of ['App.xaml.cs', 'MainPage.xaml.cs']) {
    const code = codeOnly(read(path.join(packaging, 'uwp', name)));
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']] as const) {
      assert.equal(code.split(open).length, code.split(close).length, `${name}: every ${open} is closed`);
    }
  }
  const host = read(path.join(packaging, 'uwp/MainPage.xaml.cs'));
  assert.match(host, /uri == Origin \|\| uri\.StartsWith\(Origin \+ "\/", StringComparison\.Ordinal\)/, 'the bare origin is the app\'s page too');
  assert.match(host, /value == 14 \|\| value == 15/, 'both network permissions are matched by value (LocalNetwork 14, LoopbackNetwork 15)');
  assert.match(host, /name == "LocalNetwork" \|\| name == "LoopbackNetwork"/, 'and by name');
  assert.match(host, /if \(IsOwnPage\(args\.Uri\) && IsNetworkAccess\(args\.PermissionKind\)\)/, 'granted to the app\'s own page only');
  assert.match(host, /core\.NavigationStarting \+= [^\n]*IsOwnPage/, 'the page never navigates away');
  assert.match(host, /core\.FrameNavigationStarting \+= [^\n]*IsOwnPage/, 'nor does a frame inside it');
  assert.doesNotMatch(codeOnly(host), /GetNamedString/, 'no JSON read that throws on a value of the wrong type');
  const serve = /private async void ServePackagedFile[\s\S]*?\n {8}\}\n/.exec(host)?.[0] ?? '';
  assert.match(serve, /catch \(Exception error\)/, 'no exception leaves the async void file handler');
  assert.match(serve, /finally\s*\{\s*deferral\.Complete\(\);/, 'and the request is always answered');
  assert.equal((codeOnly(host).match(/async void/g) ?? []).length, 1, 'the file handler is the only async void method');
});
