import test from 'node:test';
import assert from 'node:assert/strict';
import {screenModule} from './helpers/screen-harness.mjs';
import {formatOfflineTimestamp} from '../src-next/pages/shared/downloads/useRememberedDownloads';

test('formatOfflineTimestamp renders MM:SS under an hour and H:MM:SS for an hour or more', () => {
  assert.equal(formatOfflineTimestamp(0), '0:00');
  assert.equal(formatOfflineTimestamp(65), '1:05');
  assert.equal(formatOfflineTimestamp(1423), '23:43');
  assert.equal(formatOfflineTimestamp(5400), '1:30:00');
  assert.equal(formatOfflineTimestamp(-10), '0:00');
});

test('captureRememberedDownloadsViewer enforces remembered || profilePinRequired === false', async () => {
  const session = {
    accessToken: 'tok',
    refreshToken: 'ref',
    expiresAt: Date.now() + 60_000,
    sessionFamilyId: 'fam_1',
    viewer: {authority: 'local', serverId: 'srv_1', accountId: 'acc_1', profileId: 'prf_1', role: 'member'},
  };
  const connection = {logicalOrigin: 'http://srv.local', session};
  const savedViewer = {serverUrl: 'http://srv.local', session};
  let selectedEntry: Record<string, unknown> = {connection, profilePinRequired: true};

  const {captureRememberedDownloadsViewer} = await screenModule(
    new URL('../src-next/shell/remembered-downloads-viewer.ts', import.meta.url),
    {
      react: {default: {}},
      '../../../../packages/client-core/src/viewer-selection': {selectedViewerRecord: () => savedViewer},
      '../../../../packages/client-core/src/remember-marker': {
        rememberedFor: (marker: unknown, held: {familyId: string; profileId: string}) =>
          !!marker && (marker as {familyId: string; profileId: string}).familyId === held.familyId
            && (marker as {familyId: string; profileId: string}).profileId === held.profileId,
      },
      '../platform/app-session-storage': {
        nativeAppSessions: {selected: async () => selectedEntry},
        subscribeNativeAppSessions: () => () => {},
      },
      '../platform/accounts': {nativeAccounts: {onFence: () => () => {}}},
      './bootstrap-services': {nativeShellDirectViewer: () => {}},
    },
  );

  const installation = {
    current: () => true,
    prepare: async () => ({saved: {recovered: false, viewer: savedViewer}, connection}),
  };

  // PIN-locked non-remembered profile MUST NOT be admitted offline.
  selectedEntry = {connection, profilePinRequired: true};
  assert.equal(
    await captureRememberedDownloadsViewer(installation, {signal: new AbortController().signal, isCurrent: () => true}),
    undefined,
  );

  // Unknown PIN state without remember marker MUST also stay locked.
  selectedEntry = {connection};
  assert.equal(
    await captureRememberedDownloadsViewer(installation, {signal: new AbortController().signal, isCurrent: () => true}),
    undefined,
  );

  // Explicitly PIN-free profile IS admitted offline.
  selectedEntry = {connection, profilePinRequired: false};
  const pinFree = await captureRememberedDownloadsViewer(installation, {signal: new AbortController().signal, isCurrent: () => true});
  assert.ok(pinFree);
  assert.equal(pinFree.owner.profileId, 'prf_1');
  pinFree.dispose();

  // Valid remember marker for the exact family+profile IS admitted offline even with a PIN.
  selectedEntry = {connection, profilePinRequired: true, remembered: {familyId: 'fam_1', profileId: 'prf_1'}};
  const remembered = await captureRememberedDownloadsViewer(installation, {signal: new AbortController().signal, isCurrent: () => true});
  assert.ok(remembered);
  remembered.dispose();
});
