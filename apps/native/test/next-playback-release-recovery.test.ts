import test from 'node:test';
import assert from 'node:assert/strict';
import {NativePlaybackCoordinator} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';

const settle = async () => {for (let i = 0; i < 12; i++) await new Promise(done => setImmediate(done));};

test('one failed release does not refuse every later start', async () => {
  let snapshot: any = {intentId: 1, phase: 'ready', intent: 'playing', duration: 100, positionSeconds: 0, itemId: 'item-1',
    session: {id: 'one', generation: 1, mode: 'direct', streamUrl: '/v1/media/one/film.mkv'}};
  let changed = () => {}, leases = 0, releases = 0;
  const failures: unknown[] = [], commands: any[] = [];
  const service: any = {getSnapshot: () => snapshot, subscribe: (listener: () => void) => {changed = listener; return () => {};}, engineLost() {}, fail: (...args: unknown[]) => {failures.push(args);}};
  const transport: any = {acquire: async () => ({lease: `lease-${++leases}`, instanceId: `instance-${leases}`}), command: async (command: unknown) => {commands.push(command); return true;},
    release: async () => {if (++releases === 1) throw new Error('release_failed'); return true;}, subscribe: () => () => {}};
  const coordinator = new NativePlaybackCoordinator(service, transport, () => 'owner', value => 'https://portico.test' + value.session!.streamUrl, () => {});
  coordinator.setConnection(true, 'https://portico.test'); coordinator.start(); await settle();
  assert.equal(leases, 1); assert.equal(commands.length, 1);
  snapshot = {...snapshot, phase: 'idle', intentId: 2, session: undefined, itemId: undefined}; changed(); await settle();
  assert.equal(releases, 1, 'the player could not be put down');
  snapshot = {...snapshot, phase: 'ready', intentId: 3, itemId: 'item-2', session: {id: 'two', generation: 1, mode: 'direct', streamUrl: '/v1/media/two/film.mkv'}}; changed(); await settle();
  assert.equal(leases, 2, 'the next title still gets a player'); assert.equal(commands.at(-1).source, 'https://portico.test/v1/media/two/film.mkv');
  assert.deepEqual(failures, []);
  coordinator.stop();
});
