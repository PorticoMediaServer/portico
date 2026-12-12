import assert from 'node:assert/strict';
import test from 'node:test';
import {
  browserNetworkTopology,
  observeBrowserNetworkChanges,
  type BrowserNetworkConnection,
} from '../src/platform/server-connections';

class FakeEventTarget {
  private listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

test('browserNetworkTopology ignores rtt, downlink and effectiveType jitter', () => {
  const a: BrowserNetworkConnection = {type: 'wifi', saveData: false, rtt: 50, downlink: 10, effectiveType: '4g'};
  const b: BrowserNetworkConnection = {type: 'wifi', saveData: false, rtt: 200, downlink: 1.5, effectiveType: '3g'};
  assert.equal(browserNetworkTopology(a, true), browserNetworkTopology(b, true));
  assert.notEqual(browserNetworkTopology(a, true), browserNetworkTopology({...a, type: 'cellular'}, true));
  assert.notEqual(browserNetworkTopology(a, true), browserNetworkTopology({...a, saveData: true}, true));
  assert.notEqual(browserNetworkTopology(a, true), browserNetworkTopology(a, false));
});

test('navigator.connection rtt/downlink/effectiveType fluctuations never trigger false reconnect probes', () => {
  const win = new FakeEventTarget();
  const connEvents = new FakeEventTarget();
  const connection: BrowserNetworkConnection = {
    type: undefined, // Desktop Chromium omits type and fires frequent rtt/downlink ticks.
    saveData: false,
    rtt: 50,
    downlink: 10,
    effectiveType: '4g',
    addEventListener: (t, l) => connEvents.addEventListener(t, l),
    removeEventListener: (t, l) => connEvents.removeEventListener(t, l),
  };
  const nav = {onLine: true, connection};
  const changes: Array<string | undefined> = [];
  const transportUpdates: Array<string | undefined> = [];

  const stop = observeBrowserNetworkChanges(
    win as unknown as EventTarget,
    nav,
    transport => changes.push(transport),
    link => transportUpdates.push(link),
  );

  // Simulate repeated throughput/latency jitter ticks on desktop Chrome.
  for (const [rtt, downlink, effectiveType] of [
    [100, 7.2, '4g'],
    [150, 3.1, '3g'],
    [75, 9.8, '4g'],
    [250, 1.4, '2g'],
  ] as const) {
    connection.rtt = rtt;
    connection.downlink = downlink;
    connection.effectiveType = effectiveType;
    connEvents.emit('change');
  }
  assert.deepEqual(changes, [], 'pure rtt/downlink/effectiveType jitter must not call networkChanged');
  assert.equal(transportUpdates.length, 4);

  // Actual interface type change (e.g. Android/ChromeOS wifi -> cellular -> wifi) triggers networkChanged.
  connection.type = 'wifi';
  connEvents.emit('change');
  assert.deepEqual(changes, ['wifi']);

  // Jitter while staying on wifi is ignored.
  connection.rtt = 40;
  connection.downlink = 25;
  connEvents.emit('change');
  assert.deepEqual(changes, ['wifi']);

  connection.type = 'cellular';
  connEvents.emit('change');
  assert.deepEqual(changes, ['wifi', 'cellular']);

  // Toggling saveData triggers a topology change.
  connection.saveData = true;
  connEvents.emit('change');
  assert.deepEqual(changes, ['wifi', 'cellular', 'cellular']);

  // Explicit window offline/online events always trigger networkChanged.
  nav.onLine = false;
  win.emit('offline');
  nav.onLine = true;
  win.emit('online');
  assert.deepEqual(changes, ['wifi', 'cellular', 'cellular', 'cellular', 'cellular']);

  // Dispose removes all listeners.
  stop();
  assert.equal(win.listenerCount('online'), 0);
  assert.equal(win.listenerCount('offline'), 0);
  assert.equal(connEvents.listenerCount('change'), 0);
});
