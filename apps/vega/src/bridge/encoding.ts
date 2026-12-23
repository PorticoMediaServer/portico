/** Byte and text encodings the Apple modules get from Foundation. */
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const codes = new Uint8Array(64);
const lookup = new Int16Array(128).fill(-1);
for (let i = 0; i < alphabet.length; i++) {
  const code = alphabet.charCodeAt(i);
  codes[i] = code;
  lookup[code] = i;
}
const BASE64_CHUNK_BYTES = 3072; // 4096 output chars per String.fromCharCode call

export function base64(bytes: Uint8Array): string {
  const length = bytes.length;
  if (length === 0) return '';
  const chunks: string[] = [];
  const buf = new Array<number>(Math.min(Math.ceil(length / 3) * 4, (BASE64_CHUNK_BYTES / 3) * 4));
  let offset = 0;
  while (offset < length) {
    const end = Math.min(length, offset + BASE64_CHUNK_BYTES);
    let out = 0;
    for (let i = offset; i < end; i += 3) {
      const a = bytes[i], b = i + 1 < length ? bytes[i + 1] : 0, c = i + 2 < length ? bytes[i + 2] : 0;
      buf[out++] = codes[a >> 2];
      buf[out++] = codes[((a & 3) << 4) | (b >> 4)];
      buf[out++] = i + 1 < length ? codes[((b & 15) << 2) | (c >> 6)] : 61;
      buf[out++] = i + 2 < length ? codes[c & 63] : 61;
    }
    if (out < buf.length) buf.length = out;
    chunks.push(String.fromCharCode.apply(null, buf));
    offset = end;
  }
  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

/** Strict standard base64 (padding optional); null for anything else. */
export function fromBase64(text: string): Uint8Array | null {
  const body = text.replace(/=+$/, '');
  const pad = text.length - body.length;
  if (body.length % 4 === 1 || (pad > 0 && (pad > 2 || text.length % 4 !== 0))) return null;
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let bits = 0, held = 0, at = 0;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    const value = code < 128 ? lookup[code] : -1;
    if (value < 0) return null;
    bits = (bits << 6) | value;
    held += 6;
    if (held >= 8) { held -= 8; out[at++] = (bits >> held) & 255; }
  }
  if (held > 0 && (bits & ((1 << held) - 1)) !== 0) return null;
  return out;
}

export function base64Url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * URL-safe base64 as the Apple network module reads it: unpadded or padded, at most `limit`
 * bytes, and exactly `count` bytes when one is given. Throws on anything else.
 */
export function fromBase64Url(text: unknown, count?: number, limit = 65536): Uint8Array {
  if (typeof text !== 'string' || text.length > Math.ceil((limit * 4) / 3) + 4 || /[+/]/.test(text)) throw new Error('Invalid encoded data.');
  const bytes = fromBase64(text.replace(/-/g, '+').replace(/_/g, '/'));
  if (!bytes || bytes.length > limit || (count !== undefined && bytes.length !== count)) throw new Error('Invalid encoded data.');
  return bytes;
}

let encoder: TextEncoder | undefined;
let decoder: TextDecoder | undefined;

export function utf8(text: string): Uint8Array {
  return (encoder ??= new TextEncoder()).encode(text);
}

/** Strict UTF-8; null when the bytes are not text. */
export function fromUtf8(bytes: Uint8Array): string | null {
  try { return (decoder ??= new TextDecoder('utf-8', {fatal: true})).decode(bytes); } catch { return null; }
}

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += (byte < 16 ? '0' : '') + byte.toString(16);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** Length-independent comparison for authentication tags. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Whether `text` takes more than `limit` bytes as UTF-8, without building the encoding. A UTF-16
 * code unit never takes more than three bytes, nor fewer than one, so the length alone settles
 * nearly every body; the characters are read only when it cannot. A lone surrogate counts as the
 * three bytes of its replacement.
 */
export function utf8Exceeds(text: string, limit: number): boolean {
  if (text.length * 3 <= limit) return false;
  if (text.length > limit) return true;
  let bytes = 0;
  for (let i = 0; i < text.length && bytes <= limit; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) < 0xe000) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes > limit;
}
