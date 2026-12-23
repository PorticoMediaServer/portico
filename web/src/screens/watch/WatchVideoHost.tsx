import {memo, useMemo, type ComponentProps} from 'react';
import type {WebPlaybackRuntimeSnapshot, WebShellPlaybackRuntime} from '../../platform/playback';
import {useLivePlayback} from '../../platform/playback/use-playback';
import {WatchScreen} from './WatchScreen';
import {WatchSkipPrompt} from './SkipPrompt';
import {WatchUndoPrompt} from './UndoPrompt';
import {WatchMetadataPrompt} from './MetadataPrompt';
import {WatchUpNextPrompt} from './UpNextPrompt';
import {WatchStillWatchingPrompt} from './StillWatchingPrompt';
import type {WatchSurfaces} from './types';

export type WatchVideoHostProps = Omit<ComponentProps<typeof WatchScreen>, 'snapshot'> & {
  runtime: WebShellPlaybackRuntime | undefined;
  fallback: WebPlaybackRuntimeSnapshot;
  active: boolean;
  policy?: Parameters<typeof WatchSkipPrompt>[0]['binding'] & Parameters<typeof WatchUpNextPrompt>[0]['binding'] & Parameters<typeof WatchStillWatchingPrompt>[0]['binding'];
  controlsVisible: boolean;
  promptLayout: 'desktop' | 'tablet' | 'phone';
};

/** Tick-isolated video player + prompts: lazy-loaded on first video playback and subscribes to 2-4 Hz ticks only while active. */
export const WatchVideoHost = memo(function WatchVideoHost({runtime, fallback, active, policy, controlsVisible, promptLayout, surfaces, ...props}: WatchVideoHostProps) {
  const live = useLivePlayback(runtime, fallback, active);
  const {binding, expanded} = props;
  const surfacesWithPrompts: WatchSurfaces = useMemo(() => {
    const prompts = active && policy ? <>{surfaces?.prompts}<WatchSkipPrompt binding={policy} snapshot={live} expanded={expanded} controlsVisible={controlsVisible} layout={promptLayout} />
      <WatchUndoPrompt binding={policy} snapshot={live} expanded={expanded} controlsVisible={controlsVisible} layout={promptLayout} />
      {runtime && <WatchMetadataPrompt runtime={runtime} snapshot={live} expanded={expanded} controlsVisible={controlsVisible} layout={promptLayout} />}
      <WatchUpNextPrompt binding={policy} snapshot={live} expanded={expanded} controlsVisible={controlsVisible} layout={promptLayout} artwork={binding.artwork} environment={binding.environment} />
      <WatchStillWatchingPrompt binding={policy} snapshot={live} expanded={expanded} layout={promptLayout} environment={binding.environment} /></> : surfaces?.prompts;
    return {...surfaces, available: surfaces?.available ?? [], render: surfaces?.render ?? (() => null), prompts};
  }, [active, policy, surfaces, live, expanded, controlsVisible, promptLayout, runtime, binding]);
  return <WatchScreen {...props} snapshot={live} surfaces={surfacesWithPrompts} />;
});
