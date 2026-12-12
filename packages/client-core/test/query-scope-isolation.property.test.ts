import test from 'node:test';
import assert from 'node:assert/strict';
import {QueryObserver, type QueryKey} from '@tanstack/query-core';
import {FreshnessHub, dependsOn} from '../src/freshness-hub.ts';
import {
  createViewerQueries,
  viewerQueryScope,
  type ViewerQueries,
  type ViewerScopeIdentity,
} from '../src/query/viewer-queries.ts';
import {createQueryHooks, type ReactHooks} from '../src/query/react.ts';
import {queryKeys} from '../src/query/keys.ts';
import {forAll, runModelAsync, type Rng} from './_property-harness.ts';

const SERVERS = ['srv-alpha', 'srv-beta', 'srv-gamma'] as const;
const AUTHORITIES = ['local', 'hosted'] as const;
const ACCOUNTS = ['acct-1', 'acct-2'] as const;
const PROFILES = ['alex', 'kids', 'guest'] as const;
const ROLES = ['owner', 'member'] as const;
const ITEM_IDS = ['item-1', 'item-2', 'item-3'] as const;

type ScopeDoc = Readonly<{
  scopeTag: string;
  serverId: string;
  accountId: string;
  profileId: string;
  role: string;
  docKind: string;
  seq: number;
  releaseId?: number;
}>;

function scopeTagOf(id: ViewerScopeIdentity): string {
  return `${id.serverId}|${id.authority}|${id.accountId}|${id.profileId}|${id.role}`;
}

/** Manual deterministic clock for FreshnessHub (zero real timers). */
function createHubClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  return {
    env: {
      setTimer: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, {at: now + Math.max(0, ms), fn});
        return id;
      },
      clearTimer: (id: unknown) => {
        timers.delete(id as number);
      },
      now: () => now,
      random: () => 0,
      contentEveryMs: 0,
      settleMs: 0,
      gatherMs: 0,
    },
    async advance(ms: number) {
      const end = now + ms;
      for (let spins = 0; spins < 500; spins++) {
        let due: [number, {at: number; fn: () => void}] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        }
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

/** Minimal React hook host matching `createQueryHooks` semantics. */
function createScreenHost<P, R>(component: (hooks: ReactHooks, props: P) => R) {
  const slots: unknown[] = [];
  let effects: (() => void)[] = [];
  let props!: P;
  let result!: R;
  let slot = 0;
  let live = true;
  const cleanups = new Map<number, () => void>();
  const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const hooks: ReactHooks = {
    useMemo(factory, deps) {
      const i = slot++;
      const held = slots[i] as {deps: readonly unknown[]; value: unknown} | undefined;
      if (held && same(held.deps, deps)) return held.value as never;
      const value = factory();
      slots[i] = {deps, value};
      return value;
    },
    useCallback(callback, deps) {
      return hooks.useMemo(() => callback, deps);
    },
    useEffect(effect, deps) {
      const i = slot++;
      const held = slots[i] as {deps?: readonly unknown[]} | undefined;
      if (held && deps && same(held.deps, deps)) return;
      slots[i] = {deps};
      effects.push(() => {
        cleanups.get(i)?.();
        const done = effect();
        if (typeof done === 'function') cleanups.set(i, done);
        else cleanups.delete(i);
      });
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const i = slot++;
      const held = slots[i] as {subscribe: typeof subscribe; stop: () => void} | undefined;
      if (!held || held.subscribe !== subscribe) {
        held?.stop();
        slots[i] = {subscribe, stop: subscribe(() => { if (live) render(); })};
      }
      return getSnapshot();
    },
  };

  function render(next: P = props): R {
    props = next;
    slot = 0;
    result = component(hooks, props);
    const pending = effects;
    effects = [];
    for (const run of pending) run();
    return result;
  }

  return {
    render,
    get result() {
      return result;
    },
    unmount() {
      live = false;
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
      for (const held of slots) (held as {stop?: () => void} | undefined)?.stop?.();
    },
  };
}

interface PendingCall {
  readonly id: number;
  readonly scopeInstanceId: number;
  readonly scopeTag: string;
  readonly path: string;
  readonly signal: AbortSignal | undefined;
  readonly ignoresAbort: boolean;
  readonly payload: ScopeDoc;
  settled: boolean;
  wasInFlightAtDispose: boolean;
  resolve(value: ScopeDoc): void;
  reject(error: unknown): void;
}

interface ScopeRecord {
  readonly instanceId: number;
  readonly identity: ViewerScopeIdentity;
  readonly tag: string;
  readonly hub: FreshnessHub;
  readonly queries: ViewerQueries;
  readonly calls: PendingCall[];
  readonly releasedIds: Map<number, number>;
  readonly heldReleaseIds: Set<number>;
  keepCurrentReadsAfterDispose: number;
  disposed: boolean;
  disposedAtCallCount: number;
}

type QueryKind = 'item' | 'searchHistory' | 'adminActivity' | 'browseLive' | 'directApi';

type ScopeCmd =
  | Readonly<{type: 'switchServer'; serverId: string}>
  | Readonly<{type: 'switchAccount'; authority: 'local' | 'hosted'; accountId: string}>
  | Readonly<{type: 'switchProfile'; profileId: string; role: string}>
  | Readonly<{type: 'signOut'}>
  | Readonly<{type: 'signIn'; identity: ViewerScopeIdentity}>
  | Readonly<{type: 'startQuery'; queryKind: QueryKind; itemId: string; viaScreen: boolean; ignoresAbort: boolean}>
  | Readonly<{type: 'resolvePending'; target: 'active' | 'disposed' | 'any'; indexMod: number; outcome: 'ok' | 'err'}>
  | Readonly<{type: 'sendHubHint'; target: 'active' | 'disposed'}>
  | Readonly<{type: 'probeDisposed'; indexMod: number}>;

interface ScopeModel {
  readonly clock: ReturnType<typeof createHubClock>;
  active: ScopeRecord | null;
  readonly disposed: ScopeRecord[];
  readonly pending: PendingCall[];
  nextInstanceId: number;
  nextCallId: number;
  nextReleaseId: number;
  screenItemId: string;
  screenHost: ReturnType<typeof createScreenHost<{queries: ViewerQueries; itemId: string}, {data: ScopeDoc | undefined; isPending: boolean}>> | null;
  readonly observers: Array<{stop: () => void; scopeInstanceId: number}>;
}

function querySpecFor(
  queries: ViewerQueries,
  queryKind: Exclude<QueryKind, 'directApi'>,
  itemId: string,
  releaseCounter: Map<number, number>,
): {queryKey: QueryKey; queryFn: (ctx: {signal: AbortSignal}) => Promise<ScopeDoc>; meta?: {dependencies?: readonly string[]; release?: (value: unknown) => void}} {
  switch (queryKind) {
    case 'item':
      return {
        queryKey: queryKeys.itemDetail(itemId, 'none'),
        queryFn: ({signal}) => queries.api.request<ScopeDoc>(`/v1/items/${itemId}/detail`, 'GET', undefined, signal),
        meta: {dependencies: [dependsOn.content('films')]},
      };
    case 'searchHistory':
      return {
        queryKey: queryKeys.searchHistory(),
        queryFn: ({signal}) => queries.api.request<ScopeDoc>('/v1/search/history', 'GET', undefined, signal),
        meta: {dependencies: [dependsOn.content('films')]},
      };
    case 'adminActivity':
      return {
        queryKey: queryKeys.adminActivity(),
        queryFn: ({signal}) => queries.api.request<ScopeDoc>('/v1/admin/activity', 'GET', undefined, signal),
        meta: {dependencies: [dependsOn.content('films')]},
      };
    case 'browseLive':
      return {
        queryKey: queryKeys.libraryBrowse('films', 'titles', `q=${itemId}`),
        queryFn: ({signal}) => queries.api.request<ScopeDoc>(`/v1/libraries/films/browse?q=${itemId}`, 'GET', undefined, signal),
        meta: {
          dependencies: [dependsOn.content('films')],
          release: (value: unknown) => {
            const doc = value as ScopeDoc | undefined;
            if (doc?.releaseId !== undefined) {
              releaseCounter.set(doc.releaseId, (releaseCounter.get(doc.releaseId) ?? 0) + 1);
            }
          },
        },
      };
  }
}

function createScopeRecord(model: ScopeModel, identity: ViewerScopeIdentity): ScopeRecord {
  const instanceId = model.nextInstanceId++;
  const tag = scopeTagOf(identity);
  const hub = new FreshnessHub(model.clock.env);
  const calls: PendingCall[] = [];
  const releasedIds = new Map<number, number>();
  const heldReleaseIds = new Set<number>();

  let record!: ScopeRecord;
  const api = {
    request<T>(path: string, _method?: string, body?: unknown, signal?: AbortSignal): Promise<T> {
      const ignoresAbort = Boolean((body as {ignoresAbort?: boolean} | undefined)?.ignoresAbort);
      const id = model.nextCallId++;
      const isLive = path.includes('/browse');
      const releaseId = isLive ? model.nextReleaseId++ : undefined;
      const payload: ScopeDoc = Object.freeze({
        scopeTag: tag,
        serverId: identity.serverId,
        accountId: identity.accountId,
        profileId: identity.profileId,
        role: identity.role,
        docKind: path,
        seq: id,
        ...(releaseId !== undefined ? {releaseId} : {}),
      });
      return new Promise<T>((resolve, reject) => {
        const entry: PendingCall = {
          id,
          scopeInstanceId: instanceId,
          scopeTag: tag,
          path,
          signal,
          ignoresAbort,
          payload,
          settled: false,
          wasInFlightAtDispose: false,
          resolve: (val: ScopeDoc) => {
            if (entry.settled) return;
            entry.settled = true;
            if (val.releaseId !== undefined && !record.disposed) {
              heldReleaseIds.add(val.releaseId);
            }
            resolve(val as unknown as T);
          },
          reject: (err: unknown) => {
            if (entry.settled) return;
            entry.settled = true;
            reject(err);
          },
        };
        calls.push(entry);
        model.pending.push(entry);
        // Simulate transports that respect AbortSignal vs rogue slow transports that resolve late anyway.
        if (!ignoresAbort) {
          signal?.addEventListener(
            'abort',
            () => {
              entry.reject(Object.assign(new Error('aborted by signal'), {name: 'AbortError'}));
            },
            {once: true},
          );
        }
      });
    },
  };

  const queries = createViewerQueries({
    scope: viewerQueryScope(identity, `inst-${instanceId}`),
    hub,
    api,
    gcTimeMs: Infinity,
    maxInactive: 16,
  });

  record = {
    instanceId,
    identity,
    tag,
    hub,
    queries,
    calls,
    releasedIds,
    heldReleaseIds,
    keepCurrentReadsAfterDispose: 0,
    disposed: false,
    disposedAtCallCount: 0,
  };

  const kept = queries.keepCurrent({
    dependencies: [dependsOn.content('films')],
    revalidate: async () => {
      if (record.disposed) record.keepCurrentReadsAfterDispose += 1;
    },
  });
  kept.setOpen(true);

  return record;
}

function disposeActiveScope(model: ScopeModel): void {
  const current = model.active;
  if (!current) return;
  for (const call of current.calls) {
    if (!call.settled) call.wasInFlightAtDispose = true;
  }
  current.disposed = true;
  current.disposedAtCallCount = current.calls.length;
  current.queries.dispose();
  current.hub.dispose();
  model.disposed.push(current);
  model.active = null;
}

function ensureScreenHost(model: ScopeModel) {
  if (!model.screenHost) {
    model.screenHost = createScreenHost((hooks, props: {queries: ViewerQueries; itemId: string}) => {
      const res = createQueryHooks(hooks).useViewerQuery(props.queries, {
        queryKey: queryKeys.itemDetail(props.itemId, 'none'),
        queryFn: ({signal}) =>
          props.queries.api.request<ScopeDoc>(`/v1/items/${props.itemId}/detail`, 'GET', {ignoresAbort: true}, signal),
        meta: {dependencies: [dependsOn.content('films')]},
      });
      return {data: res.data, isPending: res.isPending};
    });
  }
  return model.screenHost;
}

function switchScope(model: ScopeModel, nextIdentity: ViewerScopeIdentity): void {
  disposeActiveScope(model);
  const next = createScopeRecord(model, nextIdentity);
  model.active = next;
  ensureScreenHost(model).render({queries: next.queries, itemId: model.screenItemId});
}

function generateScopeCommands(rng: Rng): readonly ScopeCmd[] {
  const count = rng.int(12, 22);
  const cmds: ScopeCmd[] = [];
  for (let i = 0; i < count; i++) {
    const kind = rng.weighted([
      {weight: 26, value: 'startQuery' as const},
      {weight: 24, value: 'resolvePending' as const},
      {weight: 11, value: 'switchProfile' as const},
      {weight: 10, value: 'switchServer' as const},
      {weight: 7, value: 'switchAccount' as const},
      {weight: 6, value: 'signOut' as const},
      {weight: 6, value: 'signIn' as const},
      {weight: 5, value: 'sendHubHint' as const},
      {weight: 5, value: 'probeDisposed' as const},
    ]);
    switch (kind) {
      case 'switchServer':
        cmds.push({type: 'switchServer', serverId: rng.pick(SERVERS)});
        break;
      case 'switchAccount':
        cmds.push({type: 'switchAccount', authority: rng.pick(AUTHORITIES), accountId: rng.pick(ACCOUNTS)});
        break;
      case 'switchProfile':
        cmds.push({type: 'switchProfile', profileId: rng.pick(PROFILES), role: rng.pick(ROLES)});
        break;
      case 'signOut':
        cmds.push({type: 'signOut'});
        break;
      case 'signIn':
        cmds.push({
          type: 'signIn',
          identity: {
            serverId: rng.pick(SERVERS),
            authority: rng.pick(AUTHORITIES),
            accountId: rng.pick(ACCOUNTS),
            profileId: rng.pick(PROFILES),
            role: rng.pick(ROLES),
          },
        });
        break;
      case 'startQuery':
        cmds.push({
          type: 'startQuery',
          queryKind: rng.pick(['item', 'searchHistory', 'adminActivity', 'browseLive', 'directApi']),
          itemId: rng.pick(ITEM_IDS),
          viaScreen: rng.bool(0.45),
          ignoresAbort: rng.bool(0.5),
        });
        break;
      case 'resolvePending':
        cmds.push({
          type: 'resolvePending',
          target: rng.pick(['disposed', 'active', 'any']),
          indexMod: rng.int(0, 100),
          outcome: rng.bool(0.8) ? 'ok' : 'err',
        });
        break;
      case 'sendHubHint':
        cmds.push({type: 'sendHubHint', target: rng.pick(['active', 'disposed'])});
        break;
      case 'probeDisposed':
        cmds.push({type: 'probeDisposed', indexMod: rng.int(0, 100)});
        break;
    }
  }
  return cmds;
}

test('QueryClient scope isolation stateful model across server/account/profile/role switches, sign-outs, and out-of-order late responses (120 sequences)', async () => {
  await runModelAsync<ScopeCmd, ScopeModel, ScopeModel>({
    seed: 0x5c09e150,
    runs: 120,
    generate: rng => generateScopeCommands(rng),
    setup: (runSeed, runIndex) => {
      const clock = createHubClock();
      const model: ScopeModel = {
        clock,
        active: null,
        disposed: [],
        pending: [],
        nextInstanceId: 1,
        nextCallId: 1,
        nextReleaseId: 1,
        screenItemId: ITEM_IDS[runIndex % ITEM_IDS.length]!,
        screenHost: null,
        observers: [],
      };
      const initialIdentity: ViewerScopeIdentity = {
        serverId: SERVERS[runSeed % SERVERS.length]!,
        authority: AUTHORITIES[(runSeed >>> 2) % AUTHORITIES.length]!,
        accountId: ACCOUNTS[(runSeed >>> 3) % ACCOUNTS.length]!,
        profileId: PROFILES[(runSeed >>> 4) % PROFILES.length]!,
        role: ROLES[(runSeed >>> 6) % ROLES.length]!,
      };
      model.active = createScopeRecord(model, initialIdentity);
      model.screenHost = createScreenHost((hooks, props: {queries: ViewerQueries; itemId: string}) => {
        const res = createQueryHooks(hooks).useViewerQuery(props.queries, {
          queryKey: queryKeys.itemDetail(props.itemId, 'none'),
          queryFn: ({signal}) =>
            props.queries.api.request<ScopeDoc>(`/v1/items/${props.itemId}/detail`, 'GET', {ignoresAbort: true}, signal),
          meta: {dependencies: [dependsOn.content('films')]},
        });
        return {data: res.data, isPending: res.isPending};
      });
      model.screenHost.render({queries: model.active.queries, itemId: model.screenItemId});
      return {
        sut: model,
        model,
        teardown: () => {
          model.screenHost?.unmount();
          for (const obs of model.observers.splice(0)) obs.stop();
          disposeActiveScope(model);
          for (const rec of model.disposed) {
            rec.queries.dispose();
            rec.hub.dispose();
          }
        },
      };
    },
    step: async (cmd, model) => {
      switch (cmd.type) {
        case 'switchServer': {
          const base = model.active?.identity ?? {
            serverId: SERVERS[0],
            authority: 'local' as const,
            accountId: ACCOUNTS[0],
            profileId: PROFILES[0],
            role: ROLES[0],
          };
          switchScope(model, {...base, serverId: cmd.serverId});
          await flush(2);
          break;
        }
        case 'switchAccount': {
          const base = model.active?.identity ?? {
            serverId: SERVERS[0],
            authority: 'local' as const,
            accountId: ACCOUNTS[0],
            profileId: PROFILES[0],
            role: ROLES[0],
          };
          switchScope(model, {...base, authority: cmd.authority, accountId: cmd.accountId});
          await flush(2);
          break;
        }
        case 'switchProfile': {
          const base = model.active?.identity ?? {
            serverId: SERVERS[0],
            authority: 'local' as const,
            accountId: ACCOUNTS[0],
            profileId: PROFILES[0],
            role: ROLES[0],
          };
          switchScope(model, {...base, profileId: cmd.profileId, role: cmd.role});
          await flush(2);
          break;
        }
        case 'signOut': {
          disposeActiveScope(model);
          // Also detach screenHost observers on sign-out just as the shell unmounts signed-in screens;
          // lingering unmounting screens are explicitly tested in `probeDisposed` and `model.observers`.
          model.screenHost?.unmount();
          model.screenHost = null;
          await flush(2);
          break;
        }
        case 'signIn': {
          disposeActiveScope(model);
          const next = createScopeRecord(model, cmd.identity);
          model.active = next;
          if (!model.screenHost) {
            model.screenHost = createScreenHost((hooks, props: {queries: ViewerQueries; itemId: string}) => {
              const res = createQueryHooks(hooks).useViewerQuery(props.queries, {
                queryKey: queryKeys.itemDetail(props.itemId, 'none'),
                queryFn: ({signal}) =>
                  props.queries.api.request<ScopeDoc>(`/v1/items/${props.itemId}/detail`, 'GET', {ignoresAbort: true}, signal),
                meta: {dependencies: [dependsOn.content('films')]},
              });
              return {data: res.data, isPending: res.isPending};
            });
          }
          model.screenHost.render({queries: next.queries, itemId: model.screenItemId});
          await flush(2);
          break;
        }
        case 'startQuery': {
          const active = model.active;
          if (!active) break;
          if (cmd.queryKind === 'directApi') {
            void active.queries.api
              .request<ScopeDoc>(`/v1/direct/${cmd.itemId}`, 'GET', {ignoresAbort: cmd.ignoresAbort})
              .catch(() => {});
          } else if (cmd.viaScreen && cmd.queryKind === 'item' && model.screenHost) {
            model.screenItemId = cmd.itemId;
            model.screenHost.render({queries: active.queries, itemId: cmd.itemId});
          } else {
            const spec = querySpecFor(active.queries, cmd.queryKind, cmd.itemId, active.releasedIds);
            const wrappedFn = ({signal}: {signal: AbortSignal}) =>
              active.queries.api.request<ScopeDoc>(
                cmd.queryKind === 'browseLive'
                  ? `/v1/libraries/films/browse?q=${cmd.itemId}`
                  : cmd.queryKind === 'item'
                    ? `/v1/items/${cmd.itemId}/detail`
                    : cmd.queryKind === 'searchHistory'
                      ? '/v1/search/history'
                      : '/v1/admin/activity',
                'GET',
                {ignoresAbort: cmd.ignoresAbort},
                signal,
              );
            if (cmd.viaScreen) {
              const observer = new QueryObserver<ScopeDoc>(active.queries.client, {
                queryKey: spec.queryKey,
                queryFn: wrappedFn,
                meta: spec.meta,
              });
              const stop = observer.subscribe(() => {});
              model.observers.push({stop, scopeInstanceId: active.instanceId});
            } else {
              void active.queries.client
                .fetchQuery({queryKey: spec.queryKey, queryFn: wrappedFn, meta: spec.meta})
                .catch(() => {});
            }
          }
          await flush(2);
          break;
        }
        case 'resolvePending': {
          const candidates = model.pending.filter(call => {
            if (call.settled) return false;
            if (cmd.target === 'active') return model.active !== null && call.scopeInstanceId === model.active.instanceId;
            if (cmd.target === 'disposed') return model.active === null || call.scopeInstanceId !== model.active.instanceId;
            return true;
          });
          if (!candidates.length) break;
          const chosen = candidates[cmd.indexMod % candidates.length]!;
          if (cmd.outcome === 'ok') {
            chosen.resolve(chosen.payload);
          } else {
            chosen.reject(Object.assign(new Error('transient server error'), {status: 503}));
          }
          await flush(3);
          break;
        }
        case 'sendHubHint': {
          const target =
            cmd.target === 'active'
              ? model.active
              : model.disposed.length > 0
                ? model.disposed[model.disposed.length - 1]!
                : null;
          if (!target) break;
          target.hub.accept({
            id: `evt-${model.nextCallId++}`,
            type: 'library.changed',
            resource: {kind: 'library', id: 'films'},
            data: {content: String(model.nextCallId), contentOrder: '1'},
          });
          target.queries.moved([dependsOn.content('films')]);
          await model.clock.advance(500);
          break;
        }
        case 'probeDisposed': {
          if (!model.disposed.length) break;
          const dead = model.disposed[cmd.indexMod % model.disposed.length]!;
          const callsBefore = dead.calls.length;
          // Disposed api.request must reject with AbortError.
          let rejectedWithAbort = false;
          try {
            await dead.queries.api.request('/v1/items/item-1/detail');
          } catch (err) {
            rejectedWithAbort = (err as {name?: string} | null)?.name === 'AbortError';
          }
          assert.equal(rejectedWithAbort, true, 'disposed api.request must reject with AbortError');
          // Disposed screen re-render must return undefined data and trigger 0 new requests.
          const staleScreen = createScreenHost((hooks, q: ViewerQueries) =>
            createQueryHooks(hooks).useViewerQuery(q, {
              queryKey: queryKeys.itemDetail('item-1', 'none'),
              queryFn: ({signal}) => q.api.request<ScopeDoc>('/v1/items/item-1/detail', 'GET', undefined, signal),
            }),
          );
          const rendered = staleScreen.render(dead.queries);
          assert.equal(rendered.data, undefined, 'disposed scope screen must render undefined data');
          staleScreen.unmount();
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          await flush(2);
          assert.equal(dead.calls.length, callsBefore, 'probing a disposed scope must trigger zero transport calls');
          break;
        }
      }
    },
    invariant: (model, _m, stepIndex, cmd) => {
      // 1. Active scope cache & mounted screen never hold data from any other scope.
      if (model.active) {
        const active = model.active;
        assert.equal(active.queries.isDisposed(), false, `step ${stepIndex}: active scope unexpectedly disposed`);
        for (const query of active.queries.client.getQueryCache().getAll()) {
          const data = query.state.data as ScopeDoc | undefined;
          if (data !== undefined) {
            assert.equal(
              data.scopeTag,
              active.tag,
              `step ${stepIndex} (${cmd.type}): cross-scope cache leak! expected ${active.tag}, got ${data.scopeTag} under key ${JSON.stringify(query.queryKey)}`,
            );
          }
        }
        if (model.screenHost?.result.data !== undefined) {
          assert.equal(
            model.screenHost.result.data.scopeTag,
            active.tag,
            `step ${stepIndex} (${cmd.type}): mounted screen showed foreign scope data ${model.screenHost.result.data.scopeTag} (active=${active.tag})`,
          );
        }
        // Live release counts never exceed 1 per object.
        for (const [releaseId, count] of active.releasedIds) {
          assert.ok(count <= 1, `step ${stepIndex}: live value ${releaseId} released ${count} times in active scope`);
        }
      }

      // 2. Every disposed scope: zero cached data, zero active fetches, all in-flight signals aborted, zero post-dispose calls, all live values released.
      for (const dead of model.disposed) {
        assert.equal(dead.queries.isDisposed(), true, `step ${stepIndex}: disposed scope reports isDisposed=false`);
        const lingeringObservers = model.observers.some(o => o.scopeInstanceId === dead.instanceId);
        const cached = dead.queries.client.getQueryCache().getAll();
        if (!lingeringObservers) {
          assert.equal(
            cached.length,
            0,
            `step ${stepIndex} (${cmd.type}): disposed scope ${dead.tag} with no observers retained ${cached.length} cache entries`,
          );
        }
        for (const query of cached) {
          assert.equal(
            query.state.data,
            undefined,
            `step ${stepIndex} (${cmd.type}): late response populated data in disposed scope ${dead.tag}`,
          );
          assert.equal(
            query.state.fetchStatus,
            'idle',
            `step ${stepIndex} (${cmd.type}): disposed scope ${dead.tag} still fetching`,
          );
        }
        assert.equal(
          dead.calls.length,
          dead.disposedAtCallCount,
          `step ${stepIndex} (${cmd.type}): disposed scope ${dead.tag} initiated new requests after dispose`,
        );
        assert.equal(
          dead.keepCurrentReadsAfterDispose,
          0,
          `step ${stepIndex} (${cmd.type}): keepCurrent revalidated after dispose on ${dead.tag}`,
        );
        for (const call of dead.calls) {
          if (call.wasInFlightAtDispose) {
            assert.equal(
              call.signal?.aborted,
              true,
              `step ${stepIndex} (${cmd.type}): in-flight signal #${call.id} on disposed scope ${dead.tag} was NOT aborted`,
            );
          }
        }
        for (const [releaseId, count] of dead.releasedIds) {
          assert.equal(count, 1, `step ${stepIndex}: live value ${releaseId} on disposed scope released ${count} times`);
        }
      }
    },
    postCheck: async model => {
      // Unmount all screens & observers, dispose everything, then force-resolve every remaining rogue/in-flight promise;
      // nothing may populate any cache.
      model.screenHost?.unmount();
      model.screenHost = null;
      for (const obs of model.observers.splice(0)) obs.stop();
      disposeActiveScope(model);
      for (const call of model.pending) {
        if (!call.settled) call.resolve(call.payload);
      }
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      await flush(3);
      for (const dead of model.disposed) {
        const cached = dead.queries.client.getQueryCache().getAll();
        for (const q of cached) {
          assert.equal(q.state.data, undefined, 'post-dispose late resolution populated cached data');
        }
        assert.equal(cached.length, 0, 'post-dispose cache must be completely empty once observers detach');
        for (const call of dead.calls) {
          if (call.wasInFlightAtDispose) {
            assert.equal(call.signal?.aborted, true, 'post-dispose in-flight signal must remain aborted');
          }
        }
      }
    },
  });
});

test('viewerQueryScope injectivity and collision resistance across arbitrary (server, authority, account, profile, role) tuples (150 runs)', () => {
  const atoms = ['a', 'b', 'srv:1', 'a,b', 'a|b', '["x"]', 'owner', 'member', 'local', 'hosted', 'x/y'] as const;

  interface PairCase {
    readonly first: ViewerScopeIdentity;
    readonly second: ViewerScopeIdentity;
    readonly extra1: readonly string[];
    readonly extra2: readonly string[];
  }

  forAll<PairCase>({
    seed: 0x5c09e222,
    runs: 150,
    generate: rng => {
      const first: ViewerScopeIdentity = {
        serverId: rng.pick(atoms),
        authority: rng.pick(atoms),
        accountId: rng.pick(atoms),
        profileId: rng.pick(atoms),
        role: rng.pick(atoms),
      };
      // Half the time mutate one field slightly (including delimiter-shifting swaps); half generate independent tuple.
      const second: ViewerScopeIdentity = rng.bool(0.5)
        ? {
            ...first,
            ...(rng.pick([
              {serverId: rng.pick(atoms)},
              {authority: rng.pick(atoms)},
              {accountId: rng.pick(atoms)},
              {profileId: rng.pick(atoms)},
              {role: rng.pick(atoms)},
              {accountId: first.accountId + ',' + first.profileId, profileId: 'z'},
            ])),
          }
        : {
            serverId: rng.pick(atoms),
            authority: rng.pick(atoms),
            accountId: rng.pick(atoms),
            profileId: rng.pick(atoms),
            role: rng.pick(atoms),
          };
      const extra1 = rng.bool(0.3) ? [rng.pick(atoms)] : [];
      const extra2 = rng.bool(0.3) ? [rng.pick(atoms)] : [];
      return {first, second, extra1, extra2};
    },
    property: ({first, second, extra1, extra2}) => {
      const a = viewerQueryScope(first, ...extra1);
      const b = viewerQueryScope(second, ...extra2);
      const sameIdentity =
        first.serverId === second.serverId &&
        first.authority === second.authority &&
        first.accountId === second.accountId &&
        first.profileId === second.profileId &&
        first.role === second.role &&
        extra1.length === extra2.length &&
        extra1.every((v, i) => v === extra2[i]);

      assert.equal(a.serverId === b.serverId && a.viewerId === b.viewerId, sameIdentity);
      assert.equal(Object.isFrozen(a), true);
      assert.equal(Object.isFrozen(b), true);
    },
  });
});
