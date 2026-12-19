import React, {useCallback, useLayoutEffect, useRef, useState} from 'react';
import {Modal, Platform, View} from 'react-native';
import {createFocusRegistry, FocusProvider, holdTVPageModal, UncoveredWindow, type TVPageModalHold} from '../../kit/focus';
import {useNativeDismissal} from '../../kit/overlays/native-dismissal';
import {OverlayLayer, useOverlayLifecycle} from '../../kit/overlays/OverlayHost';
import {OVERLAY_PAINT_LIVE, OverlayPaintProvider} from '../../kit/overlays/OverlayPaintContext';
import {Layer} from '../../kit/shell/Layer';

/**
 * TV: the in-app Switch profile picker, its PIN page and the forgotten-PIN page, as one full-screen page `Modal` over the
 * shell, drawn the way the launch picker is: outside the shell's route layer. Inside the pushed route's layer a face
 * given focus could not be left on Android TV (no direction moved), and with no ask nothing took focus at all.
 * The platform keeps everything under the `Modal` from taking D-pad focus and the held page-modal signal keeps the
 * shell's layers from asking for it; the page itself is not covered (`UncoveredWindow`). Android TV's Back reaches the
 * `Modal`'s `onRequestClose` (the key listener never sees it): one step back each time, the PIN page to the picker and the
 * picker away. When it has gone, focus returns to where it was opened from, or, after a profile switch, the page under
 * it takes its own entry (DS-427).
 *
 * On Vega Kepler (`Platform.OS === 'kepler'`), nesting a native `<Modal>` (`RCTModalHostView`) inside the shell's
 * `CoveredLayer` route host leaves the modal blank over the route backdrop and drops native focus on teardown; Kepler
 * already isolates pushed routes in `routeLayer` with full backdrop, hidden rail, and `TVLayerStack` opener restoration,
 * so Kepler renders inline in the route layer without a nested `<Modal>`.
 */
export function TVProfileSwitchPage({leave, onBack, onGone, children}: {
  /** Set while the page is up: how the picker's last Back leaves (the platform's own dismissal, then `onGone`). */
  leave: React.MutableRefObject<(() => void) | undefined>;
  /** One step back (Back, the Menu key). */
  onBack: () => void;
  /** The page has gone: the route closes. */
  onGone: () => void;
  children: React.ReactNode;
}) {
  const inlineKepler = (Platform as {OS?: string} | undefined)?.OS === 'kepler';
  const dismissal = useNativeDismissal(onGone), hold = useRef<TVPageModalHold>(undefined);
  useLayoutEffect(() => {
    if (inlineKepler) return;
    const lease = holdTVPageModal();
    hold.current = lease;
    return lease.release;
  }, [inlineKepler]);
  useLayoutEffect(() => {
    leave.current = inlineKepler ? onGone : dismissal.close;
    return () => {leave.current = undefined;};
  }, [inlineKepler, leave, onGone, dismissal.close]);
  const pageCurrent = useCallback(() => hold.current?.pageCurrent() ?? true, []);
  // Its own window, so its own focus registry: the shell's keeps the opener retained until the page has gone, and the
  // PIN pad waits for its first key while any focus is retained in its registry.
  const [registry] = useState(createFocusRegistry);
  if (inlineKepler) {
    return <OverlayPaintProvider mode={OVERLAY_PAINT_LIVE}>
      <UncoveredWindow>
        <FocusProvider registry={registry}><View style={{flex: 1}}>{children}</View></FocusProvider>
      </UncoveredWindow>
    </OverlayPaintProvider>;
  }
  return <Modal visible={dismissal.visible} transparent={false} animationType="none" onRequestClose={onBack} onDismiss={dismissal.onDismiss}>
    <OverlayPaintProvider mode={OVERLAY_PAINT_LIVE} returnCurrent={pageCurrent}>
      <Layer><UncoveredWindow><TVProfileSwitchLifecycle onBack={onBack}><FocusProvider registry={registry}>{children}</FocusProvider></TVProfileSwitchLifecycle></UncoveredWindow></Layer>
    </OverlayPaintProvider>
  </Modal>;
}
/** The opener's capture and return, and the Menu key on tvOS. The picker and the PIN page take their own starting focus. */
function TVProfileSwitchLifecycle({onBack, children}: {onBack: () => void; children: React.ReactNode}) {
  const layer = useOverlayLifecycle(true, true, onBack);
  return <OverlayLayer.Provider value={layer}><View style={{flex: 1}}>{children}</View></OverlayLayer.Provider>;
}
