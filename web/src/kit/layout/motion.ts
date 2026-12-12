import {useEffect, useState} from 'react';
import {motion} from '@design';

type LayoutMotionEnvironment = Readonly<{reduced: boolean; visible: boolean}>;

function readLayoutMotion(): LayoutMotionEnvironment {
  if (typeof window === 'undefined' || typeof document === 'undefined') return {reduced: false, visible: true};
  const media = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const reduced = media || document.documentElement?.dataset?.reduceMotion === 'true' || document.body?.dataset?.reduceMotion === 'true';
  return {reduced, visible: document.visibilityState !== 'hidden'};
}

const layoutMotionListeners = new Set<(next: LayoutMotionEnvironment) => void>();
let detachLayoutMotion: (() => void) | undefined;
let attachedMotionDocument: Document | undefined;

function subscribeLayoutMotion(listener: (next: LayoutMotionEnvironment) => void): () => void {
  layoutMotionListeners.add(listener);
  if (typeof document !== 'undefined' && typeof matchMedia === 'function' && attachedMotionDocument !== document) {
    detachLayoutMotion?.();
    const doc = document;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const emit = () => {
      const next: LayoutMotionEnvironment = {
        reduced: media.matches || doc.documentElement?.dataset?.reduceMotion === 'true' || doc.body?.dataset?.reduceMotion === 'true',
        visible: doc.visibilityState !== 'hidden',
      };
      for (const subscriber of [...layoutMotionListeners]) subscriber(next);
    };
    media.addEventListener('change', emit);
    doc.addEventListener('visibilitychange', emit);
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(emit) : undefined;
    if (observer) {
      if (doc.documentElement) observer.observe(doc.documentElement, {attributes: true, attributeFilter: ['data-reduce-motion']});
      if (doc.body) observer.observe(doc.body, {attributes: true, attributeFilter: ['data-reduce-motion']});
    }
    attachedMotionDocument = doc;
    detachLayoutMotion = () => {
      media.removeEventListener('change', emit);
      doc.removeEventListener('visibilitychange', emit);
      observer?.disconnect();
    };
  }
  return () => {
    layoutMotionListeners.delete(listener);
    if (layoutMotionListeners.size === 0 && detachLayoutMotion) {
      const detach = detachLayoutMotion;
      detachLayoutMotion = undefined;
      attachedMotionDocument = undefined;
      detach();
    }
  };
}

/** System and in-app preferences both pause rotation, including preference changes in another shell. */
export function useLayoutMotion(reduce = false) {
  const [environment, setEnvironment] = useState(readLayoutMotion);
  useEffect(() => {
    const sync = (next: LayoutMotionEnvironment) => setEnvironment(current =>
      current.reduced === next.reduced && current.visible === next.visible ? current : next);
    sync(readLayoutMotion());
    return subscribeLayoutMotion(sync);
  }, []);
  return {reduced: reduce || environment.reduced, visible: environment.visible};
}

/** CSS ease-in-out(.4,0,.2,1), inverted by bisection for scroll offsets. */
export function rowEase(progress: number): number {
  let lo = 0, hi = 1;
  for (let i = 0; i < 16; i++) {
    const t = (lo + hi) / 2, x = 3 * (1 - t) ** 2 * t * .4 + 3 * (1 - t) * t ** 2 * .2 + t ** 3;
    if (x < progress) lo = t; else hi = t;
  }
  const t = (lo + hi) / 2;
  return 3 * (1 - t) * t ** 2 + t ** 3;
}

/** One animation per scroller. New input retargets from the current offset. */
const scrolling = new WeakMap<HTMLElement, () => void>();
export function scrollLayout(element: HTMLElement, left: number, top: number, reduced: boolean, repeat = false): () => void {
  scrolling.get(element)?.();
  if (reduced) { element.scrollTo({left, top, behavior: 'instant'}); return () => {}; }
  const fromX = element.scrollLeft, fromY = element.scrollTop, started = performance.now();
  const snap = element.style.scrollSnapType; element.style.scrollSnapType = 'none';
  let frame = 0, cancelled = false, wheelTimer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    cancelled = true; cancelAnimationFrame(frame); element.style.scrollSnapType = snap;
    if (wheelTimer !== undefined) clearTimeout(wheelTimer);
    element.removeEventListener('pointerdown', interrupt); element.removeEventListener('wheel', interrupt);
    element.ownerDocument.removeEventListener('pointerup', cancel); element.ownerDocument.removeEventListener('pointercancel', cancel);
    if (scrolling.get(element) === cancel) scrolling.delete(element);
  };
  const interrupt = (event: Event) => {
    cancelled = true; cancelAnimationFrame(frame);
    // Restoring mandatory snapping on pointer-down would continue moving the row
    // underneath the held pointer. Let the user's gesture finish first.
    if (event.type === 'pointerdown') {
      if (wheelTimer !== undefined) clearTimeout(wheelTimer);
      element.removeEventListener('wheel', interrupt);
      element.ownerDocument.addEventListener('pointerup', cancel, {once: true});
      element.ownerDocument.addEventListener('pointercancel', cancel, {once: true});
    } else {
      if (wheelTimer !== undefined) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(cancel, motion.quick);
    }
  };
  scrolling.set(element, cancel);
  element.addEventListener('pointerdown', interrupt, {once: true, passive: true}); element.addEventListener('wheel', interrupt, {passive: true});
  const tick = (now: number) => {
    if (cancelled) return;
    const p = Math.min(1, (now - started) / (repeat ? motion.quick : motion.slow)), eased = repeat ? p : rowEase(p);
    element.scrollTo({left: fromX + (left - fromX) * eased, top: fromY + (top - fromY) * eased, behavior: 'instant'});
    if (p < 1) frame = requestAnimationFrame(tick); else cancel();
  };
  frame = requestAnimationFrame(tick);
  return cancel;
}

export function cancelLayoutScroll(element: HTMLElement) { scrolling.get(element)?.(); }
