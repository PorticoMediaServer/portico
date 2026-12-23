import React, {createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Platform, StyleSheet, View, type GestureResponderEvent} from 'react-native';
import {registerOverlayKeys} from '../../platform/overlay-keys';
import {captureTVMenuKey} from '../../platform/tv-menu';
import {OverlayPaintProvider, useOverlayPaintMode, useOverlayPaintReturnCurrent} from './OverlayPaintContext';
import {useTheme} from '../theme';
import {FocusProvider, requestNativeFocus, useLayerCovered, useOptionalFocusRegistry} from '../focus';
import {containsPoint, type Rect} from './geometry';
import {createOverlayStack} from './overlay-stack';
import type {FocusRef, FocusTarget, OverlayReason} from './types';
import {registerBack} from '../navigation/back';
import {noteTouch} from '../controls/touch-focus';

type Entry = {id: string; node: React.ReactNode; rect?: Rect; outside?: () => void};
type Portal = {put: (entry: Entry) => void; remove: (id: string) => void; frame: Rect};
const HostContext = createContext<Portal | null>(null);

/** Place inside the shell's providers and ThemeProvider. In-window surfaces never open a native modal. */
export function OverlaysProvider({children}: {children: React.ReactNode}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const root = useRef<View>(null);
  const [frame, setFrame] = useState<Rect>({x: 0, y: 0, width: 0, height: 0});
  const measure = () => root.current?.measureInWindow((x, y, width, height) => setFrame(current => current.x === x && current.y === y && current.width === width && current.height === height ? current : {x, y, width, height}));
  const latest = useRef(entries);
  latest.current = entries;
  const put = useCallback((entry: Entry) => setEntries(current => {
    const index = current.findIndex(value => value.id === entry.id);
    if (index < 0) return [...current, entry];
    return current.map((value, at) => at === index ? entry : value);
  }), []);
  const remove = useCallback((id: string) => setEntries(current => current.filter(entry => entry.id !== id)), []);
  const portal = useMemo(() => ({put, remove, frame}), [put, remove, frame]);
  const {layers} = useTheme();
  const outside = useCallback((event: GestureResponderEvent) => {
    const top = latest.current[latest.current.length - 1];
    if (top?.outside && top.rect && !containsPoint(top.rect, event.nativeEvent.pageX, event.nativeEvent.pageY)) top.outside();
    return false;
  }, []);
  return <FocusProvider><HostContext.Provider value={portal}><View ref={root} onLayout={measure} style={styles.root} onStartShouldSetResponderCapture={outside}>
    {children}
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {zIndex: layers.menu}]}>
      {entries.map(entry => <React.Fragment key={entry.id}>{entry.node}</React.Fragment>)}
    </View>
  </View></HostContext.Provider></FocusProvider>;
}
export function OverlayPortal({children, rect, onOutsidePress}: {children: React.ReactNode; rect?: Rect; onOutsidePress?: () => void}) {
  const host = useContext(HostContext), paint = useOverlayPaintMode(), returnCurrent = useOverlayPaintReturnCurrent();
  const id = useId();
  useLayoutEffect(() => {
    if (host) host.put({id, node: <OverlayPaintProvider mode={paint} returnCurrent={returnCurrent}>{children}</OverlayPaintProvider>, rect, outside: paint.interactive ? onOutsidePress : undefined});
  }, [host, id, children, rect, onOutsidePress, paint, returnCurrent]);
  useLayoutEffect(() => () => host?.remove(id), [host, id]);
  // Inline placement also supports a caller already mounting its surface at the shell root.
  return host ? null : <>{children}</>;
}

export function useOverlayFrame(): Rect {
  return useContext(HostContext)?.frame ?? {x: 0, y: 0, width: 0, height: 0};
}

/** The Android line: focus an overlay hands over (its first row or Cancel on open, the opener on close) is placed, not
 * aimed at, so a phone or tablet draws no ring for it, as for focus a touch hands over. A key moving focus afterwards
 * draws it. TV always draws it. */
export function focusTarget(target: FocusTarget | null | undefined) {
  if (!(Platform as typeof Platform | undefined)?.isTV) noteTouch();
  requestNativeFocus(target);
}

const stack = createOverlayStack();
/** The open overlay a control sits in (its stack id); undefined on the page. */
export const OverlayLayer = createContext<object | undefined>(undefined);
const noopOverlaySubscribe = () => () => {};
const undefinedLayer = () => undefined;
/** On TV: whether this control is in the top layer: inside the topmost open overlay, or on the page while none is open.
 * Only the top layer draws a focus ring. An Android TV sheet is its own window, and the view focused in the window under
 * it is never blurred (a card the page started on, or the opener), so without this two rings showed.
 * Non-TV callers pass `enabled = false` to avoid subscribing every mounted card/button to overlay open/close events. */
export function useInTopLayer(enabled = true): boolean {
  const layer = useContext(OverlayLayer);
  const top = useSyncExternalStore(enabled ? stack.subscribe : noopOverlaySubscribe, enabled ? stack.top : undefinedLayer, undefinedLayer);
  return !enabled || top === layer;
}
let keyUsers = 0;
let unregisterKeys: (() => void) | undefined;
function retainOverlayKeys(): () => void {
  if (keyUsers++ === 0) unregisterKeys = registerOverlayKeys(dispatchOverlayKey);
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    if (--keyUsers === 0) {unregisterKeys?.(); unregisterKeys = undefined;}
  };
}
/** Whether a menu, sheet or dialog is open over the page. On tvOS a native `Modal` leaves focus (and so no blur) on the
 * control that opened it, so a page cannot learn this from its own focus. */
export function useOverlayOpen(): boolean {return useSyncExternalStore(stack.subscribe, stack.isOpen, () => false);}
/** Root's physical keyboard bridge can forward keys without making a non-modal surface modal. */
export function dispatchOverlayKey(key: 'escape' | 'tab' | 'menu', _shift = false): boolean {
  if (key === 'escape' || key === 'menu') return stack.dismiss(key === 'menu' ? 'back' : 'escape');
  // Native windows own Tab and Shift-Tab traversal, including modal containment.
  return false;
}
export function useOverlayLifecycle(open: boolean, modal: boolean, dismiss: (reason: OverlayReason) => void, initialFocusRef?: FocusRef, returnFocusRef?: FocusRef, focusDelay = 0, regionId?: string, restoreFocus = true) {
  const registry = useOptionalFocusRegistry(), paint = useOverlayPaintMode(), layer = useRef({}).current;
  const returnCurrent = useOverlayPaintReturnCurrent(), returnPermit = useRef(returnCurrent);
  returnPermit.current = returnCurrent;
  open = open && paint.visible;
  restoreFocus = restoreFocus && paint.visible && (paint.interactive || paint.root);
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const interactiveRef = useRef(paint.interactive);
  interactiveRef.current = paint.interactive;
  const initial = useRef(initialFocusRef);
  initial.current = initialFocusRef;
  const restore = useRef(returnFocusRef);
  restore.current = returnFocusRef;
  // A caller with a source-bound opener can own restoration after its own proof.
  const restoring = useRef(restoreFocus);
  restoring.current = restoreFocus;
  const delay = useRef(focusDelay);
  delay.current = focusDelay;
  // TV: the overlay belongs to the layer it was opened from. When a route or the player covers that layer (Watch live
  // from a programme panel), the overlay closes and gives no focus back into the covered layer: the screen on top takes it.
  const insideCovered = useLayerCovered(), layerCovered = (Platform as typeof Platform | undefined)?.isTV === true && insideCovered;
  const coveredRef = useRef(layerCovered);
  coveredRef.current = layerCovered;
  useLayoutEffect(() => {if (open && layerCovered) dismissRef.current('covered');}, [open, layerCovered]);
  useLayoutEffect(() => {
    if (!open) return;
    const opener = registry?.capture(), openerHost = opener && registry?.child?.(opener);
    const releaseReturn = regionId && restoring.current ? registry?.registerReturn(regionId, opener) : undefined;
    const releaseOpener = opener && restoring.current ? registry?.retain(opener) : undefined;
    const registration = layer;
    const remove = stack.register(registration, reason => dismissRef.current(reason), () => interactiveRef.current);
    const releaseKeys = retainOverlayKeys();
    const releaseMenu = captureTVMenuKey();
    // TV: an overlay opened without an initial target (a library Sort or Card size popover) enters its own region;
    // otherwise the remote's focus stayed on the opener and Down walked into the page behind.
    const timer = setTimeout(() => {
      if (!stack.isTop(registration)) return;
      const target = initial.current?.current;
      // A start already placed inside it (a picker's current choice) stays.
      if (target) focusTarget(target); else if (regionId && (Platform as typeof Platform | undefined)?.isTV && registry?.capture()?.regionId !== regionId) registry?.focusRegion(regionId);
    }, delay.current);
    // Allow Back dismissal whenever the overlay is open and topmost, even while a TV panel slide-in
    // is still animating, so Back always closes Audio/Subtitles/Quality panels immediately.
    const releaseBack = registerBack(() => {
      if (!stack.isTop(registration)) return false;
      dismissRef.current('back');
      return true;
    }, {scope: 'overlay', active: () => stack.isTop(registration)});
    return () => {
      clearTimeout(timer);
      releaseBack();
      const wasTop = remove();
      releaseKeys();
      releaseMenu();
      releaseReturn?.();
      let originalCurrent = !returnPermit.current;
      try {if (returnPermit.current) originalCurrent = returnPermit.current();} catch {originalCurrent = false;}
      // Dispatch focus restoration before releasing the opener's region retention so an
      // `entryPolicy="entry"` region (like TV Settings rows) does not re-arm its top-row guide
      // ahead of the restored triggering row.
      const target = restore.current?.current;
      const shouldRestore = wasTop && restoring.current && originalCurrent && !coveredRef.current;
      if (shouldRestore) {
        if (target) focusTarget(target);
        else registry?.restore(opener);
      }
      const os = (Platform as typeof Platform | undefined)?.OS as string | undefined;
      const isTV = (Platform as typeof Platform | undefined)?.isTV === true;
      if (shouldRestore && isTV && os === 'android' && registry && opener) {
        // The overlay was its own window and the opener stayed the focused view of the one under it, so the request above
        // changes nothing natively and no focus event reports it. Record it, or the registry is left naming nothing and
        // cannot recover focus if the opener is the next thing removed (Remove from Continue Watching).
        const at = opener.entityId === undefined ? opener : registry.entityAddress?.(opener.regionId, opener.entityId);
        const host = at && registry.child?.(at);
        if (at && host && host === openerHost && (!target || target === host) && registry.config?.(at.regionId)?.enabled !== false) {
          registry.didFocus({regionId: at.regionId, childId: at.childId});
        }
      }
      const readFocus = () => registry?.attachedFocus ? registry.attachedFocus() : registry?.capture();
      const afterRestore = readFocus();
      releaseOpener?.();
      // On tvOS and Vega Kepler, native Modal dismissal can drop or drift focus after
      // RCTModalHostView teardown; confirm opener focus if it did not land. Kepler Modal surface
      // teardown (~180 ms) outlives two animation frames, so Kepler uses bounded timer retries.
      if (shouldRestore && isTV) {
        const onOpener = (focused: ReturnType<typeof readFocus>) => opener
          ? !!focused && focused.regionId === opener.regionId && focused.childId === opener.childId
          : !!focused;
        // Between two checks focus can reach the opener and the viewer can move on; a check that only read where focus is
        // now would pull it back. So each native move after the close is noted: the opener reached once ends the retries,
        // and so does a second move elsewhere (the first may be the platform dropping focus as the window goes).
        let done = false, epoch = registry?.focusEpoch?.(), strayed: ReturnType<typeof readFocus>;
        const offMoves = os === 'kepler' && registry?.focusEpoch ? registry.subscribe(() => {
          const next = registry.focusEpoch();
          if (next === epoch) return;
          epoch = next;
          const focused = readFocus();
          if (!focused) return;
          if (onOpener(focused) || strayed && (focused.regionId !== strayed.regionId || focused.childId !== strayed.childId)) done = true;
          strayed = focused;
        }) : undefined;
        const tryRestore = () => {
          if (done || stack.isOpen() || coveredRef.current) return true;
          let stillCurrent = !returnPermit.current;
          try {if (returnPermit.current) stillCurrent = returnPermit.current();} catch {stillCurrent = false;}
          if (!stillCurrent) return true;
          const focusedNow = readFocus();
          const landed = onOpener(focusedNow);
          const movedElsewhere = os === 'kepler' && !!afterRestore && !!focusedNow
            && (focusedNow.regionId !== afterRestore.regionId || focusedNow.childId !== afterRestore.childId);
          if (landed || movedElsewhere) return true;
          if (target) focusTarget(target);
          else registry?.restore(opener);
          return false;
        };
        if (os === 'kepler') {
          const delays = [32, 120, 260, 480];
          const step = (index: number) => {
            if (index >= delays.length) {offMoves?.(); return;}
            const retryTimer = setTimeout(() => {
              if (tryRestore()) offMoves?.(); else step(index + 1);
            }, delays[index]!);
            (retryTimer as {unref?: () => void}).unref?.();
          };
          step(0);
        } else if (os === 'ios' && typeof requestAnimationFrame === 'function') {
          const confirm = (remaining: number) => {
            requestAnimationFrame(() => {
              if (!tryRestore() && remaining > 0) confirm(remaining - 1);
            });
          };
          confirm(2);
        }
      }
    };
  }, [open, modal, registry, regionId, layer]);
  // The overlay's layer id, for its `FocusBoundary` (only the top layer draws a ring); none while it is not open.
  return open ? layer : undefined;
}
const styles = StyleSheet.create({root: {flex: 1}});
