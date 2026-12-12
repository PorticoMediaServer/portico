import {useCallback, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent} from 'react';
import {useRetainedLayoutPaint} from '../layout/retained-paint';
import type {CardInteractionAdmission} from './interaction-admission';
import type {CardSelection} from './types';

export type CardHold = Readonly<{x: number; y: number; progress: number}>;
type Entry = {receipt?: CardInteractionAdmission; row: unknown; disabled: boolean; live: boolean; interrupt?: () => void};
type Gesture = Readonly<{entry: Entry; selection: CardSelection; anchor: HTMLButtonElement}>;

const activeHoldInterrupts = new Set<() => void>();
let attachedHoldWindow: Window | undefined;
let attachedHoldDocument: Document | undefined;
const dispatchHoldInterrupt = () => {
  for (const interrupt of [...activeHoldInterrupts]) interrupt();
};
function detachHoldListeners() {
  attachedHoldWindow?.removeEventListener('blur', dispatchHoldInterrupt);
  attachedHoldWindow?.removeEventListener('scroll', dispatchHoldInterrupt, true);
  attachedHoldDocument?.removeEventListener('visibilitychange', dispatchHoldInterrupt);
  attachedHoldWindow = undefined;
  attachedHoldDocument = undefined;
}
function syncHoldListeners() {
  if (typeof window === 'undefined' || typeof document === 'undefined') { detachHoldListeners(); return; }
  if (activeHoldInterrupts.size === 0) { detachHoldListeners(); return; }
  if (attachedHoldWindow === window && attachedHoldDocument === document) return;
  detachHoldListeners();
  attachedHoldWindow = window;
  attachedHoldDocument = document;
  window.addEventListener('blur', dispatchHoldInterrupt);
  window.addEventListener('scroll', dispatchHoldInterrupt, true);
  document.addEventListener('visibilitychange', dispatchHoldInterrupt);
}

/** A hold belongs to the original committed receipt and physical node. */
export function useCardHold({selection, disabled = false, row}: {selection?: CardSelection; disabled?: boolean; row: unknown}) {
  const retained = useRetainedLayoutPaint(), inactive = disabled || retained;
  const source = selection?.interaction, receipt = source && selection?.admission?.source === source ? selection.admission : undefined;
  const identity = source ? receipt : selection, physical = source ? receipt?.node : row;
  const eligible = !inactive && (!source || !!receipt?.live);
  const [hold, setHold] = useState<CardHold>(), [entry, setEntry] = useState<Entry | null>(null);
  const committed = useRef<Entry | null>(null), gesture = useRef<Gesture | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), animation = useRef<number | undefined>(undefined);
  const origin = useRef<{x: number; y: number} | undefined>(undefined);
  const suppressed = useRef<{receipt?: CardInteractionAdmission; row: unknown} | null>(null);
  const syncInterrupt = useCallback((target: Entry | null | undefined) => {
    if (!target?.interrupt) return;
    const needsInterrupt = target.live && (gesture.current?.entry === target
      || (suppressed.current !== null && suppressed.current.receipt === target.receipt && suppressed.current.row === target.row));
    if (needsInterrupt) activeHoldInterrupts.add(target.interrupt);
    else activeHoldInterrupts.delete(target.interrupt);
    syncHoldListeners();
  }, []);
  const stop = useCallback(() => {
    const previous = gesture.current?.entry;
    if (timer.current !== undefined) clearTimeout(timer.current);
    if (animation.current !== undefined) cancelAnimationFrame(animation.current);
    timer.current = undefined; animation.current = undefined; origin.current = undefined; gesture.current = null; setHold(undefined);
    if (previous) syncInterrupt(previous);
  }, [syncInterrupt]);
  useLayoutEffect(() => {
    if (!eligible) {suppressed.current = null; setEntry(null); return;}
    if (suppressed.current && (suppressed.current.receipt !== receipt || suppressed.current.row !== physical)) suppressed.current = null;
    const original: Entry = {receipt, row: physical, disabled: inactive, live: true};
    committed.current = original; setEntry(original);
    const interrupt = () => {
      if (!original.live || committed.current !== original || (original.receipt && !original.receipt.current())) return;
      if (!original.live || committed.current !== original) return;
      if (gesture.current?.entry === original) stop();
      if (suppressed.current?.receipt === original.receipt && suppressed.current?.row === original.row) suppressed.current = null;
      syncInterrupt(original);
    };
    original.interrupt = interrupt;
    const withdraw = (clearSuppression: boolean) => {
      activeHoldInterrupts.delete(interrupt);
      syncHoldListeners();
      if (!original.live) return;
      original.live = false;
      if (gesture.current?.entry === original) stop();
      if (clearSuppression && suppressed.current?.receipt === original.receipt && suppressed.current?.row === original.row) suppressed.current = null;
      if (committed.current === original) committed.current = null;
    };
    syncInterrupt(original);
    const off = original.receipt?.onRetire(() => withdraw(true));
    return () => {off?.(); withdraw(false);};
  }, [identity, physical, eligible, inactive, selection?.active, receipt, stop, syncInterrupt]);
  const active = eligible && entry?.live && committed.current === entry && entry.receipt === receipt && entry.row === physical ? entry : null;
  const owns = (candidate: Entry | null) => !!candidate && candidate.live && committed.current === candidate
    && (!candidate.receipt || candidate.receipt.current()) && candidate.live && committed.current === candidate;
  const consumeClick = useCallback(() => {
    if (!owns(active) || !active || suppressed.current?.receipt !== active.receipt || suppressed.current?.row !== active.row) return false;
    suppressed.current = null; syncInterrupt(active); return true;
  }, [active, syncInterrupt]);
  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const original = active;
    if (!owns(original) || !original || original.disabled || !event.isPrimary || event.button !== 0) return;
    if (original.receipt && !original.receipt.node.contains(event.currentTarget)) return;
    suppressed.current = null; stop(); syncInterrupt(original);
    if (event.pointerType === 'mouse' || !selection || selection.active) return;
    const capture: Gesture = {entry: original, selection, anchor: event.currentTarget}; gesture.current = capture;
    syncInterrupt(original);
    const bounds = capture.anchor.parentElement!.getBoundingClientRect(), x = event.clientX - bounds.left, y = event.clientY - bounds.top, started = performance.now();
    origin.current = {x: event.clientX, y: event.clientY};
    const tick = () => {if (!owns(original) || gesture.current !== capture) return; setHold({x, y, progress: Math.min(1, (performance.now() - started) / 500)}); animation.current = requestAnimationFrame(tick);};
    tick();
    timer.current = setTimeout(() => {
      if (!owns(original) || gesture.current !== capture) return;
      stop(); suppressed.current = {receipt: original.receipt, row: original.row}; syncInterrupt(original);
      capture.selection.onToggle({range: false, source: 'long-press', anchor: capture.anchor});
    }, 500);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {if (!owns(active)) return; const start = origin.current; if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) stop();};
  const cancel = () => {if (owns(active)) stop();};
  const handlers = active ? {onPointerDown, onPointerMove, onPointerUp: cancel, onPointerLeave: cancel, onLostPointerCapture: cancel,
    onPointerCancel: () => {if (!owns(active) || !active) return; stop(); if (suppressed.current?.receipt === active.receipt && suppressed.current?.row === active.row) suppressed.current = null; syncInterrupt(active);},
    onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {if (owns(active) && active && suppressed.current?.receipt === active.receipt && suppressed.current?.row === active.row) event.preventDefault();},
  } : {};
  return {hold, handlers, cancel, consumeClick};
}
