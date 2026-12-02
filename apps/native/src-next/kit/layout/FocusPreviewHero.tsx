import React, {useCallback} from 'react';
import {View} from 'react-native';
import {heroSpec} from '@portico/design';
import {HeroSurface, type HeroProps} from './Hero';
import {usePreviewDebounce} from './PreviewDebounce';
import type {HeroCandidate} from './types';

export type FocusPreviewHeroProps<T extends HeroCandidate> = Omit<HeroProps<T>, 'candidates' | 'activeIndex' | 'onIndexChange' | 'heroFocused' | 'renderActions'> & {
  focusedEntry?: T;
  repeating?: boolean;
  debounceMs?: number;
  onPreviewError?: (error: unknown, entry: T) => void;
  renderHint: (entry: T) => React.ReactNode;
};

/** A bounded focused record supplied by the consumer; no library read or Home composition. */
export function FocusPreviewHero<T extends HeroCandidate>({focusedEntry, repeating = false, debounceMs = 250, height, style, testID, renderHint, onPreviewError, ...props}: FocusPreviewHeroProps<T>) {
  const onReady = props.onArtworkReady;
  const ready = useCallback((entry: T) => {
    onReady?.(entry);
  }, [onReady]);
  // Stage the initial entry immediately so the TV hero never waits 250 ms blank on mount;
  // subsequent D-pad focus changes still dwell for debounceMs and pause during key repeat.
  const settled = usePreviewDebounce(focusedEntry, repeating, debounceMs);
  const staged = focusedEntry && settled?.id === focusedEntry.id ? focusedEntry : settled;
  // Transparent over the layer's ambient backdrop: painting an opaque ink box at the hero's height left a hard seam at y = 900.
  return <View testID={testID} style={[{height: height ?? heroSpec.homeHeight.tv, position: 'relative'}, style]}>
    <HeroSurface {...props} onArtworkReady={ready} entry={staged} variant="tv" copyTop={props.copyTop ?? heroSpec.tvHome.previewCopyTop} renderActions={renderHint} fade="slow" onArtworkError={onPreviewError} />
  </View>;
}
