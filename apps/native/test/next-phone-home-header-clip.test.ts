import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Walk, 1 Nov + UX-27: once Home scrolls, Android's BlurView behind the phone header must be
// clipped to its own band so it never dims the screen; unscrolled over hero artwork, overflow
// stays visible so BarScrim can taper gracefully 32px below the bar.
test('the phone Home header clips its blurred backdrop when scrolled and lets the unscrolled scrim extend below the bar', async () => {
  const source = await readFile(new URL('../src-next/shell/PhoneHomeHeader.tsx', import.meta.url), 'utf8');
  const container = source.match(/return <View pointerEvents="box-none" style=\{\{.*?zIndex/)?.[0] ?? '';
  assert.match(container, /height: geometry\.height/);
  assert.match(container, /overflow: scrolled \? 'hidden' : 'visible'/);
  assert.match(source, /!scrolled && <BarScrim extendBottom=\{32\}\/>/, 'unscrolled header extends its top scrim below the bar');
  assert.match(source, /scrolled && <BarSurface\/>/, 'the shared bar surface (its blur) sits inside the scrolled clipped header');
});
