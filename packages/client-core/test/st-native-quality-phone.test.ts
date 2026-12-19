import test from 'node:test';
import assert from 'node:assert/strict';
import {settingsStructure, type SettingsPage, type SettingsRow} from '../src/presentation/settings-structure.ts';

// ST-6: the phone, where cellular playback and downloads happen, sets both of their saved qualities.
const keys = (platform: 'phone' | 'tv' | 'web', preferenceKeys?: ReadonlySet<string>) => {
  const page = settingsStructure({owner: false, platform, capabilities: preferenceKeys ? {preferenceKeys} : {}}).headings.flatMap(heading => heading.pages).find(candidate => candidate.id === 'quality') as SettingsPage;
  return page.sections.flatMap(section => section.rows).filter((row): row is Extract<SettingsRow, {kind: 'preference'}> => row.kind === 'preference');
};

test('phone Quality offers On mobile data and Download quality, each kept for this device only', () => {
  const rows = keys('phone', new Set(['quality.home', 'quality.remote', 'quality.mobile', 'downloads.quality']));
  const mobile = rows.find(value => value.key === 'quality.mobile');
  assert.ok(mobile, 'quality.mobile');
  assert.equal(mobile!.scope, 'device');
  assert.deepEqual((mobile!.control as {choices: unknown[]}).choices, (rows.find(value => value.key === 'quality.home')!.control as {choices: unknown[]}).choices, 'mobile uses the same ladder as home and away');
  const downloads = rows.find(value => value.key === 'downloads.quality');
  assert.ok(downloads, 'downloads.quality');
  assert.equal(downloads!.scope, 'device');
  assert.deepEqual(
    (downloads!.control as {choices: readonly {value: unknown}[]}).choices.map(choice => choice.value),
    ['ask', 'original', '2160p', '1080p-high', '1080p-low', '720p-high', '720p-low', '480p', '240p'],
    'downloads.quality matches the server downloadQualities() ladder without automatic',
  );
});

test('TV has neither: no cellular data and no downloads', () => {
  assert.equal(keys('tv').some(row => row.key === 'quality.mobile' || row.key === 'downloads.quality'), false);
});
