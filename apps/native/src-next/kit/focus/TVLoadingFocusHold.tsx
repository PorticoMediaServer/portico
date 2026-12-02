import React, {useRef} from 'react';
import {Pressable} from 'react-native';
import {useTheme} from '../theme';
import {useCovered} from './CoveredLayer';
import {FocusRegion, useFocusTarget} from './FocusRegion';

let loadingHoldSeq = 0;

/** Invisible TV focus-holding anchor mounted inside a pushed page while async content is hydrating.
 * Holds native focus inside the active route layer so UIKit cannot fall back to the top-left rail
 * item (e.g. Search) when the previous screen's focused card unmounts/covers, then unmounts as soon
 * as real controls arrive so StartFocusScope / preferredFocus hands focus directly to the primary CTA. */
export function TVLoadingFocusHold({id, testID}: {id: string; testID?: string}) {
  const {isTV} = useTheme();
  const covered = useCovered();
  const seq = useRef<number | undefined>(undefined);
  if (seq.current === undefined) seq.current = ++loadingHoldSeq;
  if (!isTV || covered) return null;
  const regionId = `${id}.${seq.current}`;
  return <FocusRegion id={regionId} entry="loading-hold" hold loadingHold
    style={{position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0.01}}>
    <LoadingHoldStop testID={testID ?? `${id}.hold`} covered={covered}/>
  </FocusRegion>;
}

function LoadingHoldStop({testID, covered}: {testID: string; covered: boolean}) {
  const {waiting: _waiting, ...binding} = useFocusTarget({focusId: 'loading-hold', testID, preferred: true, preferredBlocked: covered});
  return <Pressable {...binding} focusable={!covered} accessible={false} importantForAccessibility="no-hide-descendants"
    style={{width: 1, height: 1}}/>;
}
