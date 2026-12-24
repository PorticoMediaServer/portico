import assert from 'node:assert/strict';
import test from 'node:test';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer, tree, textOf} from './helpers/interaction-harness.mjs';

// During a move to Portico Accounts the server's sign-in says so once, then under its own heading
// offers the old sign-in with the server's own remaining days, and the migration code. A fresh Portico server shows neither.
async function render(props) {
  const h = createRenderer();
  const label = (key, values) => values ? `${key}:${JSON.stringify(values)}` : key;
  const mod = await componentModule(new URL('../src/kit/accounts/ServerSignIn.tsx', import.meta.url), {
    react: h.react, '@i18n': {defaultI18n: {t: label, locale: 'en-US'}},
    '../controls/Button': {Button: 'Button'}, '../controls/Fields': {TextField: 'TextField'},
    './AuthStage': {AuthActions: 'AuthActions', AuthError: 'AuthError', AuthLinks: 'AuthLinks', AuthPasswordField: 'AuthPasswordField', AuthStage: 'AuthStage'},
    '../Icon': {Icon: 'Icon'}, './sign-in-retry': {signInRetryClock: () => '', signInRetrySeconds: () => 0}, './accounts.module.css': {default: {}},
  });
  const nodes = tree(h.render(() => mod.PorticoServerSignIn({serverName: 'Contabo', onContinue() {}, onRecovery() {}, onOldPassword() {}, onMoveCode() {}, ...props})));
  h.dispose();
  return {nodes, text: textOf(nodes[0])};
}
const count = (text, part) => text.split(part).length - 1;

test('a moving server says so once above the button, then groups the ways to bring an old sign-in above the account recovery', async () => {
  const {nodes, text} = await render({moving: true, moveDays: 3});
  assert.equal(count(text, 'accounts.signIn.handoffMoving:{"server":"Contabo"}'), 1, 'one lead, not repeated under the button');
  assert.doesNotMatch(text, /accounts\.move\.toPortico|accounts\.signIn\.porticoNotice/);
  const order = ['accounts.signIn.handoffMoving', 'accounts.signIn.handoff\n', 'accounts.move.signedInBefore', 'accounts.move.oldPasswordAction:{"days":3}', 'accounts.move.haveCode', 'accounts.signIn.cannotUsePortico'];
  const lines = nodes.map(node => [node.props?.children].flat()).filter(children => children.length > 0 && children.every(child => typeof child === 'string')).map(children => children.join('') + '\n').join('');
  assert.deepEqual(order.map(part => lines.indexOf(part)).filter((at, index, all) => at < 0 || index > 0 && at <= all[index - 1]), [], lines);
  const group = nodes.find(node => node.type === 'section'), grouped = textOf(group);
  assert.match(grouped, /signedInBefore/); assert.match(grouped, /oldPasswordAction/); assert.match(grouped, /haveCode/);
  assert.doesNotMatch(grouped, /cannotUsePortico/, 'the recovery is not one of the migration choices');
  assert.equal(group.props['aria-labelledby'], nodes.find(node => node.type === 'h2').props.id);
});

test('a server that gives no end to the old password offers only the code, never a made-up number of days', async () => {
  const {text} = await render({moving: true});
  assert.doesNotMatch(text, /oldPasswordAction/); assert.match(text, /accounts\.move\.haveCode/);
});

test('a fresh or fully reconnected Portico server shows neither', async () => {
  const {text} = await render({});
  assert.doesNotMatch(text, /accounts\.move\.|handoffMoving/);
});
