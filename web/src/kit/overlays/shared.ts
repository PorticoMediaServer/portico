import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject} from 'react';
import {easings, motion, reducedMotion} from '@design';
import type {OverlayChange, OverlayDismissReason} from './types';
import {captureListFocusReturn, type ListFocusReturn} from '../layout/removal-focus-owner';
import {focusElement, focusable, focusableSelector, restoreFocus, trapFocusTab} from './focus-trap';

export {focusElement, focusable, focusableSelector, restoreFocus, trapFocusTab};
export const classes = (...values: (string | undefined | false)[]) => values.filter(Boolean).join(' ');

/** Portalled child surfaces must paint above the dialog that contains their trigger. */
export function useInDialog(open: boolean, anchor: RefObject<HTMLElement | null>) {
  const [inside, setInside] = useState(false);
  useLayoutEffect(() => { setInside(!!anchor.current?.closest('[role="dialog"],[role="alertdialog"]')); }, [open, anchor]);
  return inside;
}

export function usePhone() {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 599px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 599px)'), update = () => setPhone(media.matches);
    media.addEventListener('change', update); update();
    return () => media.removeEventListener('change', update);
  }, []);
  return phone;
}

/** The frame form of the window (packages/design `frameForm`): phone under 600, medium to 1023, expanded from 1024.
 * The web has no TV form. Overlays read their kind for a task from `overlayForms` with it (R9). */
export function useFrameForm(): 'phone' | 'medium' | 'expanded' {
  const read = (): 'phone' | 'medium' | 'expanded' => typeof window === 'undefined' ? 'expanded' : window.matchMedia('(max-width: 599px)').matches ? 'phone' : window.matchMedia('(max-width: 1023px)').matches ? 'medium' : 'expanded';
  const [form, setForm] = useState(read);
  useEffect(() => {
    const queries = ['(max-width: 599px)', '(max-width: 1023px)'].map(query => window.matchMedia(query)), update = () => setForm(read());
    queries.forEach(media => media.addEventListener('change', update)); update();
    return () => queries.forEach(media => media.removeEventListener('change', update));
  }, []);
  return form;
}

const reducedMotionListeners = new Set<() => void>();
let teardownReducedMotion: (() => void) | undefined;

function readDocumentReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    || document.documentElement?.dataset?.reduceMotion === 'true'
    || document.body?.dataset?.reduceMotion === 'true';
}

function subscribeReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener);
  if (reducedMotionListeners.size === 1 && typeof window !== 'undefined' && typeof document !== 'undefined') {
    const notify = () => { for (const callback of [...reducedMotionListeners]) callback(); };
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    media?.addEventListener('change', notify);
    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      observer = new MutationObserver(notify);
      observer.observe(document.documentElement, {attributes: true, attributeFilter: ['data-reduce-motion']});
      if (document.body) observer.observe(document.body, {attributes: true, attributeFilter: ['data-reduce-motion']});
    }
    teardownReducedMotion = () => {
      observer?.disconnect();
      media?.removeEventListener('change', notify);
    };
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0) {
      teardownReducedMotion?.();
      teardownReducedMotion = undefined;
    }
  };
}

export function useReducedMotion(elementRef?: RefObject<HTMLElement | null>) {
  const globalReduced = useSyncExternalStore(subscribeReducedMotion, readDocumentReducedMotion, () => false);
  const localReduced = typeof document !== 'undefined' && !!elementRef?.current?.closest?.('[data-reduce-motion="true"]');
  return globalReduced || localReduced;
}

const stack: symbol[] = [];
/** Back/Menu keys dismiss only the highest overlay. Escape stays with Radix except for SidePanel. */
export function useOverlayKeys(open: boolean, onOpenChange: OverlayChange, escape = false, dismissOnBack = true) {
  const callback = useRef(onOpenChange); callback.current = onOpenChange;
  const identity = useRef(Symbol());
  useLayoutEffect(() => {
    if (!open) return;
    const id = identity.current; stack.push(id);
    const keydown = (event: KeyboardEvent) => {
      if (stack.at(-1) !== id || event.defaultPrevented) return;
      const isEscape = escape && event.key === 'Escape';
      const isBack = ['BrowserBack', 'GoBack', 'Back', 'Menu', 'ContextMenu'].includes(event.key);
      if (!isEscape && !isBack) return;
      event.preventDefault(); event.stopPropagation();
      if (isEscape || dismissOnBack) callback.current(false, isEscape ? 'escape' : 'back');
    };
    document.addEventListener('keydown', keydown);
    return () => { const index = stack.indexOf(id); if (index >= 0) stack.splice(index, 1); document.removeEventListener('keydown', keydown); };
  }, [open, escape, dismissOnBack]);
  return () => stack.at(-1) === identity.current;
}

export function isPermittedOutsideOverlay(event: Event): boolean {
  const original = (event as CustomEvent<{originalEvent?: Event}>).detail?.originalEvent;
  const target = original?.target ?? event.target;
  return typeof Element !== 'undefined' && target instanceof Element && !!target.closest('[data-toast-host]');
}

export function useSurfaceFocus(open: boolean, initialFocusRef?: RefObject<HTMLElement | null>, returnFocusRef?: RefObject<HTMLElement | null>) {
  const opener = useRef<HTMLElement | null>(null);
  const initialTarget = useRef(initialFocusRef);
  const returnTarget = useRef(returnFocusRef);
  useLayoutEffect(() => {initialTarget.current = initialFocusRef; returnTarget.current = returnFocusRef;}, [initialFocusRef, returnFocusRef]);
  const suppressRestore = useRef(false);
  type Opening = {target: HTMLElement | null; list?: ListFocusReturn; content: HTMLElement | null};
  const [opening, setOpening] = useState<Opening | null>(null);
  const current = useRef<Opening | null>(null);
  const content = useRef<HTMLElement | null>(null);
  const contentRef = useCallback((element: HTMLElement | null) => {
    const record = current.current;
    if (!element && record?.content === content.current) record?.list?.retireContent();
    content.current = element;
    // A Portal can mount after its owner's layout setup. Publish its first actual node only;
    // a later replacement node cannot inherit the previous opening's return receipt.
    if (element && record && (!record.content || record.content === element)) {record.content = element;record.list?.attach(element);}
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    current.current?.list?.dispose();
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = returnTarget.current?.current ?? opener.current;
    const record: Opening = {target, list: captureListFocusReturn(target), content: content.current};
    current.current = record;suppressRestore.current = false;setOpening(record);
    if (record.content) {
      record.list?.attach(record.content);
      // If a force-mounted surface reopens before its exit presence unmounts, Radix FocusScope
      // does not re-fire onMountAutoFocus; move focus back into the surface once inert clears.
      const active = record.content.ownerDocument?.activeElement;
      if (!active || !record.content.contains(active)) {
        const initial = initialTarget.current?.current;
        focusElement(initial && record.content.contains(initial) ? initial : focusable(record.content)[0] ?? record.content);
      }
    }
    return () => {record.list?.detach();};
    // Refs are inputs to this original opening, not permission to adopt another return target.
  }, [open]);
  return {
    suppressRestore, contentRef,
    onOpenAutoFocus(event: Event) {
      const record = current.current;
      if (!record || record.content !== event.target) {event.preventDefault();return;}
      const initial = initialFocusRef?.current;
      if (initial && record.content?.contains(initial)) { event.preventDefault(); focusElement(initial); }
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      if (!opening || current.current !== opening || opening.content !== event.target) return;
      if (!suppressRestore.current) {
        if (opening.list) opening.list.restore();
        else restoreFocus(opening.target, opening.content?.ownerDocument);
      }
      opening.list?.dispose();
    },
  };
}

const anchoredOpenEvent = 'portico:anchored-overlay-open';
export function useExclusiveAnchor(open: boolean, change: OverlayChange) {
  const callback = useRef(change); callback.current = change;
  const [superseded, setSuperseded] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    setSuperseded(false);
    const id = Symbol();
    document.dispatchEvent(new CustomEvent(anchoredOpenEvent, {detail: id}));
    const receive = (event: Event) => { if ((event as CustomEvent<symbol>).detail !== id) { setSuperseded(true); callback.current(false, 'action'); } };
    document.addEventListener(anchoredOpenEvent, receive);
    return () => document.removeEventListener(anchoredOpenEvent, receive);
  }, [open]);
  return superseded;
}

export function useDismissReason() {
  const reason = useRef<OverlayDismissReason>('action');
  return reason;
}

export function usePresence(open: boolean, milliseconds: number) {
  const [held, setHeld] = useState(open);
  useEffect(() => {
    if (open) { setHeld(true); return; }
    const timer = window.setTimeout(() => setHeld(false), milliseconds);
    return () => window.clearTimeout(timer);
  }, [open, milliseconds]);
  return open || held;
}

/** The last non-null value, so a surface can keep its content on screen while it plays its exit. */
export function useRetained<T>(value: T | null | undefined): T | undefined {
  const last = useRef<T | undefined>(undefined);
  if (value !== null && value !== undefined) last.current = value;
  return last.current;
}

/** Cancel and retarget from the painted value, including a reversal during entry. */
export function useSurfaceMotion(open: boolean, kind: 'dialog' | 'menu' | 'panel' | 'fade' | 'toast' | 'banner', exitTransform?: RefObject<string | null>) {
  const elementRef = useRef<HTMLElement | null>(null);
  const animation = useRef<Animation | null>(null);
  const prefersReduced = useReducedMotion(elementRef);
  const first = useRef(true);
  const previousElement = useRef<HTMLElement | null>(null);
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const lastRun = useRef<Readonly<{element: HTMLElement; open: boolean; kind: typeof kind; exitTransform: typeof exitTransform; prefersReduced: boolean}> | undefined>(undefined);
  const latest = useRef({open, kind, exitTransform, prefersReduced});
  latest.current = {open, kind, exitTransform, prefersReduced};

  const run = useCallback((element: HTMLElement | null) => {
    if (!element) { cleanupRef.current?.(); cleanupRef.current = undefined; lastRun.current = undefined; return; }
    const {open: entering, kind: surfaceKind, exitTransform: exitRef, prefersReduced: reducedPref} = latest.current;
    const prev = lastRun.current;
    if (prev && prev.element === element && prev.open === entering && prev.kind === surfaceKind && prev.exitTransform === exitRef && prev.prefersReduced === reducedPref) return;
    cleanupRef.current?.();
    cleanupRef.current = undefined;
    lastRun.current = {element, open: entering, kind: surfaceKind, exitTransform: exitRef, prefersReduced: reducedPref};
    if (previousElement.current !== element) { first.current = true; previousElement.current = element; }
    const reduced = reducedPref || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !!element.closest('[data-reduce-motion="true"]') || document.documentElement.dataset.reduceMotion === 'true';
    const style = getComputedStyle(element);
    const initialTransform = surfaceKind === 'dialog' ? 'scale(.98)' : surfaceKind === 'menu' ? 'translateY(-4px) scale(.98)' : surfaceKind === 'panel' ? 'translateX(24px)' : surfaceKind === 'toast' ? 'translateY(24px)' : 'none';
    // A menu enters from the side the content currently reports. Radix writes data-side when the
    // positioner resolves, so the first frame may still carry the requested side; the observation
    // below retargets the entrance if the resolved pose arrives different.
    const menuEntry = () => element.dataset.side === 'top' ? 'translateY(4px) scale(.98)' : 'translateY(-4px) scale(.98)';
    const entryTransform = surfaceKind === 'menu' ? menuEntry() : initialTransform;
    const from = {opacity: first.current && entering ? 0 : Number(style.opacity), transform: reduced ? 'none' : first.current && entering ? entryTransform : style.transform};
    animation.current?.cancel(); first.current = false;
    // Menus and side panels leave from their settled pose on opacity alone. A caller that
    // publishes its own exit target (toasts, banners) still wins; the rest keep their painted one.
    const targetTransform = reduced || entering ? 'none' : exitRef?.current ?? from.transform;
    const current = element.animate([from, {opacity: entering ? 1 : 0, transform: targetTransform}], {duration: reduced ? reducedMotion.durationMs : entering ? motion.standard : motion.quick, easing: reduced ? reducedMotion.easing : entering ? easings.out : easings.in, fill: 'both'});
    animation.current = current;
    // The entry pose is normalised to the two poses a menu can actually occupy: a missing
    // data-side is the default bottom pose, so the first resolution to bottom is not a change.
    const pose = () => element.dataset.side === 'top' ? 'top' : 'bottom';
    const entryPose = pose();
    let sideObserver: MutationObserver | undefined;
    current.onfinish = () => {
      if (animation.current !== current) return;
      sideObserver?.disconnect();
      element.style.opacity = entering ? '1' : '0'; element.style.transform = targetTransform;
      current.cancel(); animation.current = null;
    };
    // Only a menu whose resolved pose arrives after its first frame is retargeted, and only when
    // the pose really changed; nothing here infers a side from the viewport, and focus and pointer
    // behaviour are untouched. The observation ends with the entry, the retarget or the cleanup.
    if (surfaceKind === 'menu' && entering) {
      sideObserver = new MutationObserver(() => {
        if (animation.current !== current || pose() === entryPose) return;
        sideObserver?.disconnect();
        // Read what is actually painted before cancelling, so the late flip continues from the
        // current frame instead of restarting from transparent.
        const painted = getComputedStyle(element);
        const fromPose = {opacity: Number(painted.opacity), transform: reduced ? 'none' : painted.transform};
        current.cancel();
        const replay = element.animate([fromPose, {opacity: 1, transform: 'none'}],
          {duration: reduced ? reducedMotion.durationMs : motion.standard, easing: reduced ? reducedMotion.easing : easings.out, fill: 'both'});
        animation.current = replay;
        replay.onfinish = () => {
          if (animation.current !== replay) return;
          element.style.opacity = '1'; element.style.transform = 'none'; replay.cancel(); animation.current = null;
        };
      });
      sideObserver.observe(element, {attributes: true, attributeFilter: ['data-side']});
    }
    cleanupRef.current = () => { sideObserver?.disconnect(); };
  }, []);

  const setElement = useCallback((node: HTMLElement | null) => {
    elementRef.current = node;
    run(node);
  }, [run]);

  useLayoutEffect(() => {
    if (elementRef.current) run(elementRef.current);
    return () => { cleanupRef.current?.(); cleanupRef.current = undefined; };
  }, [run, open, kind, exitTransform, prefersReduced]);

  useEffect(() => () => { cleanupRef.current?.(); animation.current?.cancel(); }, []);
  return setElement;
}
