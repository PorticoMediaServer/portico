import type {WebPlaybackRuntimeSnapshot, WebPlaybackStarting} from '../../platform/playback/types';
import type {WatchBindings} from './types';
import type {WatchPlaybackContext} from './play-on-binding';
import {WatchCapacityWait} from './CapacityWait';
import {WatchStartFailure, WatchStartTimedOut} from './StartFailure';
import {StartingPlayer} from './StartingPlayer';
import {StartPreparationNotice} from './StartPreparationNotice';

export function WatchStartStates({binding, snapshot, context, playerStart, showStarting, preparation}: Readonly<{
  binding?: WatchBindings;
  snapshot: WebPlaybackRuntimeSnapshot;
  context?: WatchPlaybackContext;
  playerStart?: WebPlaybackStarting;
  showStarting: boolean;
  preparation?: WebPlaybackRuntimeSnapshot['playback']['preparation'];
}>) {
  return <>
    {snapshot.capacityWait && <WatchCapacityWait wait={snapshot.capacityWait} />}
    {preparation && <StartPreparationNotice preparation={preparation} />}
    {binding && playerStart && showStarting && <StartingPlayer starting={playerStart} artwork={binding.artwork} environment={binding.environment} />}
    {binding && snapshot.startTimedOut && <WatchStartTimedOut timedOut={snapshot.startTimedOut} reportError={binding.reportError} />}
    {binding && snapshot.startFailure && <WatchStartFailure failure={snapshot.startFailure} authority={snapshot.authority} context={context} reportError={binding.reportError} />}
  </>;
}
