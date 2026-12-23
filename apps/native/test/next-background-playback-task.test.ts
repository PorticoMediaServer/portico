import test from 'node:test';
import assert from 'node:assert/strict';
import {screenModule} from './helpers/screen-harness.mjs';

/** What the app's entry registers on one platform. */
async function registered(os: string) {
  const components: string[] = [], tasks = new Map<string, () => (data: unknown) => Promise<void>>();
  await screenModule(new URL('../index.js', import.meta.url), {
    react: {default: {}}, 'react-native': {Platform: {OS: os}, AppRegistry: {registerComponent: (name: string) => {components.push(name);},
      registerHeadlessTask: (name: string, task: () => (data: unknown) => Promise<void>) => {tasks.set(name, task);}}},
    './App': {default: () => null}, './app.json': {name: 'Portico'}, './src-next/platform/device-kind': {}, './src-next/platform/legacy-events': {},
    './src-next/platform/random-id': {}, './src-next/platform/error-capture': {}, '@bacons/text-decoder/install': {}, 'react-native-url-polyfill/auto': {},
  });
  return {components, tasks};
}

test('Android registers the task that keeps timers running in the background, and it never ends by itself', async () => {
  const {components, tasks} = await registered('android');
  assert.deepEqual(components, ['Portico']);
  assert.deepEqual([...tasks.keys()], ['PorticoBackgroundPlayback']);
  const running = tasks.get('PorticoBackgroundPlayback')!()({});
  assert.equal(await Promise.race([running.then(() => 'ended'), new Promise(resolve => {setTimeout(() => resolve('running'), 20);})]), 'running');
});

test('Apple registers no background task', async () => {
  const {components, tasks} = await registered('ios');
  assert.deepEqual(components, ['Portico']);
  assert.equal(tasks.size, 0);
});
