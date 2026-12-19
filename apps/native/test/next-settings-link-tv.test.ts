import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// N2-6 / BUG-072: Settings › This device › Link a TV opens the code entry ("Enter the code shown on your TV"),
// and Back from it pops cleanly back to This device rather than jumping into Switch server.
test('Link a TV opens the TV code entry and pops back to its caller on Back', () => {
  const ports = readFileSync(new URL('../src-next/screens/settings-live/settings-ports.ts', import.meta.url), 'utf8');
  assert.match(ports, /linkTV: \(\) => open\(\{kind: 'servers', initialPanel: 'consent-kind'\}\)/);
  const routes = readFileSync(new URL('../src-next/pages/shared/accounts/useServersRoute.ts', import.meta.url), 'utf8');
  assert.match(routes, /const leaveOnClose = initialPanel !== 'servers';/, 'Back from a directly opened Link a TV route leaves back to its caller');
});
