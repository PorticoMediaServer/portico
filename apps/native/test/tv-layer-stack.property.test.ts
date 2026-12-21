import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFocusRegistry,
  type FocusAddress,
  type FocusHost,
  type FocusRegistry,
  type FocusSnapshot,
} from '../src-next/kit/focus/registry.ts';
import {
  createTVLayerStack,
  provideTVLayerClaim,
  tvLayerSpecs,
  tvRouteLayerKeys,
  type TVLayerSpec,
} from '../src-next/kit/focus/layer-stack.ts';
import {resolveTVHomeBackAction, tvHomeBackOpensRail} from '../src-next/shell/tv-focus.ts';
import {forAll, runModel, type Rng} from '../../../packages/client-core/test/_property-harness.ts';
import {screenModule} from './helpers/screen-harness.mjs';

interface ManualClock {
  later(run: () => void, ms: number): number;
  cancel(handle: unknown): void;
  fireAll(): void;
  size(): number;
}

function createManualClock(): ManualClock {
  const timers = new Map<number, () => void>();
  let nextId = 0;
  return {
    later(run: () => void) {
      const id = ++nextId;
      timers.set(id, run);
      return id;
    },
    cancel(handle: unknown) {
      timers.delete(handle as number);
    },
    fireAll() {
      for (const [id, run] of [...timers]) {
        timers.delete(id);
        run();
      }
    },
    size() {
      return timers.size;
    },
  };
}

type LayerKind = 'page' | 'route' | 'sheet' | 'modal' | 'player' | 'listening';

interface LayerNode {
  readonly regionId: string;
  readonly childId: string;
  entityId?: string;
  attached: boolean;
}

interface LayerState {
  readonly key: string;
  readonly kind: LayerKind;
  readonly primaryRegion: string;
  readonly fallbackRegion: string;
  readonly nodes: LayerNode[];
  readonly overlayRegion?: string;
  overlayReturnDispose?: () => void;
  hostClaims: number;
}

type StackCmd =
  | Readonly<{type: 'push'; kind: Exclude<LayerKind, 'page'>; preFocusPlayer: boolean; preBlur: boolean; withPreferred: boolean; delayedCover: boolean}>
  | Readonly<{type: 'backPop'; detachOpener: boolean; reprojectEntity: boolean; androidRecoveryDistract: 'none' | 'fallback' | 'rail'; delayReenable: boolean}>
  | Readonly<{type: 'replaceTop'; kind: Exclude<LayerKind, 'page'>; withPreferred: boolean}>
  | Readonly<{type: 'removeMiddle'}>
  | Readonly<{type: 'moveFocus'; target: 'inLayer' | 'fallback' | 'overlay' | 'rail'}>
  | Readonly<{type: 'dropOpener'}>
  | Readonly<{type: 'remoteEvent'}>
  | Readonly<{type: 'detachNode'; reattach: boolean}>;

interface StackModel {
  readonly registry: FocusRegistry;
  readonly clock: ManualClock;
  readonly layers: Map<string, LayerState>;
  readonly activeOrder: string[];
  nextLayerNum: number;
  /** Tracks retain() vs release() invocations to verify zero leaks and at-most-once release. */
  activeRetains: number;
  doubleReleases: number;
  /** Tracks any focus request or remote event delivered to a covered layer (must ALWAYS be 0). */
  coveredFocusRequests: string[];
  coveredRemoteEvents: string[];
  /** Tracks maximum synchronous re-entry depth when requestTVFocus fires didFocus inline. */
  reentryDepth: number;
  maxReentryDepth: number;
  /** Last observed revision for monotonicity check. */
  lastRevision: number;
  notifiedRevisions: number[];
  unsubscribe?: () => void;
  listeningClaimDispose?: () => void;
  /** Rail node (outside every layer). */
  readonly railNode: FocusAddress;
  /** Active layer spec list synced into TVLayerStack. */
  currentSpecs: readonly TVLayerSpec[];
}

function layerKeyOfRegion(regionId: string, model: StackModel): string | undefined {
  for (const state of model.layers.values()) {
    if (
      state.primaryRegion === regionId ||
      state.fallbackRegion === regionId ||
      state.overlayRegion === regionId
    ) {
      return state.key;
    }
  }
  return undefined;
}

function makeNodeHost(model: StackModel, layerKey: string, addr: FocusAddress): FocusHost {
  return {
    requestTVFocus() {
      const topKey = model.activeOrder.at(-1);
      if (topKey !== undefined && topKey !== layerKey) {
        model.coveredFocusRequests.push(`${layerKey}/${addr.regionId}/${addr.childId} (top=${topKey})`);
      }
      // Disabled/un-enabled native views cannot receive focus until CoveredLayer enables them.
      if (model.registry.config(addr.regionId)?.enabled === false) return;
      model.reentryDepth += 1;
      if (model.reentryDepth > model.maxReentryDepth) model.maxReentryDepth = model.reentryDepth;
      try {
        model.registry.didFocus(addr);
      } finally {
        model.reentryDepth -= 1;
      }
    },
  };
}

function createLayerState(model: StackModel, key: string, kind: LayerKind): LayerState {
  const primaryRegion = kind === 'player' ? `watch-${key}-controls` : `${key}.grid`;
  const fallbackRegion = kind === 'player' ? `watch-${key}-bar` : `${key}.toolbar`;
  const overlayRegion = kind === 'route' || kind === 'page' ? `${key}.overlay` : undefined;
  const nodes: LayerNode[] = [
    {regionId: primaryRegion, childId: 'slot-0', entityId: `ent-${key}-0`, attached: true},
    {regionId: primaryRegion, childId: 'slot-1', entityId: `ent-${key}-1`, attached: true},
    {regionId: primaryRegion, childId: 'slot-2', entityId: `ent-${key}-2`, attached: true},
    {regionId: fallbackRegion, childId: 'fb-0', attached: true},
  ];
  const state: LayerState = {
    key,
    kind,
    primaryRegion,
    fallbackRegion,
    nodes,
    overlayRegion,
    hostClaims: 0,
  };
  model.layers.set(key, state);

  model.registry.configure({
    id: fallbackRegion,
    order: ['fb-0'],
    enabled: true,
  });
  model.registry.configure({
    id: primaryRegion,
    order: ['slot-0', 'slot-1', 'slot-2'],
    neighbors: {previous: fallbackRegion},
    screenStart: {regionId: fallbackRegion, childId: 'fb-0'},
    enabled: true,
  });
  for (const node of nodes) {
    model.registry.attach(
      {regionId: node.regionId, childId: node.childId},
      makeNodeHost(model, key, {regionId: node.regionId, childId: node.childId}),
      state,
      undefined,
      node.entityId,
    );
  }
  return state;
}

/** Updates CoveredLayer enabled flags for every layer so covered layers block descendant focus. */
function applyCoveredFlags(model: StackModel, skipEnableTop = false): void {
  const topKey = model.activeOrder.at(-1);
  for (const state of model.layers.values()) {
    const isTop = state.key === topKey;
    const enabled = isTop ? !skipEnableTop : false;
    model.registry.configure({
      id: state.fallbackRegion,
      order: ['fb-0'],
      enabled,
    });
    model.registry.configure({
      id: state.primaryRegion,
      order: state.nodes.filter(n => n.regionId === state.primaryRegion).map(n => n.childId),
      neighbors: {previous: state.fallbackRegion},
      screenStart: {regionId: state.fallbackRegion, childId: 'fb-0'},
      enabled,
    });
    if (state.overlayRegion) {
      model.registry.configure({
        id: state.overlayRegion,
        order: ['action-0'],
        enabled,
      });
    }
  }
}

function buildSpec(model: StackModel, key: string): TVLayerSpec {
  const state = model.layers.get(key)!;
  const focusFirstAvailable = (): boolean => {
    state.hostClaims += 1;
    // Focus first attached node in primary region, else fallback region.
    for (const node of state.nodes) {
      if (node.attached && model.registry.focus({regionId: node.regionId, childId: node.childId})) {
        return true;
      }
    }
    return false;
  };
  if (state.kind === 'player') {
    return {
      key,
      owns: (snapshot: FocusSnapshot) => snapshot.regionId.startsWith(`watch-${key}-`),
      claim: focusFirstAvailable,
    };
  }
  if (state.kind === 'listening') {
    return {
      key,
      claim: focusFirstAvailable,
    };
  }
  return {
    key,
    host: () => ({
      requestTVFocus() {
        focusFirstAvailable();
      },
    }),
  };
}

function syncActiveStack(
  stack: ReturnType<typeof createTVLayerStack>,
  model: StackModel,
  skipEnableTop = false,
): void {
  applyCoveredFlags(model, skipEnableTop);
  model.currentSpecs = model.activeOrder.map(key => buildSpec(model, key));
  stack.sync(model.currentSpecs);
}

function generateStackCommands(rng: Rng): readonly StackCmd[] {
  const count = rng.int(10, 22);
  const cmds: StackCmd[] = [];
  const pushKinds: readonly Exclude<LayerKind, 'page'>[] = ['route', 'sheet', 'modal', 'player', 'listening'];

  for (let i = 0; i < count; i++) {
    const kind = rng.weighted([
      {weight: 26, value: 'push' as const},
      {weight: 26, value: 'backPop' as const},
      {weight: 18, value: 'moveFocus' as const},
      {weight: 9, value: 'replaceTop' as const},
      {weight: 7, value: 'remoteEvent' as const},
      {weight: 5, value: 'removeMiddle' as const},
      {weight: 5, value: 'dropOpener' as const},
      {weight: 4, value: 'detachNode' as const},
    ]);
    switch (kind) {
      case 'push': {
        const layerKind = rng.pick(pushKinds);
        cmds.push({
          type: 'push',
          kind: layerKind,
          preFocusPlayer: layerKind === 'player' && rng.bool(0.55),
          preBlur: layerKind !== 'player' && rng.bool(0.2),
          withPreferred: layerKind !== 'player' && layerKind !== 'listening' && rng.bool(0.35),
          delayedCover: rng.bool(0.25),
        });
        break;
      }
      case 'backPop':
        cmds.push({
          type: 'backPop',
          detachOpener: rng.bool(0.3),
          reprojectEntity: rng.bool(0.3),
          androidRecoveryDistract: rng.pick(['none', 'fallback', 'rail']),
          delayReenable: rng.bool(0.35),
        });
        break;
      case 'replaceTop':
        cmds.push({
          type: 'replaceTop',
          kind: rng.pick(pushKinds),
          withPreferred: rng.bool(0.35),
        });
        break;
      case 'removeMiddle':
        cmds.push({type: 'removeMiddle'});
        break;
      case 'moveFocus':
        cmds.push({
          type: 'moveFocus',
          target: rng.weighted([
            {weight: 55, value: 'inLayer' as const},
            {weight: 20, value: 'fallback' as const},
            {weight: 15, value: 'overlay' as const},
            {weight: 10, value: 'rail' as const},
          ]),
        });
        break;
      case 'dropOpener':
        cmds.push({type: 'dropOpener'});
        break;
      case 'remoteEvent':
        cmds.push({type: 'remoteEvent'});
        break;
      case 'detachNode':
        cmds.push({type: 'detachNode', reattach: rng.bool(0.5)});
        break;
    }
  }
  return cmds;
}

test('TVLayerStack stateful model preserves covered-layer isolation, top-layer focus ownership, exact opener/fallback restoration, and zero retainer/timer leaks (160 sequences)', () => {
  runModel<StackCmd, ReturnType<typeof createTVLayerStack>, StackModel>({
    seed: 0x771a7e57,
    runs: 160,
    generate: rng => generateStackCommands(rng),
    setup: () => {
      const registry = createFocusRegistry();
      const clock = createManualClock();
      const railNode: FocusAddress = {regionId: 'rail', childId: 'home'};

      const model: StackModel = {
        registry,
        clock,
        layers: new Map(),
        activeOrder: ['page'],
        nextLayerNum: 1,
        activeRetains: 0,
        doubleReleases: 0,
        coveredFocusRequests: [],
        coveredRemoteEvents: [],
        reentryDepth: 0,
        maxReentryDepth: 0,
        lastRevision: 0,
        notifiedRevisions: [],
        railNode,
        currentSpecs: [],
      };

      // Wrap registry.retain so we can assert exact retain/release accounting with zero leaks.
      const trackedRegistry = {
        capture: () => registry.capture(),
        focus: (address: FocusAddress) => registry.focus(address),
        restore: (saved: FocusSnapshot | undefined) => registry.restore(saved),
        subscribe: (listener: () => void) => registry.subscribe(listener),
        preferredAsk: () => registry.preferredAsk(),
        preferredCount: () => registry.preferredCount(),
        focusEpoch: () => registry.focusEpoch(),
        child: (address: FocusAddress) => registry.child(address),
        retain: (address: FocusAddress | FocusSnapshot) => {
          model.activeRetains += 1;
          const release = registry.retain(address);
          let released = false;
          return () => {
            if (released) {
              model.doubleReleases += 1;
              return;
            }
            released = true;
            model.activeRetains -= 1;
            release();
          };
        },
      };

      registry.configure({id: 'rail', order: ['home'], enabled: true});
      registry.attach(railNode, {requestTVFocus() { registry.didFocus(railNode); }});

      const page = createLayerState(model, 'page', 'page');
      const stack = createTVLayerStack(trackedRegistry, clock, 1000, snap => snap.regionId === 'rail');
      model.unsubscribe = stack.subscribe(() => {
        model.notifiedRevisions.push(stack.getSnapshot());
      });

      syncActiveStack(stack, model);
      registry.didFocus({regionId: page.primaryRegion, childId: 'slot-1'});

      return {
        sut: stack,
        model,
        teardown: () => {
          model.unsubscribe?.();
          model.listeningClaimDispose?.();
          for (const state of model.layers.values()) state.overlayReturnDispose?.();
          stack.dispose();
        },
      };
    },
    step: (cmd, stack, model, stepIndex) => {
      switch (cmd.type) {
        case 'push': {
          if (model.activeOrder.length >= 6) break;
          // Real TV layer stacks have at most one player and at most one listening layer active at a time.
          if (
            (cmd.kind === 'player' || cmd.kind === 'listening') &&
            model.activeOrder.some(k => model.layers.get(k)?.kind === cmd.kind)
          ) {
            break;
          }
          const prevKey = model.activeOrder.at(-1)!;
          const prevLayer = model.layers.get(prevKey)!;
          const nextKey = `${cmd.kind}:${model.nextLayerNum++}`;
          const nextLayer = createLayerState(model, nextKey, cmd.kind);

          // Remember what focus the covered layer held right before pushing.
          const beforeCapture = model.registry.capture();
          const beforeInPrev =
            beforeCapture !== undefined &&
            layerKeyOfRegion(beforeCapture.regionId, model) === prevKey &&
            !!model.registry.child({regionId: beforeCapture.regionId, childId: beforeCapture.childId});
          const expectedOpener = beforeInPrev ? (beforeCapture.returnTo ?? beforeCapture) : undefined;

          if (cmd.preFocusPlayer) {
            // Player takes focus on its own watch-* control BEFORE stack.sync hears it was pushed.
            model.registry.didFocus({regionId: nextLayer.primaryRegion, childId: 'slot-0'});
          } else if (cmd.preBlur) {
            // Move focus to another attached node in prevLayer right before push.
            const attached = prevLayer.nodes.find(n => n.regionId === prevLayer.primaryRegion && n.attached);
            if (attached) {
              model.registry.didFocus({regionId: attached.regionId, childId: attached.childId});
            }
          }

          if (cmd.withPreferred) {
            const prefNode = nextLayer.nodes[1]!;
            model.registry.notePreferred(makeNodeHost(model, nextKey, {regionId: prefNode.regionId, childId: prefNode.childId}));
          }

          model.activeOrder.push(nextKey);
          syncActiveStack(stack, model, cmd.delayedCover);

          if (cmd.delayedCover) {
            // Simulate Android TV dropping focus to side rail while new layer's views are still enabling.
            model.registry.didFocus(model.railNode);
            applyCoveredFlags(model, false);
          }

          // Settle deadline if still pending.
          if (stack.isSettling()) model.clock.fireAll();

          // Verify opener capture fidelity when pushing a player that pre-focused over prevKey.
          if (cmd.preFocusPlayer && expectedOpener && prevLayer.kind !== 'player') {
            const capturedOpener = stack.opener(prevKey);
            assert.ok(capturedOpener !== undefined, `step ${stepIndex}: player push dropped covered layer opener`);
            assert.equal(
              capturedOpener.regionId.startsWith(`watch-${nextKey}-`),
              false,
              `step ${stepIndex}: covered layer opener captured player's own control`,
            );
            assert.equal(capturedOpener.regionId, expectedOpener.regionId);
            assert.equal(capturedOpener.childId, expectedOpener.childId);
          }
          break;
        }

        case 'backPop': {
          if (model.activeOrder.length <= 1) break;
          const poppedKey = model.activeOrder.pop()!;
          const targetKey = model.activeOrder.at(-1)!;
          const targetLayer = model.layers.get(targetKey)!;
          const expectedOpener = stack.opener(targetKey);

          let openerRemoved = false;
          let reprojectedSlot: string | undefined;

          if (expectedOpener && layerKeyOfRegion(expectedOpener.regionId, model) === targetKey) {
            const node = targetLayer.nodes.find(
              n => n.regionId === expectedOpener.regionId && n.childId === expectedOpener.childId,
            );
            if (cmd.detachOpener && node && node.regionId === targetLayer.primaryRegion) {
              node.attached = false;
              model.registry.attach({regionId: node.regionId, childId: node.childId}, null, targetLayer);
              openerRemoved = true;
            } else if (
              cmd.reprojectEntity &&
              node &&
              node.attached &&
              expectedOpener.entityId !== undefined &&
              node.entityId === expectedOpener.entityId &&
              node.regionId === targetLayer.primaryRegion
            ) {
              // Windowed grid re-projection: move the entity from its original slot to another slot!
              const other = targetLayer.nodes.find(
                n => n.regionId === targetLayer.primaryRegion && n.childId !== node.childId && n.attached,
              );
              if (other) {
                const movedEntity = node.entityId;
                const otherEntity = other.entityId;
                // Detach both before re-attaching swapped entities to respect unique-entity invariant.
                model.registry.attach({regionId: node.regionId, childId: node.childId}, null, targetLayer);
                model.registry.attach({regionId: other.regionId, childId: other.childId}, null, targetLayer);
                node.entityId = otherEntity;
                other.entityId = movedEntity;
                model.registry.attach(
                  {regionId: node.regionId, childId: node.childId},
                  makeNodeHost(model, targetKey, {regionId: node.regionId, childId: node.childId}),
                  targetLayer,
                  undefined,
                  node.entityId,
                );
                model.registry.attach(
                  {regionId: other.regionId, childId: other.childId},
                  makeNodeHost(model, targetKey, {regionId: other.regionId, childId: other.childId}),
                  targetLayer,
                  undefined,
                  other.entityId,
                );
                reprojectedSlot = other.childId;
              }
            }
          }

          // Pop the top layer. If delayReenable is true, targetLayer stays disabled during initial sync.
          syncActiveStack(stack, model, cmd.delayReenable);

          // Opener for popped layer must be dropped immediately; opener for target layer is consumed.
          assert.equal(stack.opener(poppedKey), undefined, `step ${stepIndex}: popped layer ${poppedKey} leaked opener`);
          assert.equal(stack.opener(targetKey), undefined, `step ${stepIndex}: uncovered layer ${targetKey} kept stale opener`);

          if (cmd.delayReenable) {
            // Simulate Android TV recovery momentarily putting focus on fallback or rail before target re-enables.
            if (cmd.androidRecoveryDistract === 'rail') {
              model.registry.didFocus(model.railNode);
            } else if (cmd.androidRecoveryDistract === 'fallback') {
              model.registry.didFocus({regionId: targetLayer.fallbackRegion, childId: 'fb-0'});
            }
            applyCoveredFlags(model, false);
          }

          // Settle deadline if restore had to fall back (e.g. opener was detached).
          if (stack.isSettling()) model.clock.fireAll();

          // Assert exact restoration vs valid fallback!
          const landed = model.registry.capture();
          assert.ok(landed !== undefined, `step ${stepIndex}: Back pop left focus undefined`);
          assert.equal(
            layerKeyOfRegion(landed.regionId, model),
            targetKey,
            `step ${stepIndex}: Back pop landed in ${landed.regionId} instead of top layer ${targetKey}`,
          );
          assert.ok(
            model.registry.child({regionId: landed.regionId, childId: landed.childId}) !== undefined,
            `step ${stepIndex}: Back pop landed on detached node ${landed.regionId}/${landed.childId}`,
          );

          if (expectedOpener && !openerRemoved && layerKeyOfRegion(expectedOpener.regionId, model) === targetKey) {
            const openerStillAttached =
              reprojectedSlot !== undefined ||
              targetLayer.nodes.some(
                n => n.regionId === expectedOpener.regionId && n.childId === expectedOpener.childId && n.attached,
              );
            if (openerStillAttached) {
              assert.equal(landed.regionId, expectedOpener.regionId, `step ${stepIndex}: restore drifted regions`);
              if (reprojectedSlot !== undefined) {
                assert.equal(
                  landed.childId,
                  reprojectedSlot,
                  `step ${stepIndex}: windowed-grid restore failed to follow entityId to reprojected slot ${reprojectedSlot}`,
                );
              } else {
                assert.equal(
                  landed.childId,
                  expectedOpener.childId,
                  `step ${stepIndex}: restore failed to land on exact opener ${expectedOpener.childId}`,
                );
              }
            }
          }

          // After deadline/settlement, a subsequent user move must NOT be hijacked back by any late listener.
          assert.equal(stack.isSettling(), false, `step ${stepIndex}: stack still settling after clock.fireAll()`);
          assert.equal(model.clock.size(), 0, `step ${stepIndex}: leaked timer after Back pop settled`);
          break;
        }

        case 'replaceTop': {
          if (model.activeOrder.length <= 1) break;
          const oldKey = model.activeOrder.pop()!;
          const nextKey = `${cmd.kind}:${model.nextLayerNum++}`;
          const nextLayer = createLayerState(model, nextKey, cmd.kind);
          if (cmd.withPreferred) {
            const pref = nextLayer.nodes[0]!;
            model.registry.notePreferred(makeNodeHost(model, nextKey, {regionId: pref.regionId, childId: pref.childId}));
          }
          model.activeOrder.push(nextKey);
          syncActiveStack(stack, model);
          if (stack.isSettling()) model.clock.fireAll();
          assert.equal(stack.opener(oldKey), undefined, `step ${stepIndex}: replaced layer ${oldKey} leaked opener`);
          break;
        }

        case 'removeMiddle': {
          if (model.activeOrder.length < 3) break;
          const removedKey = model.activeOrder.splice(1, 1)[0]!;
          const focusBefore = model.registry.capture();
          syncActiveStack(stack, model);
          assert.equal(stack.opener(removedKey), undefined, `step ${stepIndex}: removed middle layer ${removedKey} leaked opener`);
          // Removing a non-top layer must not steal focus from the top layer.
          const focusAfter = model.registry.capture();
          if (focusBefore && layerKeyOfRegion(focusBefore.regionId, model) === model.activeOrder.at(-1)) {
            assert.equal(focusAfter?.regionId, focusBefore.regionId);
            assert.equal(focusAfter?.childId, focusBefore.childId);
          }
          break;
        }

        case 'moveFocus': {
          const topKey = model.activeOrder.at(-1)!;
          const topLayer = model.layers.get(topKey)!;
          if (cmd.target === 'rail') {
            // Focus moving to side rail is allowed during idle browsing, then moved back when pushing/selecting.
            // To keep top-layer ownership invariant testable on non-rail moves, test rail recovery on next push/pop.
            const attached = topLayer.nodes.find(n => n.attached);
            if (attached) model.registry.didFocus({regionId: attached.regionId, childId: attached.childId});
          } else if (cmd.target === 'fallback') {
            model.registry.didFocus({regionId: topLayer.fallbackRegion, childId: 'fb-0'});
          } else if (cmd.target === 'overlay' && topLayer.overlayRegion) {
            const opener = model.registry.capture();
            if (opener && layerKeyOfRegion(opener.regionId, model) === topKey && opener.regionId !== topLayer.overlayRegion) {
              topLayer.overlayReturnDispose?.();
              model.registry.configure({id: topLayer.overlayRegion, order: ['action-0'], enabled: true});
              topLayer.overlayReturnDispose = model.registry.registerReturn(topLayer.overlayRegion, opener);
              const addr = {regionId: topLayer.overlayRegion, childId: 'action-0'};
              model.registry.attach(addr, null, topLayer);
              model.registry.attach(addr, makeNodeHost(model, topKey, addr), topLayer);
              model.registry.didFocus(addr);
            }
          } else {
            const attachedPrimary = topLayer.nodes.filter(n => n.regionId === topLayer.primaryRegion && n.attached);
            if (attachedPrimary.length > 0) {
              const target = attachedPrimary[stepIndex % attachedPrimary.length]!;
              model.registry.didFocus({regionId: target.regionId, childId: target.childId});
            }
          }
          break;
        }

        case 'dropOpener': {
          if (model.activeOrder.length < 2) break;
          const coveredKey = model.activeOrder[model.activeOrder.length - 2]!;
          stack.dropOpener(coveredKey);
          assert.equal(stack.opener(coveredKey), undefined, `step ${stepIndex}: dropOpener failed to clear opener`);
          break;
        }

        case 'remoteEvent': {
          // Simulate pressing OK / directional remote event on the currently focused node.
          const current = model.registry.capture();
          const topKey = model.activeOrder.at(-1);
          if (current && topKey !== undefined) {
            const ownerLayer = layerKeyOfRegion(current.regionId, model);
            if (ownerLayer !== undefined && ownerLayer !== topKey) {
              model.coveredRemoteEvents.push(`event hit covered layer ${ownerLayer} (top=${topKey})`);
            }
          }
          // Also verify trying to call registry.focus on every covered layer's nodes returns false!
          for (const key of model.activeOrder.slice(0, -1)) {
            const coveredLayer = model.layers.get(key)!;
            for (const node of coveredLayer.nodes) {
              const accepted = model.registry.focus({regionId: node.regionId, childId: node.childId});
              assert.equal(
                accepted,
                false,
                `step ${stepIndex}: covered layer ${key} accepted focus(${node.regionId}/${node.childId})`,
              );
            }
          }
          break;
        }

        case 'detachNode': {
          const topKey = model.activeOrder.at(-1)!;
          const topLayer = model.layers.get(topKey)!;
          const target = topLayer.nodes.find(n => n.regionId === topLayer.primaryRegion && n.childId === 'slot-2');
          if (!target) break;
          if (cmd.reattach && !target.attached) {
            target.attached = true;
            model.registry.attach(
              {regionId: target.regionId, childId: target.childId},
              makeNodeHost(model, topKey, {regionId: target.regionId, childId: target.childId}),
              topLayer,
              undefined,
              target.entityId,
            );
          } else if (!cmd.reattach && target.attached) {
            const focused = model.registry.capture();
            target.attached = false;
            model.registry.attach({regionId: target.regionId, childId: target.childId}, null, topLayer);
            // If we detached the currently focused node, focus moves to fallback in the same top layer.
            if (focused?.regionId === target.regionId && focused?.childId === target.childId) {
              model.registry.focus({regionId: topLayer.fallbackRegion, childId: 'fb-0'});
            }
          }
          break;
        }
      }
    },
    invariant: (stack, model, stepIndex, cmd) => {
      const topKey = model.activeOrder.at(-1);

      // 1. Exact stack depth & top-layer consistency.
      assert.equal(stack.top(), topKey, `step ${stepIndex} (${cmd.type}): stack.top() mismatch`);
      for (const key of model.layers.keys()) {
        assert.equal(stack.isTop(key), key === topKey, `step ${stepIndex}: stack.isTop(${key}) mismatch`);
      }

      // 2. Covered layers NEVER receive focus requests or remote events.
      assert.deepEqual(
        model.coveredFocusRequests,
        [],
        `step ${stepIndex} (${cmd.type}): covered layer received focus request`,
      );
      assert.deepEqual(
        model.coveredRemoteEvents,
        [],
        `step ${stepIndex} (${cmd.type}): covered layer received remote event`,
      );

      // 3. Top-most active layer owns focus (never covered layer, never outside rail).
      const focused = model.registry.capture();
      assert.ok(focused !== undefined, `step ${stepIndex} (${cmd.type}): focus lost to undefined`);
      assert.notEqual(focused.regionId, 'rail', `step ${stepIndex} (${cmd.type}): focus stranded on outside rail`);
      assert.equal(
        layerKeyOfRegion(focused.regionId, model),
        topKey,
        `step ${stepIndex} (${cmd.type}): focus owned by ${focused.regionId} instead of top layer ${topKey}`,
      );

      // 4. Opener retention accounting & removed-layer cleanup.
      const activeSet = new Set(model.activeOrder);
      let definedOpeners = 0;
      for (const key of model.layers.keys()) {
        const opener = stack.opener(key);
        if (!activeSet.has(key)) {
          assert.equal(opener, undefined, `step ${stepIndex}: removed layer ${key} still holds opener`);
        }
        if (opener !== undefined) {
          definedOpeners += 1;
          assert.notEqual(opener.regionId, 'rail', `step ${stepIndex}: opener captured outside rail`);
        }
      }
      assert.equal(
        model.activeRetains,
        definedOpeners,
        `step ${stepIndex} (${cmd.type}): retainer leak (activeRetains=${model.activeRetains}, openers=${definedOpeners})`,
      );
      assert.equal(model.doubleReleases, 0, `step ${stepIndex}: retain release called more than once`);

      // 5. No unbounded re-entry loops & monotonic revision.
      assert.ok(model.maxReentryDepth <= 2, `step ${stepIndex}: excessive focus re-entry depth ${model.maxReentryDepth}`);
      const rev = stack.getSnapshot();
      assert.ok(rev >= model.lastRevision, `step ${stepIndex}: revision regressed ${model.lastRevision} -> ${rev}`);
      for (let i = 1; i < model.notifiedRevisions.length; i++) {
        assert.ok(model.notifiedRevisions[i]! > model.notifiedRevisions[i - 1]!, 'subscriber revisions must strictly increase');
      }
      model.lastRevision = rev;
      assert.equal(model.clock.size(), 0, `step ${stepIndex}: dangling timer after step settled`);
    },
    postCheck: (stack, model) => {
      const revBeforeDispose = stack.getSnapshot();
      stack.dispose();
      assert.equal(model.activeRetains, 0, 'dispose must release every retained opener');
      assert.equal(model.doubleReleases, 0, 'dispose must not double-release retainers');
      assert.equal(model.clock.size(), 0, 'dispose must cancel all pending timers');
      assert.equal(stack.isSettling(), false, 'dispose must clear settling state');
      // Post-dispose sync must be a total no-op.
      stack.sync([{key: 'after-dispose'}]);
      assert.equal(stack.getSnapshot(), revBeforeDispose, 'disposed stack must ignore sync()');
      assert.equal(model.clock.size(), 0, 'disposed stack must not schedule timers');
    },
  });
});

test('tvRouteLayerKeys & tvLayerSpecs structural invariants across randomized navigation stacks (100 runs)', () => {
  interface NavEntry {
    readonly occurrence: string;
    readonly kind: 'shell' | 'title' | 'person' | 'season' | 'search';
  }
  interface NavCase {
    readonly stack: readonly NavEntry[];
    readonly expanded: boolean;
    readonly listening: boolean;
    readonly provideClaim: boolean;
  }

  forAll<NavCase>({
    seed: 0x771a7e99,
    runs: 100,
    generate: rng => {
      const len = rng.int(1, 8);
      const stack: NavEntry[] = [{occurrence: '0', kind: 'shell'}];
      for (let i = 1; i < len; i++) {
        stack.push({
          occurrence: String(i),
          kind: rng.pick(['shell', 'title', 'person', 'season', 'search']),
        });
      }
      return {
        stack,
        expanded: rng.bool(0.5),
        listening: rng.bool(0.5),
        provideClaim: rng.bool(0.5),
      };
    },
    property: c => {
      const nav = {
        getSnapshot: () => ({route: {kind: c.stack.at(-1)!.kind}}),
        presentationStack: () => c.stack.map(entry => ({occurrence: entry.occurrence, route: {kind: entry.kind}})),
      };
      const routeKeys = JSON.parse(tvRouteLayerKeys(nav)) as string[];

      // Only routes strictly above the latest 'shell' page appear as route layers.
      let lastShell = -1;
      for (let i = c.stack.length - 1; i >= 0; i--) {
        if (c.stack[i]!.kind === 'shell') {
          lastShell = i;
          break;
        }
      }
      const expectedRoutes = c.stack.slice(lastShell + 1).map(e => `route:${e.occurrence}`);
      assert.deepEqual(routeKeys, expectedRoutes);

      let claimed = 0;
      const release = c.provideClaim
        ? provideTVLayerClaim('listening', () => {
            claimed += 1;
            return true;
          })
        : undefined;
      try {
        const specs = tvLayerSpecs(routeKeys, c.expanded, c.listening, () => null, () => null);
        const expectedKeys = [
          'page',
          ...expectedRoutes,
          ...(c.expanded ? ['player'] : []),
          ...(c.listening ? ['listening'] : []),
        ];
        assert.deepEqual(
          specs.map(s => s.key),
          expectedKeys,
        );
        // Unique layer keys.
        assert.equal(new Set(specs.map(s => s.key)).size, specs.length);

        const playerSpec = specs.find(s => s.key === 'player');
        if (playerSpec) {
          assert.equal(playerSpec.owns?.({regionId: 'watch-transport', childId: 'play', order: []}), true);
          assert.equal(playerSpec.owns?.({regionId: 'home.grid', childId: 'card', order: []}), false);
        }
        const listeningSpec = specs.find(s => s.key === 'listening');
        if (listeningSpec) {
          assert.equal(listeningSpec.claim?.(), c.provideClaim);
          assert.equal(claimed, c.provideClaim ? 1 : 0);
        }
      } finally {
        release?.();
      }
    },
  });
});

test('TV Home Back ladder invariant across android, kepler, and tvOS including pre-commit and mid-settle Back (120 sequences)', async () => {
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {default: {}},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });

  type HomeBackCmd =
    | Readonly<{type: 'pushRoute'; keepsRail: boolean}>
    | Readonly<{type: 'popRoute'; commitShell: boolean; delayRestore: boolean}>
    | Readonly<{type: 'openPlayer'}>
    | Readonly<{type: 'closePlayer'; commitShell: boolean; delayRestore: boolean}>
    | Readonly<{type: 'back'}>
    | Readonly<{type: 'advanceClock'}>
    | Readonly<{type: 'commitShell'}>
    | Readonly<{type: 'moveHomeFocus'; atStart: boolean}>;

  for (const os of ['android', 'kepler', 'ios'] as const) {
    interface HomeBackModel {
      readonly registry: FocusRegistry;
      readonly clock: ManualClock;
      readonly railAddr: FocusAddress;
      readonly homeStartAddr: FocusAddress;
      readonly homeRowAddr: FocusAddress;
      readonly routeStack: Array<{key: string; keepsRail: boolean; regionId: string}>;
      mediaExpanded: boolean;
      committedTopLayer: string;
      settledLayer: string;
      railVisible: boolean;
      railExpanded: boolean;
      railGuarded: boolean;
      openRailAfterSettle: boolean;
      nextRouteId: number;
      homeEnabled: boolean;
      cleanups: Array<() => void>;
    }

    const runCommands = (rng: Rng): readonly HomeBackCmd[] => {
      const count = rng.int(12, 24);
      const cmds: HomeBackCmd[] = [];
      for (let i = 0; i < count; i++) {
        const pick = rng.weighted([
          {weight: 16, value: 'pushRoute' as const},
          {weight: 16, value: 'popRoute' as const},
          {weight: 12, value: 'openPlayer' as const},
          {weight: 12, value: 'closePlayer' as const},
          {weight: 22, value: 'back' as const},
          {weight: 8, value: 'advanceClock' as const},
          {weight: 8, value: 'commitShell' as const},
          {weight: 6, value: 'moveHomeFocus' as const},
        ]);
        switch (pick) {
          case 'pushRoute':
            cmds.push({type: 'pushRoute', keepsRail: rng.bool(0.6)});
            break;
          case 'popRoute':
            cmds.push({type: 'popRoute', commitShell: rng.bool(0.5), delayRestore: rng.bool(0.5)});
            break;
          case 'openPlayer':
            cmds.push({type: 'openPlayer'});
            break;
          case 'closePlayer':
            cmds.push({type: 'closePlayer', commitShell: rng.bool(0.5), delayRestore: rng.bool(0.5)});
            break;
          case 'back':
            cmds.push({type: 'back'});
            break;
          case 'advanceClock':
            cmds.push({type: 'advanceClock'});
            break;
          case 'commitShell':
            cmds.push({type: 'commitShell'});
            break;
          case 'moveHomeFocus':
            cmds.push({type: 'moveHomeFocus', atStart: rng.bool(0.5)});
            break;
        }
      }
      return cmds;
    };

    const isLiveTopHome = (m: HomeBackModel) => m.routeStack.length === 0 && !m.mediaExpanded;

    const commitTVShell = (stack: ReturnType<typeof createTVLayerStack>, m: HomeBackModel) => {
      const topRoute = m.routeStack.at(-1);
      const specs: TVLayerSpec[] = [
        {
          key: 'page',
          claim: () => m.registry.focus(m.homeStartAddr),
        },
        ...m.routeStack.map(route => ({
          key: route.key,
          claim: () => m.registry.focus({regionId: route.regionId, childId: 'primary'}),
        })),
        ...(m.mediaExpanded ? [{key: 'player', owns: (snap: FocusSnapshot) => snap.regionId.startsWith('watch-')}] : []),
      ];
      const nextTop = specs.at(-1)!.key;
      m.committedTopLayer = nextTop;
      m.railVisible = nextTop === 'page' ? true : (nextTop.startsWith('route:') && !!topRoute?.keepsRail);
      if (!m.railVisible) m.railExpanded = false;

      // Update Home and route enabled states before syncing the stack.
      m.registry.configure({
        id: 'home.row',
        order: ['start', 'row-card'],
        entry: 'start',
        enabled: nextTop === 'page' && m.homeEnabled,
      });
      for (const route of m.routeStack) {
        m.registry.configure({
          id: route.regionId,
          order: ['primary'],
          entry: 'primary',
          enabled: nextTop === route.key,
        });
      }

      stack.sync(specs);

      // Model TVShell's railGuarded + settle effect.
      const layerSettling = stack.isSettling();
      if (m.openRailAfterSettle && (!isLiveTopHome(m) || m.railExpanded || m.registry.capture()?.regionId === m.railAddr.regionId)) {
        m.openRailAfterSettle = false;
      }
      const layerTransitioning = nextTop !== m.settledLayer;
      m.railGuarded = !m.railExpanded && (layerTransitioning || layerSettling);
      m.registry.configure({id: m.railAddr.regionId, order: ['home'], entry: 'home', enabled: m.railVisible && !m.railGuarded});

      if (!layerSettling && nextTop !== m.settledLayer) {
        m.settledLayer = nextTop;
        m.railGuarded = false;
        m.registry.configure({id: m.railAddr.regionId, order: ['home'], entry: 'home', enabled: m.railVisible});
      }
      if (m.openRailAfterSettle && !m.railGuarded && !stack.isSettling() && nextTop === 'page' && m.railVisible && isLiveTopHome(m)) {
        m.openRailAfterSettle = false;
        if (m.registry.focusRegion(m.railAddr.regionId)) m.railExpanded = true;
      }
    };

    runModel<HomeBackCmd, ReturnType<typeof createTVLayerStack>, HomeBackModel>({
      seed: os === 'android' ? 0x5573a1 : os === 'kepler' ? 0x5573b2 : 0x5573c3,
      runs: 40,
      generate: runCommands,
      setup: () => {
        const registry = createFocusRegistry();
        const clock = createManualClock();
        const railAddr: FocusAddress = {regionId: 'tv.rail', childId: 'home'};
        const homeStartAddr: FocusAddress = {regionId: 'home.row', childId: 'start'};
        const homeRowAddr: FocusAddress = {regionId: 'home.row', childId: 'row-card'};
        const model: HomeBackModel = {
          registry,
          clock,
          railAddr,
          homeStartAddr,
          homeRowAddr,
          routeStack: [],
          mediaExpanded: false,
          committedTopLayer: 'page',
          settledLayer: 'page',
          railVisible: true,
          railExpanded: false,
          railGuarded: false,
          openRailAfterSettle: false,
          nextRouteId: 1,
          homeEnabled: true,
          cleanups: [],
        };

        const attach = (addr: FocusAddress) => {
          registry.attach(addr, {
            requestTVFocus() {
              if (registry.config(addr.regionId)?.enabled === false) return;
              registry.didFocus(addr);
            },
          });
        };
        registry.configure({id: railAddr.regionId, order: ['home'], entry: 'home', enabled: true});
        attach(railAddr);
        registry.configure({id: 'home.row', order: ['start', 'row-card'], entry: 'start', enabled: true});
        attach(homeStartAddr);
        attach(homeRowAddr);
        registry.configure({id: 'watch-controls', order: ['pause'], entry: 'pause', enabled: true});
        attach({regionId: 'watch-controls', childId: 'pause'});
        registry.didFocus(homeRowAddr);

        const stack = createTVLayerStack(registry, clock, 1000, snap => snap.regionId === railAddr.regionId);
        let lastSeenFocus = registry.capture();
        model.cleanups.push(
          registry.subscribe(() => {
            const saved = registry.capture();
            const moved = saved?.regionId !== lastSeenFocus?.regionId || saved?.childId !== lastSeenFocus?.childId;
            lastSeenFocus = saved;
            if (!moved || !saved) return;
            if (saved.regionId === railAddr.regionId || (model.openRailAfterSettle && !stack.isSettling() && !stack.isSettlingTarget(saved))) {
              model.openRailAfterSettle = false;
            }
          }),
        );
        commitTVShell(stack, model);

        // Player surface Back (closes expanded player).
        model.cleanups.push(
          back.registerBack(() => {
            if (!model.mediaExpanded) return false;
            model.mediaExpanded = false;
            return true;
          }, {scope: 'surface', active: () => model.mediaExpanded}),
        );

        // TVShell rail/Home Back handler (surface scope).
        const railHasLiveFocus = () => model.railVisible && registry.capture()?.regionId === railAddr.regionId;
        model.cleanups.push(
          back.registerBack(() => {
            const inRail = railHasLiveFocus();
            if (!inRail) {
              if (!isLiveTopHome(model) || resolveTVHomeBackAction(os, false) !== 'open-rail') return false;
              const railConfig = registry.config(railAddr.regionId);
              const railRegionEnabled = !!railConfig && railConfig.enabled !== false;
              const canFocusRailNow = model.railVisible && model.committedTopLayer === 'page' && !model.railGuarded && !stack.isSettling() && railRegionEnabled;
              if (canFocusRailNow) {
                model.openRailAfterSettle = false;
                if (registry.focusRegion(railAddr.regionId)) {
                  model.railExpanded = true;
                  return true;
                }
                return false;
              }
              model.openRailAfterSettle = true;
              return true;
            }
            if (isLiveTopHome(model) && resolveTVHomeBackAction(os, true) === 'yield') return false;
            model.railExpanded = false;
            registry.focus(homeStartAddr);
            return true;
          }, {
            scope: 'surface',
            active: () => {
              if (model.mediaExpanded) return false;
              if (railHasLiveFocus()) return true;
              return isLiveTopHome(model) && resolveTVHomeBackAction(os, false) === 'open-rail';
            },
          }),
        );

        // Home page Back handler (registered only on tvOS where Home Back does not open the rail).
        if (!tvHomeBackOpensRail(os)) {
          model.cleanups.push(
            back.registerBack(() => {
              const focused = registry.capture();
              if (focused?.regionId === homeStartAddr.regionId && focused.childId === homeStartAddr.childId) {
                return false;
              }
              registry.focus(homeStartAddr);
              return true;
            }, {scope: 'page', active: () => isLiveTopHome(model)}),
          );
        }

        // Assembly shell Back handler (pops pushed routes; yields on Home).
        model.cleanups.push(
          back.registerBack(() => {
            if (model.mediaExpanded) return false;
            if (model.routeStack.length > 0) {
              model.routeStack.pop();
              return true;
            }
            return false;
          }, {scope: 'shell'}),
        );

        return {
          sut: stack,
          model,
          teardown: () => {
            for (const off of model.cleanups) off();
            stack.dispose();
          },
        };
      },
      step: (cmd, stack, model, stepIndex) => {
        switch (cmd.type) {
          case 'pushRoute': {
            if (model.mediaExpanded || model.routeStack.length >= 3) break;
            const id = model.nextRouteId++;
            const regionId = `route.region.${id}`;
            const addr = {regionId, childId: 'primary'};
            model.registry.configure({id: regionId, order: ['primary'], entry: 'primary', enabled: true});
            model.registry.attach(addr, {
              requestTVFocus() {
                if (model.registry.config(regionId)?.enabled === false) return;
                model.registry.didFocus(addr);
              },
            });
            model.routeStack.push({key: `route:${id}`, keepsRail: cmd.keepsRail, regionId});
            model.openRailAfterSettle = false;
            commitTVShell(stack, model);
            break;
          }
          case 'popRoute': {
            if (model.mediaExpanded || model.routeStack.length === 0) break;
            model.routeStack.pop();
            model.homeEnabled = !cmd.delayRestore;
            if (cmd.commitShell) commitTVShell(stack, model);
            break;
          }
          case 'openPlayer': {
            if (model.mediaExpanded) break;
            model.mediaExpanded = true;
            model.openRailAfterSettle = false;
            model.registry.didFocus({regionId: 'watch-controls', childId: 'pause'});
            commitTVShell(stack, model);
            break;
          }
          case 'closePlayer': {
            if (!model.mediaExpanded) break;
            model.mediaExpanded = false;
            model.homeEnabled = !cmd.delayRestore;
            if (cmd.commitShell) commitTVShell(stack, model);
            break;
          }
          case 'back': {
            const wasTopHome = isLiveTopHome(model);
            const wasInRail = model.railVisible && model.registry.capture()?.regionId === model.railAddr.regionId;
            const focusedBefore = model.registry.capture();
            const wasAtHomeStart = focusedBefore?.regionId === model.homeStartAddr.regionId
              && focusedBefore.childId === model.homeStartAddr.childId;

            const handled = back.dispatchBack();

            if (wasTopHome) {
              if (tvHomeBackOpensRail(os)) {
                if (!wasInRail) {
                  assert.equal(
                    handled,
                    true,
                    `${os} step ${stepIndex}: first Home Back (not in rail, committedTop=${model.committedTopLayer}, guarded=${model.railGuarded}, settling=${stack.isSettling()}) must NEVER exit the app`,
                  );
                } else {
                  assert.equal(handled, false, `${os} step ${stepIndex}: Back from inside rail on Home yields cleanly to exit`);
                }
              } else {
                // tvOS: Back on Home yields only when already on Home start (and not in rail).
                if (!wasInRail && wasAtHomeStart) {
                  assert.equal(handled, false, `tvOS step ${stepIndex}: Menu on Home start yields to system`);
                } else {
                  assert.equal(handled, true, `tvOS step ${stepIndex}: Menu away from Home start or inside rail is handled`);
                }
              }
            } else {
              assert.equal(handled, true, `${os} step ${stepIndex}: Back off top-level Home must be handled`);
            }
            break;
          }
          case 'advanceClock': {
            model.homeEnabled = true;
            model.registry.configure({id: 'home.row', order: ['start', 'row-card'], entry: 'start', enabled: model.committedTopLayer === 'page'});
            model.clock.fireAll();
            commitTVShell(stack, model);
            break;
          }
          case 'commitShell': {
            commitTVShell(stack, model);
            break;
          }
          case 'moveHomeFocus': {
            if (!isLiveTopHome(model) || model.committedTopLayer !== 'page') break;
            model.homeEnabled = true;
            model.registry.configure({id: 'home.row', order: ['start', 'row-card'], entry: 'start', enabled: true});
            model.registry.didFocus(cmd.atStart ? model.homeStartAddr : model.homeRowAddr);
            break;
          }
        }
      },
      invariant: (stack, model, stepIndex) => {
        if (!isLiveTopHome(model) && model.committedTopLayer !== 'page') {
          assert.equal(model.openRailAfterSettle, false, `${os} step ${stepIndex}: leaving Home clears pending rail open`);
        }
        if (tvHomeBackOpensRail(os) && model.openRailAfterSettle && !model.railGuarded && !stack.isSettling() && model.committedTopLayer === 'page' && model.railVisible && isLiveTopHome(model)) {
          assert.fail(`${os} step ${stepIndex}: pending rail open failed to execute once guard cleared`);
        }
      },
      postCheck: (stack, model) => {
        // Explicit deterministic regression: pop route without committing TVShell, press Back immediately,
        // then commit with delayed restore, press Back again during settle, then settle and verify rail opens.
        if (tvHomeBackOpensRail(os)) {
          model.mediaExpanded = false;
          model.routeStack.length = 0;
          model.homeEnabled = true;
          model.railExpanded = false;
          model.openRailAfterSettle = false;
          commitTVShell(stack, model);
          model.registry.didFocus(model.homeRowAddr);
          // Push a route and commit.
          model.registry.configure({id: 'route.final', order: ['primary'], entry: 'primary', enabled: true});
          model.registry.attach({regionId: 'route.final', childId: 'primary'}, {
            requestTVFocus() {
              if (model.registry.config('route.final')?.enabled === false) return;
              model.registry.didFocus({regionId: 'route.final', childId: 'primary'});
            },
          });
          model.routeStack.push({key: 'route:final', keepsRail: true, regionId: 'route.final'});
          commitTVShell(stack, model);
          // Pop via Back #1 without committing TVShell yet.
          assert.equal(back.dispatchBack(), true, `${os}: Back #1 pops route`);
          assert.equal(model.routeStack.length, 0);
          assert.equal(model.committedTopLayer, 'route:final', 'TVShell has not committed yet');
          // Fast Back #2 BEFORE TVShell commit must be handled (never OS exit) and defer rail open.
          assert.equal(back.dispatchBack(), true, `${os}: Back #2 before TVShell commit must not exit`);
          assert.equal(model.openRailAfterSettle, true);
          // TVShell commits while Home is still re-enabling (layerSettling=true, railGuarded=true).
          model.homeEnabled = false;
          commitTVShell(stack, model);
          assert.equal(stack.isSettling(), true);
          assert.equal(model.railGuarded, true);
          // Back #3 during settle must also be handled (never OS exit).
          assert.equal(back.dispatchBack(), true, `${os}: Back #3 during settle must not exit`);
          // Once Home re-enables and layer settles, rail opens automatically.
          model.homeEnabled = true;
          model.registry.configure({id: 'home.row', order: ['start', 'row-card'], entry: 'start', enabled: true});
          model.clock.fireAll();
          commitTVShell(stack, model);
          assert.equal(model.openRailAfterSettle, false);
          assert.equal(model.railExpanded, true, `${os}: deferred rail open completes after settle`);
          assert.equal(model.registry.capture()?.regionId, model.railAddr.regionId);
          // Only now, from inside the rail, Back yields to exit.
          assert.equal(back.dispatchBack(), false, `${os}: Back inside rail yields to exit`);
        }
      },
    });
  }
});
