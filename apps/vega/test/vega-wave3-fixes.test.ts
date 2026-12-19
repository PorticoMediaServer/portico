import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {createKeplerAnimated} from '../src/shims/animated.ts';
import {nextManagedDestination, resolveGuideDestinations, sameDestinations, seekFocus, type Member} from '../src/shims/focus.tsx';
import {createForegroundRefreshGuard, probeVegaPlayer} from '../src/bridge/capability-probe.ts';
import {MediaSource, resetWorld, world} from './stubs/w3cmedia.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

afterEach(() => {
  resetWorld();
});

test('BUG-089: Kepler Animated shim forces useNativeDriver: false on timing, spring, decay, and event without mutating caller configs', () => {
  const seen: Array<{method: string; config: unknown}> = [];
  const sdk = {
    Value: class FakeValue { constructor(public v: number) {} },
    View: 'AnimatedView',
    loop: (x: unknown) => ({looped: x}),
    timing(_value: unknown, config: Record<string, unknown>) {
      seen.push({method: 'timing', config});
      return {start() {}, stop() {}};
    },
    spring(_value: unknown, config: Record<string, unknown>) {
      seen.push({method: 'spring', config});
      return {start() {}, stop() {}};
    },
    decay(_value: unknown, config: Record<string, unknown>) {
      seen.push({method: 'decay', config});
      return {start() {}, stop() {}};
    },
    event(_mapping: unknown, config?: Record<string, unknown>) {
      seen.push({method: 'event', config});
      return () => {};
    },
  };

  const animated = createKeplerAnimated(sdk as never) as any;
  const callerConfig = {toValue: 1, duration: 300, useNativeDriver: true};
  animated.timing({}, callerConfig);
  animated.spring({}, {toValue: 1, useNativeDriver: true});
  animated.decay({}, {velocity: 1, useNativeDriver: true});
  animated.event([], {useNativeDriver: true});
  animated.event([]);

  assert.equal(callerConfig.useNativeDriver, true, 'caller config object must not be mutated');
  assert.deepEqual(seen, [
    {method: 'timing', config: {toValue: 1, duration: 300, useNativeDriver: false}},
    {method: 'spring', config: {toValue: 1, useNativeDriver: false}},
    {method: 'decay', config: {velocity: 1, useNativeDriver: false}},
    {method: 'event', config: {useNativeDriver: false}},
    {method: 'event', config: undefined},
  ]);
  assert.equal(animated.View, 'AnimatedView');
  assert.deepEqual(animated.loop('a'), {looped: 'a'});
});

test('BUG-089: react-native shim explicitly exports the Kepler Animated override', () => {
  const shimPath = path.join(appDir, 'src/shims/react-native.ts');
  const source = fs.readFileSync(shimPath, 'utf8');
  const sf = ts.createSourceFile(shimPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const exportedAnimated = sf.statements.some(stmt => {
    if (!ts.isVariableStatement(stmt)) return false;
    const mods = ts.getModifiers(stmt);
    if (!mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
    return stmt.declarationList.declarations.some(
      decl => ts.isIdentifier(decl.name) && decl.name.text === 'Animated',
    );
  });

  assert.equal(exportedAnimated, true, 'apps/vega/src/shims/react-native.ts must explicitly export Animated');
});

test('BUG-090 & BUG-076: TVFocusGuideView preserves imperative setDestinations across re-renders instead of wiping to []', () => {
  // Imperative setDestinations([42]) is preserved when props.destinations is omitted (FocusRegion path).
  assert.deepEqual(resolveGuideDestinations(false, undefined, undefined, [42]), [42]);
  // Explicit clearing via setDestinations([]) is preserved cleanly.
  assert.deepEqual(resolveGuideDestinations(false, undefined, undefined, []), []);
  // Explicit props.destinations (e.g. collapsed TVRail) takes precedence over stale imperative state.
  assert.deepEqual(resolveGuideDestinations(false, undefined, [99], [42]), [99]);
  // Managed autoFocus guides (e.g. CoveredLayer) use managedDestinations.
  assert.deepEqual(resolveGuideDestinations(true, [7], undefined, null), [7]);
  assert.equal(sameDestinations(null, []), false);
  assert.equal(sameDestinations([42], [42]), true);
  assert.equal(sameDestinations([42], [43]), false);
  assert.equal(sameDestinations([42], []), false);
});

test('BUG-090: Remembering guide never retains unmounted/detached host nodes (prevents stale _nativeTag floods)', () => {
  let hostA: {tag: number} | null = {tag: 7660};
  const memberA: Member = {node: () => hostA, open: true, live: true, prefers: false};
  const hostB = {tag: 8100};
  const memberB: Member = {node: () => hostB, open: true, live: true, prefers: false};

  // While uncovered and live, chosen member becomes the destination.
  const first = nextManagedDestination(memberA, null, true);
  assert.equal(first.member, memberA);
  assert.equal(first.node, hostA);

  // When covered while still mounted (e.g. baseLayer under a pushed route), destination is preserved.
  const coveredMounted = nextManagedDestination(undefined, memberA, false);
  assert.equal(coveredMounted.member, memberA);
  assert.equal(coveredMounted.node, hostA);

  // Once hostA unmounts/detaches (node() === null), destination MUST clear immediately — even while covered!
  hostA = null;
  const coveredDetached = nextManagedDestination(undefined, memberA, false);
  assert.equal(coveredDetached.member, null);
  assert.equal(coveredDetached.node, null);

  // Uncovered with no members also clears cleanly (never retains old host).
  const uncoveredEmpty = nextManagedDestination(undefined, memberB, true);
  assert.equal(uncoveredEmpty.member, null);
  assert.equal(uncoveredEmpty.node, null);

  // When a live replacement joins, it replaces cleanly.
  const replaced = nextManagedDestination(memberB, null, true);
  assert.equal(replaced.member, memberB);
  assert.equal(replaced.node, hostB);
});

test('BUG-078: seekFocus retries bounded schedule while focus is nowhere and stops immediately once focus lands', async () => {
  let requests = 0;
  let focused = false;
  const host = {
    requestTVFocus() {
      requests++;
      if (requests === 2) focused = true;
    },
  };
  const member: Member = {node: () => host, open: true, live: true, prefers: true};
  let finished = 0;
  const stop = seekFocus(() => member, () => focused, [0, 20, 60, 120], () => { finished++; });
  try {
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(requests, 2, 'retries after first dropped request and stops once focus lands');
    assert.equal(finished, 1, 'finished callback runs once');
  } finally {
    stop();
  }
});

test('startup capability probe memoizes MediaSource.isTypeSupported per MIME type and silences w3cmedia platform noise', async () => {
  const counts = new Map<string, number>();
  const origSupported = MediaSource.isTypeSupported;
  const origError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  MediaSource.isTypeSupported = (type: string) => {
    counts.set(type, (counts.get(type) ?? 0) + 1);
    if (type.includes('ac-3')) {
      console.error('ac-3', ' is not supported by platform');
      return false;
    }
    if (type.includes('alac')) {
      console.error('the container only supports audio codecs. Either ', 'alac', ' is not a valid audio codec');
      return false;
    }
    return !world.refuse?.test(type);
  };
  try {
    const doc = await probeVegaPlayer(true);
    assert.ok(doc, 'probe succeeds and returns capability document');
    for (const [mime, count] of counts) {
      assert.equal(count, 1, `MediaSource.isTypeSupported must be called at most once per MIME type (${mime} called ${count}x)`);
    }
    assert.equal(errors.length, 0, `w3cmedia unsupported-codec console.error noise must be suppressed (got ${JSON.stringify(errors)})`);
  } finally {
    MediaSource.isTypeSupported = origSupported;
    console.error = origError;
  }
});

test('BUG-089: foreground capability refresh ignores redundant cold-launch active events and re-probes only after background/inactive', () => {
  const guard = createForegroundRefreshGuard('active');
  assert.equal(guard('active'), false, 'initial active -> active does not trigger duplicate cold-boot probe');
  assert.equal(guard('active'), false, 'repeated active stays no-op');
  assert.equal(guard('background'), false);
  assert.equal(guard('active'), true, 'background -> active re-probes HDMI/AVR capabilities');
  assert.equal(guard('active'), false, 'subsequent active does not re-probe until leaving active again');
  assert.equal(guard('inactive'), false);
  assert.equal(guard('active'), true, 'inactive -> active re-probes');
});
