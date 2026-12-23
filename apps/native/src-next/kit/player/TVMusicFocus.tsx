import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {findNodeHandle, View} from 'react-native';
import {useTVKeyEvent} from '../../platform/tv-keys';
import {createTVSeekRepeat} from '../../platform/tv-seek-repeat';
import {sameFence} from '../../../../../packages/player-core/src/identity';
import type {DockCommand, DockOccupant, DockProgressSource} from '../dock/types';
import {seekBounds, seekTo} from '../dock/model';
import {useLivePosition} from '../dock/live-position';
import {Focusable} from '../controls';
import {FocusRegion, type FocusRegionProps} from '../focus';
import {PlayerScrubBar} from './parts';
import {useTheme} from '../theme';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {useDestinationEntryFocus} from '../../screens/destinations/useEntryFocus';
import {registerBack} from '../navigation/back';

/** These regions only compose the TV screen. Touch keeps its existing views. */
export function MusicFocusRegion({children, ...props}: FocusRegionProps) {
  const theme = useTheme();
  return theme.isTV ? <FocusRegion {...props}>{children}</FocusRegion> : <View style={props.style}>{children}</View>;
}

function Entry({region, visible, child}: {region: string; visible: boolean; child: string}) {
  useDestinationEntryFocus({visible, intent: 'enter', revision: 0}, {regionId: region, childId: child});
  return null;
}

/** F-MUSIC-1: opening starts on Pause. Track changes never request focus again.
 * Back folds this occupant; its parent retains the original playback fence. */
export function TVMusicFocus({id, visible, covered = false, interactive = true, entry, onClose, children}: {id: string; visible: boolean; covered?: boolean; interactive?: boolean; entry: string; onClose: () => void; children: React.ReactNode}) {
  const theme = useTheme(), latest = useRef({visible, covered, onClose}); latest.current = {visible, covered, onClose};
  useLayoutEffect(() => {
    if (!theme.isTV) return;
    const releaseBack = registerBack(() => {
      if (!latest.current.visible || latest.current.covered) return false;
      latest.current.onClose(); return true;
    }, {scope: 'overlay'});
    return () => releaseBack();
  }, [theme.isTV]);
  if (!theme.isTV) return <>{children}</>;
  return <FocusRegion id={id} hold enabled={interactive} style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
    <Entry region={`${id}.transport`} child={entry} visible={visible && interactive}/>{children}
  </FocusRegion>;
}

/** F-MUSIC-15/16: the actual seek window is a D-pad stop between Pause and
 * Signal path. The adapter still validates every command's captured fence. */
export function TVMusicSeek({occupant, progressSource, onAction, enabled, testID}: {occupant: DockOccupant; progressSource?: DockProgressSource; onAction: (command: DockCommand) => void; enabled: boolean; testID: string}) {
  const {position, now} = useLivePosition(occupant, progressSource);
  const node = useRef<View>(null), live = useRef(false), focused = useRef(false);
  const [host, setHost] = useState<number>(), latest = useRef({occupant, onAction, enabled}); latest.current = {occupant, onAction, enabled};
  useLayoutEffect(() => {live.current = true; setHost(findNodeHandle(node.current) ?? undefined); return () => {live.current = false; focused.current = false;};}, []);
  const seekPosition = useRef<number | undefined>(undefined), seekFence = useRef(occupant.presentation.fence);
  if (!sameFence(seekFence.current, occupant.presentation.fence)) {seekFence.current = occupant.presentation.fence; seekPosition.current = undefined;}
  const adjust = (direction: -1 | 1, seconds?: number) => {
    const current = latest.current;
    if (!live.current || !current.enabled || !focused.current && seconds !== undefined) return false;
    const step = seconds ?? (direction < 0 ? current.occupant.presentation.skipBackSeconds : current.occupant.presentation.skipForwardSeconds ?? current.occupant.presentation.skipBackSeconds);
    if (!(step > 0) || !Number.isFinite(step)) return false;
    const before = seconds === undefined ? now() : seekPosition.current ?? now();
    const command = seekTo(current.occupant, before + direction * step);
    if (!command || command.positionSeconds === before) return false;
    if (seconds !== undefined) seekPosition.current = command.positionSeconds;
    current.onAction(command);
  };
  const adjustRef = useRef(adjust); adjustRef.current = adjust;
  const repeat = useMemo(() => createTVSeekRepeat((direction, seconds) => adjustRef.current(direction, seconds)), []);
  const fenceKey = JSON.stringify(occupant.presentation.fence);
  useLayoutEffect(() => {repeat.stop(); seekPosition.current = undefined; return () => repeat.stop();}, [enabled, fenceKey, repeat]);
  useEffect(() => {
    const releaseBack = registerBack(() => {
      repeat.stop(); seekPosition.current = undefined; return false;
    }, {scope: 'observer'});
    return () => releaseBack();
  }, [repeat]);
  useTVKeyEvent(event => {
    if (!enabled || !focused.current) {repeat.stop(); return;}
    if (event.key === 'menu') {repeat.stop(); seekPosition.current = undefined; return;}
    if (event.phase === 'press' && !event.repeat) seekPosition.current = undefined;
    repeat.handle(event);
    if (event.phase === 'long-end') seekPosition.current = undefined;
  });
  const bounds = seekBounds(occupant), span = bounds ? bounds.end - bounds.start : 0;
  const fraction = bounds && span > 0 ? Math.max(0, Math.min(1, (position - bounds.start) / span)) : 0;
  return <Focusable ref={node} focusId="seek" testID={testID} focusRadius={8} accessibilityRole="adjustable" accessibilityLabel={defaultI18n.t('player.position')}
    disabled={!enabled || !occupant.presentation.capabilities.seek || !(span > 0)}
    accessibilityValue={{min: bounds?.start ?? 0, max: bounds?.end ?? 0, now: bounds ? Math.max(bounds.start, Math.min(bounds.end, position)) : 0}}
    accessibilityActions={[{name: 'increment'}, {name: 'decrement'}]} onAccessibilityAction={event => {
      const direction = event.nativeEvent.actionName === 'increment' ? 1 : event.nativeEvent.actionName === 'decrement' ? -1 : undefined;
      if (direction) {repeat.stop(); seekPosition.current = undefined; adjust(direction);}
    }}
    {...(host ? {nextFocusLeft: host, nextFocusRight: host} : {})} onFocus={() => {focused.current = true;}} onBlur={() => {focused.current = false; repeat.stop(); seekPosition.current = undefined;}}
    style={{height: 28, justifyContent: 'center'}}>
    <PlayerScrubBar value={fraction} tone="white"/>
  </Focusable>;
}
