import React, {useMemo, useState, type ReactNode} from 'react';
import {findNodeHandle, TVFocusGuideView, type View} from 'react-native';
import {tvAccountSpec} from '@portico/design';

/** The button a TV account page's Down key leads to while it can be pressed. A field is much wider than the buttons under
 * it, so by position Down finds the wrong one, or nothing at all on Fire TV. A TV takes direction two ways and both are
 * given: the field's own Down (`nextFocusDown`) and the guide round the buttons (`aim`). */
export function useAimedButton(ready: boolean) {
  const [host, setHost] = useState<View | null>(null);
  const nextFocusDown = useMemo(() => host && ready ? findNodeHandle(host) ?? undefined : undefined, [host, ready]);
  const aim = useMemo(() => host && ready ? [host] : [], [host, ready]);
  return {ref: setHost, nextFocusDown, aim};
}

/** A TV account page's buttons in their row, taking focus from any direction on the button the page aims at. */
export function AimedActions({aim, children}: {aim: View[]; children: ReactNode}) {
  return <TVFocusGuideView autoFocus destinations={aim} style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: tvAccountSpec.actionGap}}>{children}</TVFocusGuideView>;
}
