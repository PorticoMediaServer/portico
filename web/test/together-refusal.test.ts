import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '@i18n';
import {componentModule} from './helpers/component-harness.mjs';
import {all, createRenderer, textOf, tick, tree} from './helpers/interaction-harness.mjs';

test('a refused code is said in the sheet it was typed in, and a fresh sheet starts clean', async t => {
  const h = createRenderer(); t.after(() => h.dispose());
  const screen = await componentModule(new URL('../src/screens/together/Together.tsx', import.meta.url), {
    react: h.react, '@i18n': {defaultI18n}, '../../platform/playback/subject': {itemSubject: () => undefined},
    '../../kit/artwork': {Artwork: 'Artwork', ProfileFace: 'ProfileFace'}, '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/controls': {Button: 'Button', Segmented: 'Segmented', TextField: 'TextField'},
    '../../kit/frames': {SectionCard: 'SectionCard', SettingsPageFrame: ({children}: {children: unknown}) => children, StateRow: 'StateRow'},
    '../../kit/shell/SettingsSurfaces': {SettingsRow: 'SettingsRow'}, '../../kit/overlays/shared': {usePhone: () => true},
    '../../kit/overlays': {Banner: 'Banner', Dialog: 'Dialog', Menu: 'Menu'},
    '../watch/model': await import('../src/screens/watch/model.ts'), './together-model': await import('../src/screens/together/together-model.ts'),
    './together.module.css': {default: new Proxy({}, {get: (_, key) => String(key)})},
  });
  let room: object = {phase: 'idle', busy: false, group: null, directory: []};
  const binding = {isCurrent: () => true, subscribe: () => () => {}, getSnapshot: () => ({room, items: new Map()}),
    runtime: {subscribe: () => () => {}, getSnapshot: () => ({fence: null}), groupPlaybackMatches: () => false, open() {}},
    service: {refreshDirectory: async () => {}, serverNow: () => 0, join: async () => {room = {...room, error: 'That code does not work.'}; return false;}, create: async () => false},
    artwork: {foreground: () => undefined}, environment: defaultI18n, t: defaultI18n.t, number: String, profileName: 'Me', openSettings() {}, reportError(error: unknown) {throw error;}};
  const render = () => tree(h.render(() => screen.TogetherScreen({binding})));
  const joining = defaultI18n.t('web.together.joinWithCode');
  const code = () => all(render(), 'TextField').find((field: {props: {label: string}}) => field.props.label === defaultI18n.t('web.together.hostCode'));
  render(); all(render(), 'Button').find((node: unknown) => textOf(node) === joining).props.onClick();
  assert.equal(code().props.error, undefined);
  all(render(), 'form')[0].props.onSubmit({preventDefault() {}}); await tick();
  assert.equal(code().props.error, 'That code does not work.');
  assert.equal(all(render(), 'Banner').length, 0, 'not on the page the sheet covers');
  all(render(), 'Button').find((node: unknown) => textOf(node) === joining).props.onClick();
  assert.equal(code().props.error, undefined);
});
