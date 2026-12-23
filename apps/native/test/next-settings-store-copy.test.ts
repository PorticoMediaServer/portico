import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {porticoPublicLinks} from '../../../packages/client-core/src/public-links';
import {defaultI18n, enUS} from '../../../packages/i18n/src';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const t = defaultI18n.t;
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

test('About opens the Terms and the Privacy Policy on a phone or tablet, and says so when nothing can open them', async () => {
  const opened: string[] = [], reported: unknown[] = []; let refuse = false, isTV = false;
  const {AboutLegalRows} = await screenModule(new URL('../src-next/pages/shared/settings/AboutLegalRows.tsx', import.meta.url), {
    react: hooks().react, 'react-native': {Linking: {openURL: async (url: string) => {if (refuse) throw new Error('no_browser'); opened.push(url);}}},
    '../../../../../../packages/client-core/src/public-links': {porticoPublicLinks}, '../../../../../../packages/client-core/src/sign-in': {parseServerSignIn: () => ({})},
    '../../../kit/shell': {SettingsRow: 'Row'}, '../../../kit/theme': {useTheme: () => ({isTV})}, '../../../screens/settings-live/device-client-report': {sendNativeDeviceReport() {}},
  });
  const rows = () => nodes(AboutLegalRows({t, lifetime: {assert() {}, current: () => true}, runtime: {reportError: (error: unknown) => reported.push(error)}} as any)).filter(node => node.type === 'Row').map(node => node.props);
  assert.deepEqual(rows().map(row => [row.label, row.navigates]), [[t('auth.terms'), true], [t('auth.privacyPolicy'), true]]);
  for (const row of rows()) row.onPress();
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(opened, [porticoPublicLinks.terms, porticoPublicLinks.privacy]);
  refuse = true; rows()[0].onPress(); await new Promise(resolve => setImmediate(resolve)); assert.equal(reported.length, 1);
  isTV = true; assert.deepEqual(rows(), [], 'a TV has no browser; the note above gives the addresses');
});

test('the Quality panel never says it is converting to the original', () => {
  for (const id of ['next.kit.quality.original', 'player.opt.automatic'] as const) {
    assert.doesNotMatch(t('player.quality.converting', {quality: t(id)}), /Converting to/);
  }
  assert.equal(t('player.quality.converting', {quality: '1080p'}), 'Converting to 1080p');
});

test('licences name the media libraries the apps ship: Media3 and FFmpeg, not a player they no longer contain', () => {
  const words = Object.entries(enUS).filter(([id]) => id.startsWith('licenses.')).map(([, value]) => String(value));
  assert.deepEqual(words.filter(value => /\bmpv\b/i.test(value)), []);
  assert.match(t('licenses.section.android'), /Media3/); assert.match(t('licenses.section.engine'), /FFmpeg/);
});

test('a TV never offers to link a TV: no Settings action, no chooser link, no code entry', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(read('../src-next/screens/settings-live/settings-ports.ts'), /Platform\.isTV \? \{\} : \{linkTV:/);
  assert.doesNotMatch(read('../src-next/pages/tv/accounts/ServerChooserPage.tsx'), /link-tv|linkTV/);
});
