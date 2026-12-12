import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RouteConnection,
  type DiscoveryRoute,
  type FreshRoutes,
  type RouteMemory,
} from '../src/route-connection.ts';
import {
  candidateAllowed,
  insecureNeedsLocalConfirmation,
  type CandidateSource,
  type ConnectionPlatform,
  type ConnectionPolicy,
  type InsecureConnections,
} from '../src/connection-policy.ts';
import {isLocalHost, isRelayHost} from '../src/network-locality.ts';
import {
  RouteError,
  SECURE_CONNECTION_REQUIRED,
  type ProofConnectionHints,
  type RouteCandidate,
  type RouteProof,
  type ServerPin,
  type VerifiedRoutes,
} from '../src/route-identity.ts';
import type {ServerAddressDescriptor} from '../src/portico-server-list.ts';
import {forAllAsync, runModelAsync, type Rng} from './_property-harness.ts';

const PIN: ServerPin = {
  serverId: 'srv_234567abcdefghijkmnp234567abcdefghijkmnp1',
  publicKey: 'A'.repeat(43),
  fingerprint: 'fp-route-prop-1',
};

const DIRECT_NS = 'ptc-234567abcdefghijkmnp.portico.direct';

const LAN_HTTPS_A = `https://192-168-1-10.${DIRECT_NS}:32500`;
const LAN_HTTPS_B = `https://192-168-1-11.${DIRECT_NS}:32500`;
const LAN_HTTP_A = 'http://192.168.1.10:32500';
const LAN_HTTP_B = 'http://192.168.1.11:32500';
const LAN_HTTP_C = 'http://192.168.1.12:32500';
const WAN_HTTPS_A = `https://203-0-113-10.${DIRECT_NS}:32500`;
const WAN_HTTPS_B = `https://198-51-100-11.${DIRECT_NS}:32500`;
const WAN_HTTP_A = 'http://203.0.113.10:32500';
const WAN_HTTP_B = 'http://198.51.100.11:32500';
const RELAY_A = `https://relay.${DIRECT_NS}`;
const RELAY_B = `https://relay-2.${DIRECT_NS}`;

const TYPED_LAN_HTTP = 'http://10.0.0.50:32500';
const TYPED_WAN_HTTP = 'http://203.0.113.99:32500';
const TYPED_HTTPS = 'https://home.example:32500';
const NEARBY_LAN_HTTPS = 'https://192.168.1.92:32500';

const LISTED_POOL = [
  LAN_HTTPS_A,
  LAN_HTTPS_B,
  LAN_HTTP_A,
  LAN_HTTP_B,
  LAN_HTTP_C,
  WAN_HTTPS_A,
  WAN_HTTPS_B,
  WAN_HTTP_A,
  WAN_HTTP_B,
  RELAY_A,
  RELAY_B,
] as const;

const DERIVED_TWIN: Readonly<Record<string, string>> = {
  [LAN_HTTPS_A]: LAN_HTTP_A,
  [LAN_HTTPS_B]: LAN_HTTP_B,
};

const WAN_HTTP_ORIGINS = new Set<string>([WAN_HTTP_A, WAN_HTTP_B, TYPED_WAN_HTTP]);

type ConfirmMode = 'home' | 'away' | 'unknown' | 'error';
type ProbeOutcome = 'ok' | 'down' | 'cert' | 'mismatch' | 'secure_required';

interface OriginBehavior {
  outcome: ProbeOutcome;
  delayMs: number;
  hintAtHome?: boolean;
}

function makeCandidate(origin: string, generation: string): RouteCandidate {
  const url = new URL(origin);
  const insecure = url.protocol === 'http:';
  const relay = isRelayHost(url.hostname);
  if (relay) {
    return {
      baseUrl: origin,
      class: 'relay',
      insecure: false,
      quality: 'probe_required',
      generation,
      kind: 'relay',
    };
  }
  if (origin === LAN_HTTPS_A) {
    return {
      baseUrl: origin,
      class: 'lan',
      insecure: false,
      address: '192.168.1.10',
      port: 32500,
      quality: 'reachable',
      generation,
    };
  }
  if (origin === LAN_HTTPS_B) {
    return {
      baseUrl: origin,
      class: 'lan',
      insecure: false,
      address: '192.168.1.11',
      port: 32500,
      quality: 'probe_required',
      generation,
    };
  }
  const local = isLocalHost(url.hostname);
  return {
    baseUrl: origin,
    class: local ? 'lan' : 'public',
    insecure,
    quality: 'probe_required',
    generation,
  };
}

function makeVerifiedRoutes(
  origins: readonly string[],
  generation: number,
  policyRevision: number,
  issuedMs: number,
): VerifiedRoutes {
  const gen = String(generation);
  return {
    envelope: {payload: `payload-${gen}`, signature: `sig-${gen}`},
    document: {
      ...PIN,
      kind: 'portico.routes',
      version: '1',
      audience: 'portico-client',
      name: 'Property Server',
      policyRevision,
      claimGeneration: '1',
      credentialGeneration: '1',
      generation: gen,
      candidates: origins.map(o => makeCandidate(o, gen)),
      issuedAt: new Date(issuedMs).toISOString(),
      expiresAt: new Date(issuedMs + 3_600_000).toISOString(),
      algorithm: 'Ed25519',
      keyId: 'key-1',
    },
  };
}

function makeDescriptor(origin: string): ServerAddressDescriptor {
  return isRelayHost(new URL(origin).hostname) ? {url: origin, kind: 'relay', maxBitrateBps: 4_000_000} : {url: origin};
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

interface MockTimersLike {
  tick(ms: number): void;
}

async function settleWithClock(
  timers: MockTimersLike,
  promise: Promise<unknown>,
  maxMs = 18_000,
  stepMs = 200,
): Promise<void> {
  let done = false;
  void promise.then(
    () => { done = true; },
    () => { done = true; },
  );
  await flushMicrotasks(4);
  let advanced = 0;
  while (!done && advanced < maxMs) {
    timers.tick(stepMs);
    advanced += stepMs;
    await flushMicrotasks(3);
  }
  assert.equal(done, true, `operation failed to settle within ${maxMs}ms of virtual time`);
}

async function drainClock(
  timers: MockTimersLike,
  totalMs: number,
  stepMs = 300,
  canStop?: () => boolean,
): Promise<void> {
  await flushMicrotasks(4);
  for (let t = 0; t < totalMs; t += stepMs) {
    if (t >= 600 && canStop?.()) break;
    timers.tick(stepMs);
    await flushMicrotasks(3);
  }
}

type FreshPlan =
  | Readonly<{kind: 'strings'; origins: readonly string[]; delayMs: number}>
  | Readonly<{kind: 'descriptors'; origins: readonly string[]; delayMs: number}>
  | Readonly<{kind: 'verified'; origins: readonly string[]; delayMs: number}>
  | Readonly<{kind: 'error'; delayMs: number}>;

type RouteCmd =
  | Readonly<{type: 'connect'; forceRecover: boolean}>
  | Readonly<{type: 'setFresh'; plan: FreshPlan}>
  | Readonly<{type: 'networkChanged'; transport: 'wifi' | 'cellular' | undefined; mutateReachability: readonly Readonly<{origin: string; outcome: ProbeOutcome; delayMs: number}>[]}>
  | Readonly<{type: 'probeBetter'; advancePastThrottle: boolean; discoverLan: string | null}>
  | Readonly<{type: 'faults'; updates: readonly Readonly<{origin: string; outcome: ProbeOutcome; delayMs: number; hintAtHome?: boolean}>[]; confirmMode: ConfirmMode}>
  | Readonly<{type: 'rememberTyped'; origin: string}>
  | Readonly<{type: 'advanceTime'; ms: number}>;

interface RouteModel {
  policy: ConnectionPolicy;
  confirmMode: ConfirmMode;
  behaviors: Map<string, OriginBehavior>;
  freshPlan: FreshPlan | null;
  discoverOrigin: string | null;
  docGeneration: number;
  docPolicyRevision: number;
  networkCounter: number;
  /** Origins currently classified as explicit user 'typed' origins in RouteConnection memory. */
  typedOrigins: Set<string>;
  /** Origins known from non-typed listed/derived/nearby sources that were probed in the current step. */
  stepProbed: Array<{origin: string; wasTyped: boolean; serverRequiredBefore: boolean}>;
  /** Every AbortSignal passed to probe() during this run, to verify disposal aborts them all. */
  activeProbeSignals: Set<AbortSignal>;
  /** Tracks whether a fresh() authoritative refresh was actually installed during the current connect/setFresh step. */
  stepFreshApplied:
    | {kind: 'array'; origins: ReadonlySet<string>; derivedAllowed: ReadonlySet<string>}
    | {kind: 'verified'; origins: ReadonlySet<string>; derivedAllowed: ReadonlySet<string>; typedKept: ReadonlySet<string>}
    | null;
  /** Whether we are currently inside an active connect/setFresh race (vs background tick). */
  inForegroundRace: boolean;
  /** Origins that received a local confirmation (`remote === false`) during this run. */
  locallyConfirmedOrigins: Set<string>;
  /** Monotonic snapshot revision observer. */
  lastRevision: number;
  notifiedRevisions: number[];
  /** Whether server has ever communicated secureConnections='required'. */
  serverRequiredSecure: boolean;
  /** Active subscription cleanup. */
  unsubscribe?: () => void;
}

function generateRouteCommands(rng: Rng): readonly RouteCmd[] {
  const stepCount = rng.int(6, 13);
  const cmds: RouteCmd[] = [{type: 'connect', forceRecover: false}];

  const randomOutcome = (): ProbeOutcome =>
    rng.weighted([
      {weight: 55, value: 'ok' as const},
      {weight: 30, value: 'down' as const},
      {weight: 8, value: 'cert' as const},
      {weight: 5, value: 'mismatch' as const},
      {weight: 2, value: 'secure_required' as const},
    ]);

  for (let i = 1; i < stepCount; i++) {
    const kind = rng.weighted([
      {weight: 22, value: 'connect' as const},
      {weight: 20, value: 'setFresh' as const},
      {weight: 20, value: 'networkChanged' as const},
      {weight: 16, value: 'probeBetter' as const},
      {weight: 12, value: 'faults' as const},
      {weight: 6, value: 'rememberTyped' as const},
      {weight: 4, value: 'advanceTime' as const},
    ]);

    switch (kind) {
      case 'connect':
        cmds.push({type: 'connect', forceRecover: rng.bool(0.65)});
        break;
      case 'setFresh': {
        const freshKind = rng.weighted([
          {weight: 35, value: 'strings' as const},
          {weight: 30, value: 'descriptors' as const},
          {weight: 25, value: 'verified' as const},
          {weight: 10, value: 'error' as const},
        ]);
        const delayMs = rng.pick([0, 20, 80, 200]);
        if (freshKind === 'error') {
          cmds.push({type: 'setFresh', plan: {kind: 'error', delayMs}});
        } else {
          const origins = rng.subset(LISTED_POOL, 1, 5);
          cmds.push({type: 'setFresh', plan: {kind: freshKind, origins, delayMs}});
        }
        break;
      }
      case 'networkChanged': {
        const updates = rng.subset(LISTED_POOL, 1, 4).map(origin => ({
          origin,
          outcome: randomOutcome(),
          delayMs: rng.pick([0, 20, 120, 350]),
        }));
        cmds.push({
          type: 'networkChanged',
          transport: rng.pick(['wifi', 'cellular', undefined]),
          mutateReachability: updates,
        });
        break;
      }
      case 'probeBetter':
        cmds.push({
          type: 'probeBetter',
          advancePastThrottle: rng.bool(0.8),
          discoverLan: rng.pick([null, NEARBY_LAN_HTTPS, LAN_HTTP_C]),
        });
        break;
      case 'faults': {
        const updates = rng.subset([...LISTED_POOL, TYPED_LAN_HTTP, TYPED_WAN_HTTP, TYPED_HTTPS], 1, 4).map(origin => ({
          origin,
          outcome: randomOutcome(),
          delayMs: rng.pick([0, 30, 160]),
          hintAtHome: rng.pick([undefined, true, false]),
        }));
        cmds.push({
          type: 'faults',
          updates,
          confirmMode: rng.pick(['home', 'away', 'unknown', 'error']),
        });
        break;
      }
      case 'rememberTyped':
        cmds.push({
          type: 'rememberTyped',
          origin: rng.pick([TYPED_LAN_HTTP, TYPED_WAN_HTTP, TYPED_HTTPS]),
        });
        break;
      case 'advanceTime':
        cmds.push({type: 'advanceTime', ms: rng.pick([65_000, 305_000])});
        break;
    }
  }
  return cmds;
}

function derivedTwinsFor(origins: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const origin of origins) {
    const twin = DERIVED_TWIN[origin];
    if (twin) out.add(twin);
  }
  return out;
}

test('RouteConnection stateful Happy-Eyeballs model preserves security, confirmation, revocation, and lifecycle invariants (180 sequences)', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_700_000_000_000});

  await runModelAsync<RouteCmd, RouteConnection, RouteModel>({
    seed: 0x51a7b1c0,
    runs: 180,
    generate: rng => generateRouteCommands(rng),
    setup: (runSeed, runIndex) => {
      const rng = {
        pick: <T,>(items: readonly T[], salt: number) => items[Math.abs((runSeed + salt * 2654435761) | 0) % items.length]!,
      };
      const insecureModes: readonly InsecureConnections[] = ['never', 'local', 'always'];
      const insecure = insecureModes[runIndex % 3]!;
      const policy: ConnectionPolicy = {insecure, platform: 'native'};
      const confirmModes: readonly ConfirmMode[] = ['home', 'away', 'unknown', 'error'];
      const confirmMode = rng.pick(confirmModes, 1);

      const startWithTyped = runIndex % 5 === 0;
      const startWithVerified = !startWithTyped && runIndex % 4 === 0;
      const initialListed: string[] = [
        LISTED_POOL[runIndex % LISTED_POOL.length]!,
        LISTED_POOL[(runIndex * 3 + 2) % LISTED_POOL.length]!,
        LISTED_POOL[(runIndex * 5 + 4) % LISTED_POOL.length]!,
      ].filter((v, i, arr) => arr.indexOf(v) === i);

      const typedOrigins = new Set<string>(startWithTyped ? [TYPED_LAN_HTTP, TYPED_HTTPS] : []);
      const behaviors = new Map<string, OriginBehavior>();
      for (const origin of [...LISTED_POOL, TYPED_LAN_HTTP, TYPED_WAN_HTTP, TYPED_HTTPS, NEARBY_LAN_HTTPS]) {
        const hash = Math.imul((runSeed ^ origin.length) + origin.charCodeAt(origin.length - 1), 0x45d9f3b) >>> 0;
        const outcome: ProbeOutcome = (hash % 10) < 6 ? 'ok' : (hash % 10) < 9 ? 'down' : 'cert';
        const delayMs = [0, 10, 40, 160][hash % 4]!;
        behaviors.set(origin, {outcome, delayMs});
      }

      const model: RouteModel = {
        policy,
        confirmMode,
        behaviors,
        freshPlan: {
          kind: runIndex % 3 === 0 ? 'strings' : runIndex % 3 === 1 ? 'descriptors' : 'verified',
          origins: [
            LISTED_POOL[(runIndex + 1) % LISTED_POOL.length]!,
            LISTED_POOL[(runIndex * 2 + 5) % LISTED_POOL.length]!,
          ].filter((v, i, arr) => arr.indexOf(v) === i),
          delayMs: 20,
        },
        discoverOrigin: null,
        docGeneration: 1,
        docPolicyRevision: 1,
        networkCounter: 0,
        typedOrigins,
        stepProbed: [],
        activeProbeSignals: new Set(),
        stepFreshApplied: null,
        inForegroundRace: false,
        locallyConfirmedOrigins: new Set(),
        lastRevision: 0,
        notifiedRevisions: [],
        serverRequiredSecure: false,
      };

      const memory: RouteMemory = startWithVerified
        ? {
            paired: [],
            pairedSource: 'listed',
            current: makeVerifiedRoutes(initialListed, 1, 1, Date.now()),
          }
        : startWithTyped
          ? {paired: [TYPED_LAN_HTTP, TYPED_HTTPS], pairedSource: 'typed'}
          : {paired: initialListed, pairedSource: 'listed'};

      const conn = new RouteConnection({
        pin: PIN,
        logicalOrigin: startWithTyped ? TYPED_HTTPS : initialListed[0]!,
        memory,
        freshAfterMs: 30,
        policy: () => model.policy,
        discover: async signal => {
          if (signal.aborted || !model.discoverOrigin) return [];
          const origin = model.discoverOrigin;
          const url = new URL(origin);
          const rec: DiscoveryRoute = {
            baseUrl: origin,
            serverId: PIN.serverId,
            fingerprint: PIN.fingerprint,
            port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
            path: '/',
            expiresAt: Date.now() + 60_000,
          };
          return [rec];
        },
        readConnection: async (origin, signal) => {
          if (signal.aborted) throw new RouteError('cancelled', 'aborted');
          switch (model.confirmMode) {
            case 'home':
              model.locallyConfirmedOrigins.add(origin);
              return {remote: false};
            case 'away':
              return {remote: true};
            case 'unknown':
              return {};
            case 'error':
              throw new Error('connection facts unavailable');
          }
        },
        fresh: async (signal): Promise<FreshRoutes> => {
          const plan = model.freshPlan;
          if (!plan) throw new Error('no fresh plan');
          if (plan.delayMs > 0) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, plan.delayMs);
              signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(new RouteError('cancelled', 'fresh aborted'));
                },
                {once: true},
              );
            });
          }
          if (signal.aborted) throw new RouteError('cancelled', 'fresh aborted');
          if (plan.kind === 'error') throw new Error('hosted unavailable');
          if (plan.kind === 'strings' || plan.kind === 'descriptors') {
            const payload = plan.kind === 'strings' ? [...plan.origins] : plan.origins.map(makeDescriptor);
            const expectedOrigins = new Set(plan.origins);
            const derivedAllowed = derivedTwinsFor(plan.origins);
            const recordApplied = model.inForegroundRace;
            queueMicrotask(() => {
              if (signal.aborted) return;
              // RouteConnection applies rememberPairedList(..., 'listed') synchronously in its .then().
              const mem = conn.getMemory();
              if (mem.pairedSource === 'listed' && mem.paired.every(o => expectedOrigins.has(o))) {
                model.typedOrigins.clear();
                if (recordApplied) {
                  model.stepFreshApplied = {kind: 'array', origins: expectedOrigins, derivedAllowed};
                }
              }
            });
            return payload;
          }
          model.docGeneration += 1;
          model.docPolicyRevision += 1;
          const gen = model.docGeneration;
          const doc = makeVerifiedRoutes(plan.origins, gen, model.docPolicyRevision, Date.now() + 1000);
          const expectedOrigins = new Set(plan.origins);
          const recordApplied = model.inForegroundRace;
          queueMicrotask(() => {
            if (signal.aborted) return;
            const mem = conn.getMemory();
            if (mem.current?.document.generation === String(gen) && recordApplied) {
              model.stepFreshApplied = {
                kind: 'verified',
                origins: expectedOrigins,
                derivedAllowed: derivedTwinsFor([...plan.origins, ...mem.paired]),
                typedKept: new Set(model.typedOrigins),
              };
            }
          });
          return doc;
        },
        probe: async (origin, _pin, opts): Promise<RouteProof> => {
          const sig = opts?.signal;
          if (sig) model.activeProbeSignals.add(sig);
          const learnedRequired = conn.getMemory().policy?.secureConnections === 'required';
          if (learnedRequired) model.serverRequiredSecure = true;
          model.stepProbed.push({
            origin,
            wasTyped: model.typedOrigins.has(origin),
            serverRequiredBefore: learnedRequired,
          });
          const behavior = model.behaviors.get(origin) ?? {outcome: 'down', delayMs: 0};
          try {
            if (behavior.delayMs > 0) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, behavior.delayMs);
                sig?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    reject(new RouteError('cancelled', 'probe aborted'));
                  },
                  {once: true},
                );
              });
            }
            if (sig?.aborted) throw new RouteError('cancelled', 'probe aborted');
            switch (behavior.outcome) {
              case 'down':
                throw new RouteError('route_unavailable', 'down');
              case 'cert':
                throw new RouteError('certificate_unverified', 'cert');
              case 'mismatch':
                throw new RouteError('identity_mismatch', 'wrong server');
              case 'secure_required':
                return {...PIN, connection: {secureConnections: 'required'}};
              case 'ok': {
                const connection: ProofConnectionHints | undefined =
                  behavior.hintAtHome !== undefined ? {atHome: behavior.hintAtHome} : undefined;
                if (behavior.hintAtHome === true) model.locallyConfirmedOrigins.add(origin);
                return connection ? {...PIN, connection} : PIN;
              }
            }
          } finally {
            if (sig) model.activeProbeSignals.delete(sig);
          }
        },
      });

      model.unsubscribe = conn.subscribe(() => {
        const rev = conn.getSnapshot().revision;
        model.notifiedRevisions.push(rev);
      });

      return {
        sut: conn,
        model,
        teardown: () => {
          model.unsubscribe?.();
          conn.dispose();
        },
      };
    },
    step: async (cmd, conn, model) => {
      model.stepProbed = [];
      model.stepFreshApplied = null;
      model.locallyConfirmedOrigins.clear();

      switch (cmd.type) {
        case 'connect': {
          model.inForegroundRace = true;
          try {
            const p = (cmd.forceRecover ? conn.recover() : conn.resolve()).catch(() => null);
            await settleWithClock(t.mock.timers, p);
          } finally {
            model.inForegroundRace = false;
          }
          break;
        }
        case 'setFresh': {
          model.freshPlan = cmd.plan;
          // Advance past any background retry + the 5-minute freshNotBefore cooldown so recover() exercises fresh().
          t.mock.timers.tick(320_000);
          await flushMicrotasks();
          model.stepProbed = [];
          model.stepFreshApplied = null;
          model.inForegroundRace = true;
          try {
            const p = conn.recover().catch(() => null);
            await settleWithClock(t.mock.timers, p);
          } finally {
            model.inForegroundRace = false;
          }
          break;
        }
        case 'networkChanged': {
          for (const u of cmd.mutateReachability) {
            model.behaviors.set(u.origin, {outcome: u.outcome, delayMs: u.delayMs});
          }
          model.networkCounter += 1;
          conn.networkChanged(`net-${model.networkCounter}`, {transport: cmd.transport});
          await drainClock(t.mock.timers, 9_500, 300, () => model.activeProbeSignals.size === 0 && conn.getSnapshot().phase !== 'probing');
          break;
        }
        case 'probeBetter': {
          model.discoverOrigin = cmd.discoverLan;
          if (cmd.advancePastThrottle) t.mock.timers.tick(65_000);
          conn.foregroundActivity();
          await drainClock(t.mock.timers, 5_500, 300, () => model.activeProbeSignals.size === 0 && conn.getSnapshot().phase !== 'probing');
          break;
        }
        case 'faults': {
          model.confirmMode = cmd.confirmMode;
          for (const u of cmd.updates) {
            model.behaviors.set(u.origin, {
              outcome: u.outcome,
              delayMs: u.delayMs,
              hintAtHome: u.hintAtHome,
            });
          }
          break;
        }
        case 'rememberTyped': {
          conn.rememberPaired(cmd.origin, 'typed');
          model.typedOrigins.add(cmd.origin);
          // Reconcile 8-entry paired cap from actual memory so model stays exact.
          const currentPaired = new Set(conn.getMemory().paired);
          for (const o of [...model.typedOrigins]) {
            if (!currentPaired.has(o)) model.typedOrigins.delete(o);
          }
          break;
        }
        case 'advanceTime': {
          t.mock.timers.tick(cmd.ms);
          await flushMicrotasks();
          break;
        }
      }
    },
    invariant: (conn, model, stepIndex, cmd) => {
      const snap = conn.getSnapshot();
      const mem = conn.getMemory();

      // 1. Revision monotonicity & snapshot phase/origin consistency.
      assert.ok(snap.revision >= model.lastRevision, `step ${stepIndex}: revision regressed ${model.lastRevision} -> ${snap.revision}`);
      for (let i = 1; i < model.notifiedRevisions.length; i++) {
        assert.ok(
          model.notifiedRevisions[i]! > model.notifiedRevisions[i - 1]!,
          `step ${stepIndex}: subscriber revisions not strictly increasing`,
        );
      }
      model.lastRevision = snap.revision;
      assert.equal(snap.phase === 'ready', snap.origin !== null, `step ${stepIndex}: ready phase must match non-null origin`);

      // 2. Server-mandated secureConnections='required' forbids all plain-HTTP probes/selections afterward.
      if (mem.policy?.secureConnections === 'required') {
        model.serverRequiredSecure = true;
      }
      for (const p of model.stepProbed) {
        if (p.serverRequiredBefore && p.origin.startsWith('http:')) {
          assert.fail(`step ${stepIndex} (${cmd.type}): probed plain HTTP ${p.origin} after server required secure`);
        }
      }
      if (model.serverRequiredSecure && snap.origin?.startsWith('http:')) {
        // Note: a pre-existing ready HTTP route only gets re-validated on race/networkChanged/recover.
        if (cmd.type === 'connect' || cmd.type === 'setFresh' || cmd.type === 'networkChanged') {
          assert.fail(`step ${stepIndex} (${cmd.type}): selected plain HTTP ${snap.origin} while server requires secure`);
        }
      }

      // 3. Policy insecure === 'never': NO listed/derived/nearby plain-HTTP origin is EVER probed or selected.
      if (model.policy.insecure === 'never') {
        for (const p of model.stepProbed) {
          if (p.origin.startsWith('http:') && !p.wasTyped) {
            assert.fail(`step ${stepIndex} (${cmd.type}): insecure=never probed non-typed HTTP origin ${p.origin}`);
          }
        }
        if (snap.origin?.startsWith('http:') && !model.typedOrigins.has(snap.origin)) {
          assert.fail(`step ${stepIndex} (${cmd.type}): insecure=never selected non-typed HTTP origin ${snap.origin}`);
        }
      }

      // 4. Policy insecure === 'local':
      //    - NO listed WAN plain-HTTP origin is EVER probed or selected.
      //    - NO listed/derived/nearby plain-HTTP origin is selected without local confirmation (remote === false).
      if (model.policy.insecure === 'local') {
        for (const p of model.stepProbed) {
          if (p.origin.startsWith('http:') && !p.wasTyped && WAN_HTTP_ORIGINS.has(p.origin)) {
            assert.fail(`step ${stepIndex} (${cmd.type}): insecure=local probed listed WAN HTTP origin ${p.origin}`);
          }
        }
        if (snap.origin?.startsWith('http:') && !model.typedOrigins.has(snap.origin)) {
          assert.equal(
            WAN_HTTP_ORIGINS.has(snap.origin),
            false,
            `step ${stepIndex} (${cmd.type}): insecure=local selected listed WAN HTTP ${snap.origin}`,
          );
          assert.equal(
            snap.remote,
            false,
            `step ${stepIndex} (${cmd.type}): insecure=local selected listed HTTP ${snap.origin} without remote===false confirmation (got remote=${String(snap.remote)})`,
          );
        }
      }

      // 5. Authoritative fresh() revocation invariant:
      //    If an authoritative fresh() applied during a connect/setFresh race and a winner was selected,
      //    the winner must belong to the post-refresh eligible set (never a revoked listed/held/relayHeld origin).
      if (model.stepFreshApplied && snap.origin !== null && (cmd.type === 'connect' || cmd.type === 'setFresh')) {
        const applied = model.stepFreshApplied;
        const allowed =
          applied.origins.has(snap.origin) ||
          applied.derivedAllowed.has(snap.origin) ||
          snap.origin === model.discoverOrigin ||
          (applied.kind === 'verified' && applied.typedKept.has(snap.origin));
        assert.equal(
          allowed,
          true,
          `step ${stepIndex} (${cmd.type}): revoked origin ${snap.origin} survived ${applied.kind} fresh() refresh`,
        );
      }
    },
    postCheck: (conn, model) => {
      const revBeforeDispose = conn.getSnapshot().revision;
      conn.dispose();
      // Disposal must abort all active probes and freeze snapshot mutations.
      assert.equal(model.activeProbeSignals.size, 0, 'dispose must not leave unaborted probe signals');
      conn.networkChanged('after-dispose', {transport: 'wifi'});
      conn.foregroundActivity();
      assert.equal(conn.getSnapshot().revision, revBeforeDispose, 'disposed connection must never publish again');
    },
  });
});

test('RouteConnection revocation property: origins omitted by authoritative fresh() array or VerifiedRoutes never resurrect from held/relayHeld/derived (60 runs)', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_700_100_000_000});

  interface RevocationCase {
    readonly refreshKind: 'strings' | 'descriptors' | 'verified';
    readonly heldKind: 'http' | 'relay' | 'derived';
    readonly freshSucceeds: boolean;
    readonly policyInsecure: InsecureConnections;
  }

  await forAllAsync<RevocationCase>({
    seed: 0x7e70ca7e,
    runs: 60,
    generate: rng => ({
      refreshKind: rng.pick(['strings', 'descriptors', 'verified']),
      heldKind: rng.pick(['http', 'relay', 'derived']),
      freshSucceeds: rng.bool(0.5),
      policyInsecure: rng.pick(['local', 'always']),
    }),
    property: async c => {
      const revokedOrigin =
        c.heldKind === 'http'
          ? LAN_HTTP_C
          : c.heldKind === 'relay'
            ? RELAY_A
            : LAN_HTTPS_A; // derived twin LAN_HTTP_A will complete fast while LAN_HTTPS_A fails
      const derivedTarget = LAN_HTTP_A;
      const slowAnchor = WAN_HTTPS_B;
      const replacementOrigin = WAN_HTTPS_A;

      let releaseFresh: (() => void) | undefined;
      let releaseSlow: (() => void) | undefined;
      let releaseRelayProbe: (() => void) | undefined;
      let discoverRelease: (() => void) | undefined;

      const initialOrigins =
        c.heldKind === 'relay' ? [revokedOrigin] : [revokedOrigin, slowAnchor];

      const memory: RouteMemory =
        c.refreshKind === 'verified'
          ? {
              paired: [],
              pairedSource: 'listed',
              current: makeVerifiedRoutes(initialOrigins, 1, 1, Date.now()),
            }
          : {paired: initialOrigins, pairedSource: 'listed'};

      const conn = new RouteConnection({
        pin: PIN,
        logicalOrigin: slowAnchor,
        memory,
        freshAfterMs: 30,
        policy: () => ({insecure: c.policyInsecure, platform: 'native'}),
        readConnection: async () => ({remote: false}),
        discover:
          c.heldKind === 'relay'
            ? () =>
                new Promise<readonly DiscoveryRoute[]>(resolve => {
                  discoverRelease = () =>
                    resolve([
                      {
                        baseUrl: NEARBY_LAN_HTTPS,
                        serverId: PIN.serverId,
                        fingerprint: PIN.fingerprint,
                        port: 32500,
                        path: '/',
                        expiresAt: Date.now() + 60_000,
                      },
                    ]);
                })
            : undefined,
        fresh: () =>
          new Promise<FreshRoutes>(resolve => {
            releaseFresh = () => {
              if (c.refreshKind === 'strings') resolve([replacementOrigin]);
              else if (c.refreshKind === 'descriptors') resolve([makeDescriptor(replacementOrigin)]);
              else resolve(makeVerifiedRoutes([replacementOrigin], 2, 2, Date.now() + 1000));
            };
          }),
        probe: async (origin, _pin, opts) => {
          // For relay case: revoked relay waits until nearby direct is pending, then lands in relayHeld.
          if (c.heldKind === 'relay' && origin === revokedOrigin) {
            await new Promise<void>(resolve => {
              releaseRelayProbe = resolve;
            });
            return PIN;
          }
          if (c.heldKind === 'relay' && origin === NEARBY_LAN_HTTPS) {
            await new Promise<void>((_, reject) => {
              releaseSlow = () => reject(new RouteError('route_unavailable', 'nearby failed'));
              opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
            });
          }
          // For http case: revoked HTTP resolves fast into held while slowAnchor hangs.
          if (c.heldKind === 'http' && origin === revokedOrigin) return PIN;
          // For derived case: LAN_HTTPS_A fails (DNS rebind), derived LAN_HTTP_A resolves fast into held.
          if (c.heldKind === 'derived' && origin === LAN_HTTPS_A) {
            throw new RouteError('route_unavailable', 'dns failed');
          }
          if (c.heldKind === 'derived' && origin === derivedTarget) return PIN;
          if (origin === slowAnchor) {
            await new Promise<void>((_, reject) => {
              releaseSlow = () => reject(new RouteError('route_unavailable', 'anchor failed'));
              opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
            });
          }
          if (origin === replacementOrigin) {
            if (c.freshSucceeds) return PIN;
            throw new RouteError('route_unavailable', 'replacement down');
          }
          throw new RouteError('route_unavailable', `unexpected ${origin}`);
        },
      });

      try {
        const resolving = conn.resolve();
        await flushMicrotasks();
        if (discoverRelease) {
          discoverRelease();
          await flushMicrotasks();
        }
        // Step past LOCAL_HEAD_START_MS (120ms), ATTEMPT_DELAY_MS (150ms), and freshAfterMs (30ms)
        // so held/relayHeld is populated and fresh() is in flight.
        await drainClock(t.mock.timers, 200, 50);
        if (releaseRelayProbe) {
          releaseRelayProbe();
          await flushMicrotasks();
        }
        await drainClock(t.mock.timers, 200, 50);
        assert.ok(releaseFresh, 'fresh() should have started during the race');
        releaseFresh();
        await flushMicrotasks();
        releaseSlow?.();
        await settleWithClock(t.mock.timers, resolving);

        if (c.freshSucceeds) {
          assert.equal(await resolving, replacementOrigin);
        } else {
          const settled = await resolving.catch(err => err);
          assert.ok(settled instanceof RouteError, `revoked ${c.heldKind} origin resurrected: ${String(settled)}`);
          assert.equal(conn.getSnapshot().origin, null);
        }
      } finally {
        conn.dispose();
      }
    },
  });
});

test('RouteConnection typed vs listed HTTP origin policy consistency across all platforms and settings (60 runs)', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_700_200_000_000});

  interface PolicyCase {
    readonly insecure: InsecureConnections;
    readonly platform: ConnectionPlatform;
    readonly webPrivateLiteralHttp: boolean;
    readonly source: 'typed' | 'listed';
    readonly origin: string;
    readonly confirmMode: ConfirmMode;
    readonly serverSecureRequired: boolean;
    readonly demoteViaFreshArray: boolean;
  }

  await forAllAsync<PolicyCase>({
    seed: 0x101c1e55,
    runs: 60,
    generate: rng => ({
      insecure: rng.pick(['never', 'local', 'always']),
      platform: rng.pick(['native', 'apple', 'cast', 'web-hosted', 'web-server']),
      webPrivateLiteralHttp: rng.bool(0.5),
      source: rng.pick(['typed', 'listed']),
      origin: rng.pick([TYPED_LAN_HTTP, TYPED_WAN_HTTP]),
      confirmMode: rng.pick(['home', 'away', 'unknown', 'error']),
      serverSecureRequired: rng.bool(0.25),
      demoteViaFreshArray: rng.bool(0.35),
    }),
    property: async c => {
      const policy: ConnectionPolicy = {
        insecure: c.insecure,
        platform: c.platform,
        webPrivateLiteralHttp: c.webPrivateLiteralHttp,
      };
      const serverPolicy = c.serverSecureRequired ? {secureConnections: 'required' as const} : undefined;
      const expectedAllowed = candidateAllowed(c.origin, c.source, policy, serverPolicy);
      const needsConfirm = insecureNeedsLocalConfirmation(c.origin, c.source, policy);
      const probed: string[] = [];

      const conn = new RouteConnection({
        pin: PIN,
        logicalOrigin: c.origin,
        memory: {
          paired: [c.origin],
          pairedSource: c.source,
          ...(serverPolicy ? {policy: {...serverPolicy, observedAt: new Date(Date.now()).toISOString()}} : {}),
        },
        policy: () => policy,
        readConnection: async () => {
          if (c.confirmMode === 'home') return {remote: false};
          if (c.confirmMode === 'away') return {remote: true};
          if (c.confirmMode === 'unknown') return {};
          throw new Error('offline');
        },
        fresh: c.demoteViaFreshArray ? async () => [c.origin] : undefined,
        freshAfterMs: 30,
        probe: async origin => {
          probed.push(origin);
          return PIN;
        },
      });

      try {
        const p = conn.resolve().catch(() => null);
        await settleWithClock(t.mock.timers, p);
        const winner = await p;

        if (!expectedAllowed) {
          assert.equal(probed.includes(c.origin), false, `disallowed ${c.source} ${c.origin} was probed`);
          assert.equal(winner, null, `disallowed ${c.source} ${c.origin} was selected`);
        } else if (needsConfirm && c.confirmMode !== 'home') {
          assert.equal(winner, null, `${c.source} ${c.origin} won without local confirmation`);
        } else {
          assert.equal(winner, c.origin, `allowed ${c.source} ${c.origin} should succeed`);
        }

        // If fresh() returned an array containing the origin, verify follow-up recover() treats it as 'listed'.
        if (c.demoteViaFreshArray && c.source === 'typed' && !expectedAllowed) {
          // Even if the initial race failed immediately, fresh() ran and called rememberPairedList(..., 'listed').
          const listedAllowed = candidateAllowed(c.origin, 'listed', policy, serverPolicy);
          const before = probed.length;
          const p2 = conn.recover().catch(() => null);
          await settleWithClock(t.mock.timers, p2);
          const w2 = await p2;
          if (!listedAllowed) {
            assert.equal(probed.slice(before).includes(c.origin), false, 'demoted listed HTTP probed on recover');
            assert.equal(w2, null);
          }
        }
      } finally {
        conn.dispose();
      }
    },
  });
});

test('RouteConnection Happy-Eyeballs priority: working direct HTTPS never downgrades to faster HTTP, and direct never yields to faster Relay (40 runs)', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_700_300_000_000});

  interface PriorityCase {
    readonly insecure: 'local' | 'always';
    readonly includeLanHttps: boolean;
    readonly includeWanHttps: boolean;
    readonly httpsDelayMs: number;
    readonly httpDelayMs: number;
    readonly relayDelayMs: number;
  }

  await forAllAsync<PriorityCase>({
    seed: 0x0a997eba,
    runs: 40,
    generate: rng => {
      const includeLanHttps = rng.bool(0.6);
      const includeWanHttps = !includeLanHttps || rng.bool(0.6);
      return {
        insecure: rng.pick(['local', 'always']),
        includeLanHttps,
        includeWanHttps,
        httpsDelayMs: rng.int(40, 450),
        httpDelayMs: rng.int(0, 20),
        relayDelayMs: rng.int(0, 20),
      };
    },
    property: async c => {
      const paired: string[] = [LAN_HTTP_C, RELAY_A];
      if (c.includeLanHttps) paired.push(LAN_HTTPS_B);
      if (c.includeWanHttps) paired.push(WAN_HTTPS_A);

      const conn = new RouteConnection({
        pin: PIN,
        logicalOrigin: WAN_HTTPS_A,
        memory: {paired, pairedSource: 'listed'},
        policy: () => ({insecure: c.insecure, platform: 'native'}),
        readConnection: async () => ({remote: false}),
        probe: async (origin, _pin, opts) => {
          const delay = origin.startsWith('http:')
            ? c.httpDelayMs
            : isRelayHost(new URL(origin).hostname)
              ? c.relayDelayMs
              : c.httpsDelayMs;
          if (delay > 0) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, delay);
              opts?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(new RouteError('cancelled', 'aborted'));
                },
                {once: true},
              );
            });
          }
          return PIN;
        },
      });

      try {
        const p = conn.resolve();
        await settleWithClock(t.mock.timers, p);
        const winner = await p;
        assert.ok(winner.startsWith('https:'), `cleartext downgrade: ${winner} beat working HTTPS`);
        assert.equal(isRelayHost(new URL(winner).hostname), false, `relay ${winner} beat working direct HTTPS`);
      } finally {
        conn.dispose();
      }
    },
  });
});
