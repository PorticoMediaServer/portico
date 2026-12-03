import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {NATIVE_OFFLINE_ANNOTATION_AUTHORING} from '../src-next/screens/read/annotation-authoring.ts';

test('Android WebView CSP allows blob: stylesheets matching iOS', () => {
  const android = readFileSync(new URL('../Native/PorticoReaderAndroidAssets.java', import.meta.url), 'utf8');
  const ios = readFileSync(new URL('../Native/PorticoReaderAssetOrigin.m', import.meta.url), 'utf8');
  assert.match(android, /style-src 'self' 'unsafe-inline' blob:;/);
  assert.match(ios, /style-src 'self' 'unsafe-inline' blob:;/);
});

test('Native WebView entry HTML and guest view prevent startup white flash', () => {
  const html = readFileSync(new URL('../../../web/reader-native/index.html', import.meta.url), 'utf8');
  assert.match(html, /background:#0c151d/);
  const guestView = readFileSync(new URL('../src-next/kit/reading/ReadingGuestView.tsx', import.meta.url), 'utf8');
  assert.match(guestView, /readingThemeBackground/);
  assert.match(guestView, /backgroundColor: 'transparent'/);
  assert.match(guestView, /containerStyle=\{\{flex: 1, backgroundColor: surfaceColor\}\}/);
});

test('Native offline annotation authoring gate is enabled', () => {
  assert.equal(NATIVE_OFFLINE_ANNOTATION_AUTHORING, true);
});
