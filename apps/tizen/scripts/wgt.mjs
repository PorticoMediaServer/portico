// A Tizen web app package (`.wgt`): a ZIP archive whose root holds the W3C widget configuration
// (`config.xml`), the icon and the app's files. Samsung's tools sign a package by adding
// `author-signature.xml` and `signature1.xml`; everything else about it is checked here, without
// Samsung's tools, so a broken package is found when it is built rather than on a television.
//
// The archive is written deterministically (sorted entries, a fixed timestamp), so the same build
// always gives the same bytes.
import zlib from 'node:zlib';

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const UTF8_NAMES = 0x0800;
/** 1980-01-01 00:00, the earliest time a ZIP entry can carry. */
const DOS_DATE = (1 << 5) | 1, DOS_TIME = 0;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as ZIP uses it (Node's own when it has one). */
export function crc32(bytes) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes) >>> 0;
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Why `name` cannot be a path inside a package, or undefined when it can. */
export function entryNameProblem(name) {
  if (typeof name !== 'string' || !name) return 'an empty name';
  if (name.includes('\\')) return `${name}: a backslash in a path`;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return `${name}: an absolute path`;
  if (name.split('/').some(part => part === '..' || part === '.' || part === '')) return `${name}: an unsafe path`;
  return undefined;
}

/**
 * A ZIP archive of `entries` (`{name, data}`), sorted by name with `config.xml` first. Each file is
 * deflated unless that would not make it smaller (pictures are already compressed).
 */
export function writeZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name === 'config.xml' ? -1 : b.name === 'config.xml' ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set();
  const locals = [], centrals = [];
  let offset = 0;
  for (const {name, data} of sorted) {
    const problem = entryNameProblem(name);
    if (problem) throw new Error(`Cannot package ${problem}.`);
    if (seen.has(name)) throw new Error(`Cannot package ${name} twice.`);
    seen.add(name);
    const bytes = Buffer.from(data);
    const deflated = zlib.deflateRawSync(bytes, {level: 9});
    const method = deflated.length < bytes.length ? 8 : 0;
    const stored = method === 8 ? deflated : bytes;
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(bytes);
    if (offset > 0xffffffff || stored.length > 0xffffffff) throw new Error('The package is too large for a ZIP archive without ZIP64.');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made on Unix, so the file modes below are read
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_NAMES, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, stored);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + stored.length;
  }
  if (sorted.length > 0xffff) throw new Error('Too many files for a ZIP archive without ZIP64.');
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** The files in a ZIP archive (`{name, data}`), each checked against its recorded CRC. Throws when the archive is damaged. */
export function readZip(archive) {
  const buffer = Buffer.from(archive);
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at--) {
    if (buffer.readUInt32LE(at) === END) { end = at; break; }
  }
  if (end < 0) throw new Error('Not a ZIP archive: no end of central directory.');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL) throw new Error('The central directory is damaged.');
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28), extraLength = buffer.readUInt16LE(at + 30), commentLength = buffer.readUInt16LE(at + 32);
    const offset = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL) throw new Error(`${name}: its local header is damaged.`);
    const start = offset + 30 + buffer.readUInt16LE(offset + 26) + buffer.readUInt16LE(offset + 28);
    const stored = buffer.subarray(start, start + size);
    if (stored.length !== size) throw new Error(`${name}: the archive is cut short.`);
    if (name.endsWith('/')) { entries.push({name, data: Buffer.alloc(0), directory: true}); continue; }
    let data;
    if (method === 0) data = Buffer.from(stored);
    else if (method === 8) data = zlib.inflateRawSync(stored);
    else throw new Error(`${name}: compression method ${method} is not one a television reads.`);
    if (crc32(data) !== crc) throw new Error(`${name}: its contents do not match their checksum.`);
    entries.push({name, data, directory: false});
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// config.xml

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

function decode(text, fail) {
  return text.replace(/&([^;]*);/g, (_match, entity) => {
    if (ENTITIES[entity] !== undefined) return ENTITIES[entity];
    const code = /^#x([0-9a-f]+)$/i.exec(entity) ? parseInt(entity.slice(2), 16) : /^#(\d+)$/.exec(entity) ? Number(entity.slice(1)) : NaN;
    if (!Number.isFinite(code) || code > 0x10ffff) fail(`an unknown entity &${entity};`);
    return String.fromCodePoint(code);
  });
}

/**
 * A strict, small XML reader for configuration files: elements, attributes, text, comments and
 * the declaration. It refuses anything that is not well formed (unbalanced or crossed tags,
 * unquoted or repeated attributes, a stray `<` or `&`, text outside the root, a DTD), which is what
 * a Tizen installer refuses too. Answers the root element: `{name, attributes, children, text}`.
 */
export function parseXml(source) {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  let i = 0;
  const fail = what => { throw new Error(`Malformed XML: ${what} at offset ${i}.`); };
  const NAME = /[A-Za-z_][\w.:-]*/y;
  const name = () => {
    NAME.lastIndex = i;
    const match = NAME.exec(text);
    if (!match) fail('a missing name');
    i = NAME.lastIndex;
    return match[0];
  };
  const spaces = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const misc = () => {
    for (;;) {
      spaces();
      if (text.startsWith('<?', i)) { const close = text.indexOf('?>', i); if (close < 0) fail('an unclosed declaration'); i = close + 2; }
      else if (text.startsWith('<!--', i)) { const close = text.indexOf('-->', i + 4); if (close < 0) fail('an unclosed comment'); i = close + 3; }
      else if (text.startsWith('<!', i)) fail('a document type declaration');
      else return;
    }
  };
  const characters = raw => {
    if (raw.includes('<')) fail('a stray <');
    if (/&(?![^;\s&<]*;)/.test(raw)) fail('a stray &');
    return decode(raw, fail);
  };

  misc();
  if (text[i] !== '<') fail('no root element');
  const stack = [];
  let root;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) { const close = text.indexOf('-->', i + 4); if (close < 0) fail('an unclosed comment'); i = close + 3; continue; }
    if (text.startsWith('<![CDATA[', i)) {
      const close = text.indexOf(']]>', i);
      if (close < 0 || !stack.length) fail('a misplaced CDATA section');
      stack[stack.length - 1].text += text.slice(i + 9, close);
      i = close + 3;
      continue;
    }
    if (text.startsWith('</', i)) {
      i += 2;
      const closing = name();
      spaces();
      if (text[i] !== '>') fail('an unterminated closing tag');
      i++;
      const open = stack.pop();
      if (!open || open.name !== closing) fail(`</${closing}> closes ${open ? `<${open.name}>` : 'nothing'}`);
      if (!stack.length) { root = open; break; }
      continue;
    }
    if (text[i] === '<') {
      i++;
      const element = {name: name(), attributes: {}, children: [], text: ''};
      for (;;) {
        const before = i;
        spaces();
        if (text.startsWith('/>', i) || text[i] === '>') break;
        if (i === before) fail('attributes run together');
        const attribute = name();
        spaces();
        if (text[i] !== '=') fail(`attribute ${attribute} has no value`);
        i++;
        spaces();
        const quote = text[i];
        if (quote !== '"' && quote !== "'") fail(`attribute ${attribute} is not quoted`);
        const close = text.indexOf(quote, i + 1);
        if (close < 0) fail(`attribute ${attribute} is not closed`);
        if (Object.prototype.hasOwnProperty.call(element.attributes, attribute)) fail(`attribute ${attribute} is repeated`);
        element.attributes[attribute] = characters(text.slice(i + 1, close));
        i = close + 1;
      }
      if (stack.length) stack[stack.length - 1].children.push(element);
      if (text.startsWith('/>', i)) {
        i += 2;
        if (!stack.length) { root = element; break; }
      } else {
        i++;
        stack.push(element);
      }
      continue;
    }
    const next = text.indexOf('<', i);
    const raw = text.slice(i, next < 0 ? text.length : next);
    if (!stack.length) fail('text outside the root element');
    stack[stack.length - 1].text += characters(raw);
    i = next < 0 ? text.length : next;
  }
  if (!root || stack.length) fail('an unclosed element');
  misc();
  if (i < text.length) fail('content after the root element');
  return root;
}

// ---------------------------------------------------------------------------------------------
// What a Portico Tizen package must be

const WIDGETS_NS = 'http://www.w3.org/ns/widgets';
const TIZEN_NS = 'http://tizen.org/ns/widgets';
export const REQUIRED_PRIVILEGES = Object.freeze([
  'http://tizen.org/privilege/internet',
  'http://tizen.org/privilege/tv.inputdevice',
  'http://developer.samsung.com/privilege/productinfo',
]);
export const PRELAUNCH_KEY = 'http://samsung.com/tv/metadata/prelaunch.support';
/** The script that gives a page Samsung's product API (`webapis`); `$WEBAPIS` is resolved by the set. */
export const WEBAPIS_SCRIPT = '$WEBAPIS/webapis/webapis.js';
const SIGNATURES = ['author-signature.xml', 'signature1.xml'];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const children = (element, local) => element.children.filter(child => child.name === local);

/**
 * What is wrong with a Tizen widget configuration for Portico (an empty list when nothing is).
 * `files` is the package's file names and their bytes (a Map), when the configuration is checked
 * against a package; `version` the version the configuration must carry.
 */
export function configProblems(xml, {files, version} = {}) {
  let widget;
  try { widget = parseXml(xml); } catch (error) { return [error.message]; }
  const problems = [];
  const prefix = Object.entries(widget.attributes).find(([key, value]) => key.startsWith('xmlns:') && value === TIZEN_NS)?.[0].slice(6);
  const tizen = local => (prefix ? `${prefix}:${local}` : `\0${local}`);
  if (widget.name !== 'widget') problems.push(`the root element is <${widget.name}>, not <widget>`);
  if (widget.attributes.xmlns !== WIDGETS_NS) problems.push(`<widget> is not in the W3C widgets namespace (${WIDGETS_NS})`);
  if (!prefix) problems.push(`<widget> does not declare the Tizen namespace (${TIZEN_NS})`);
  if (!widget.attributes.id?.trim()) problems.push('<widget> has no id');
  const declared = widget.attributes.version ?? '';
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(declared);
  if (!parts || Number(parts[1]) > 255 || Number(parts[2]) > 255 || Number(parts[3]) > 65535) problems.push(`version ${JSON.stringify(declared)} is not a Tizen version (x.y.z, at most 255.255.65535)`);
  else if (version && declared !== version) problems.push(`version ${declared} is not the app's version ${version}`);

  const applications = children(widget, tizen('application'));
  if (applications.length !== 1) problems.push(`${applications.length} <tizen:application> elements, not one`);
  const application = applications[0]?.attributes ?? {};
  if (!/^[0-9A-Za-z]{10}$/.test(application.package ?? '')) problems.push(`package ${JSON.stringify(application.package ?? '')} is not ten letters and digits`);
  const appName = application.id?.startsWith(`${application.package}.`) ? application.id.slice(application.package.length + 1) : '';
  if (!/^[0-9A-Za-z]{1,52}$/.test(appName)) problems.push(`application id ${JSON.stringify(application.id ?? '')} is not "<package>.<name>"`);
  if (!/^\d+\.\d+(\.\d+)?$/.test(application.required_version ?? '')) problems.push('<tizen:application> has no required_version');

  const profiles = children(widget, tizen('profile')).map(profile => profile.attributes.name);
  if (!profiles.includes('tv-samsung')) problems.push('the profile is not tv-samsung');
  if (!children(widget, 'name').some(element => element.text.trim())) problems.push('<name> is missing or empty');

  const privileges = new Set(children(widget, tizen('privilege')).map(privilege => privilege.attributes.name));
  for (const privilege of REQUIRED_PRIVILEGES) if (!privileges.has(privilege)) problems.push(`privilege ${privilege} is missing`);
  if (!children(widget, 'access').some(access => access.attributes.origin === '*')) problems.push('<access origin="*"> is missing: the app could not reach a server');

  const metadata = children(widget, tizen('metadata')).find(element => element.attributes.key === PRELAUNCH_KEY);
  if (metadata?.attributes.value !== 'true') problems.push(`metadata ${PRELAUNCH_KEY} is not "true"`);
  const setting = children(widget, tizen('setting'))[0]?.attributes ?? {};
  if (setting['screen-orientation'] !== 'landscape') problems.push('screen-orientation is not landscape');
  if (setting['hwkey-event'] !== 'enable') problems.push('hwkey-event is not enable: the remote\'s keys would not reach the app');

  const content = children(widget, 'content')[0]?.attributes.src;
  if (!content) problems.push('<content src> is missing');
  else if (files && !files.has(content)) problems.push(`the start page ${content} is not in the package`);
  const icon = children(widget, 'icon')[0]?.attributes.src;
  if (!icon) problems.push('<icon src> is missing');
  else if (files && !files.has(icon)) problems.push(`the icon ${icon} is not in the package`);
  else if (files && !files.get(icon).subarray(0, 8).equals(PNG)) problems.push(`the icon ${icon} is not a PNG`);
  return problems;
}

/** The local files a page loads (`src` and `href`), without the set's own `$WEBAPIS` scripts. */
export function pageReferences(html) {
  const found = [];
  for (const match of html.matchAll(/\s(?:src|href)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    const value = (match[2] ?? match[3] ?? '').trim();
    if (!value || value.startsWith('$WEBAPIS/') || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(value)) continue;
    found.push(value.replace(/^\.\//, '').split(/[?#]/)[0]);
  }
  return found;
}

/** The page with Samsung's product API script loaded before the app's own scripts. */
export function withWebapis(html) {
  if (html.includes(WEBAPIS_SCRIPT)) return html;
  const tag = `<script src="${WEBAPIS_SCRIPT}"></script>`;
  const firstScript = html.search(/<script\b/i);
  const headEnd = html.search(/<\/head>/i);
  const at = firstScript >= 0 && (headEnd < 0 || firstScript < headEnd) ? firstScript : headEnd;
  if (at < 0) throw new Error('The page has no <head> to load the product API from.');
  return `${html.slice(0, at)}${tag}\n    ${html.slice(at)}`;
}

/**
 * What is wrong with a `.wgt` package (an empty list when nothing is), and what it holds. Signed
 * packages (Samsung's tools add the signature files) and unsigned ones are both accepted.
 */
/**
 * What only the debugging build carries (`debug/src/platform.ts`): the global that opens titles in
 * AVPlay directly. A release package must not have it; a debugging package must.
 */
export const DEBUG_HOOK = 'porticoPlayer';

/** Whether any script in the package carries the debugging hook. */
export function hasDebugHook(files) {
  for (const [name, data] of files) if (/\.m?js$/.test(name) && data.includes(DEBUG_HOOK)) return true;
  return false;
}

export function packageProblems(archive, {version, debug = false} = {}) {
  let entries;
  try { entries = readZip(archive); } catch (error) { return {problems: [error.message], files: new Map(), signed: false}; }
  const problems = [];
  const files = new Map();
  for (const entry of entries) {
    const problem = entryNameProblem(entry.name.replace(/\/$/, ''));
    if (problem) problems.push(problem);
    if (entry.directory) continue;
    if (files.has(entry.name)) problems.push(`${entry.name} is in the package twice`);
    files.set(entry.name, entry.data);
  }
  const config = files.get('config.xml');
  if (!config) problems.push('config.xml is not at the package root');
  else problems.push(...configProblems(config.toString('utf8'), {files, version}));
  const start = config ? (() => { try { return children(parseXml(config.toString('utf8')), 'content')[0]?.attributes.src; } catch { return undefined; } })() : undefined;
  const page = start ? files.get(start) : undefined;
  if (page) {
    const html = page.toString('utf8');
    if (!html.includes(WEBAPIS_SCRIPT)) problems.push(`${start} does not load ${WEBAPIS_SCRIPT}: webapis (AVPlay, product information) would be missing`);
    const base = start.includes('/') ? start.slice(0, start.lastIndexOf('/') + 1) : '';
    for (const reference of pageReferences(html)) {
      if (!files.has(base + reference)) problems.push(`${start} loads ${reference}, which is not in the package`);
    }
  }
  for (const name of files.keys()) if (name.endsWith('.map')) problems.push(`${name}: source maps stay out of the package`);
  const hooked = hasDebugHook(files);
  if (hooked && !debug) problems.push(`a script carries the debugging hook (${DEBUG_HOOK}): package a release build (npm run build), or a debugging package with --debug`);
  if (!hooked && debug) problems.push(`no script carries the debugging hook (${DEBUG_HOOK}): this is not a debugging build (npm run build:debug)`);
  const signatures = SIGNATURES.filter(name => files.has(name));
  if (signatures.length === 1) problems.push(`only ${signatures[0]} is present: a signed package has both signatures`);
  return {problems, files, signed: signatures.length === SIGNATURES.length};
}
