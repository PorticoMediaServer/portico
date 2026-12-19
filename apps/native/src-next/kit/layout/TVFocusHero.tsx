import React, {useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {Text, View, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import Svg, {Defs, LinearGradient, Rect, Stop} from 'react-native-svg';
import {heroSpec} from '@portico/design';
import {textLines, useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {HeroMetadata} from './Hero';
import {HeroTitleLogo} from './HeroTitleLogo';
import {Lockup} from './Lockup';
import {createArtworkReadiness} from './model';
import {usePreviewDebounce} from './PreviewDebounce';
import type {ArtworkRenderContext, HeroCandidate} from './types';

export type TVFocusHeroStage = 'home' | 'discover';

/** Fixed-height Focus-Stage Hero geometry on the 1920x1080 TV canvas.
 *  - Home: 376px hero (~34.8%) + 704px clipped rows viewport (~65.2%).
 *  - Library Discover: ~128px pinned LibraryHeader + 272px hero = 400px top chrome + 680px clipped rows viewport.
 *  Both keep a strictly fixed height with bottom-anchored copy so 1-line/2-line titles, clearlogos, and absent synopses
 *  never cause vertical layout shift or leave dead space above the first row. */
export const tvFocusHeroSpec = {
  home: {
    height: 376,
    copyTop: 36,
    titleSize: 64,
    titleLineRatio: 1.06,
    titleGap: 14,
    eyebrowGap: 8,
    factsGap: 12,
    synopsisSize: 22,
    synopsisLineHeight: 30,
    synopsisGap: 18,
    copyWidth: 920,
    synopsisMaxWidth: 800,
  },
  discover: {
    height: 272,
    copyTop: 8,
    titleSize: 52,
    titleLineRatio: 1.06,
    titleGap: 10,
    eyebrowGap: 6,
    factsGap: 10,
    synopsisSize: 21,
    synopsisLineHeight: 28,
    synopsisGap: 14,
    copyWidth: 920,
    synopsisMaxWidth: 800,
  },
  backdropHeight: heroSpec.tvHome.artwork,
  topScrimHeight: 180,
  rowsTopBleed: 24,
  rowsBottomClear: 240,
} as const;

export type TVFocusHeroStateOptions<T extends HeroCandidate> = Readonly<{
  focusedEntry?: T;
  fallbackEntry?: T;
  repeating?: boolean;
  debounceMs?: number;
  /** Changing this key (e.g. switching libraries) resets the retained last-focused media item immediately. */
  resetKey?: string;
}>;

/** Keeps the last-focused media item intact when focus moves onto non-media chrome (Customize Home, header/tabs, rail)
 *  and debounces rapid D-pad navigation without a blank first frame. */
export function useTVFocusHero<T extends HeroCandidate>({
  focusedEntry,
  fallbackEntry,
  repeating = false,
  debounceMs = 250,
  resetKey,
}: TVFocusHeroStateOptions<T>): T | undefined {
  const retained = useRef<{resetKey?: string; entry: T} | undefined>(undefined);
  if (retained.current && retained.current.resetKey !== resetKey) retained.current = undefined;
  if (focusedEntry) retained.current = {resetKey, entry: focusedEntry};
  const effective = focusedEntry ?? retained.current?.entry ?? fallbackEntry;
  const settled = usePreviewDebounce(effective, repeating, debounceMs);
  const settledKey = useRef<{resetKey?: string; id?: string}>({resetKey, id: settled?.id});
  if (settledKey.current.resetKey !== resetKey) {
    settledKey.current = {resetKey, id: effective?.id};
    return effective;
  }
  if (!effective) return undefined;
  if (settled && settled.id === effective.id) return effective;
  return settled ?? effective;
}

type StagedLayer<T> = Readonly<{entry: T; generation: number}>;

function BackdropLayer<T extends HeroCandidate>({
  layer,
  shown,
  pending,
  visible,
  reducedMotion,
  ready,
  failed,
  departed,
  renderArtwork,
}: {
  layer: StagedLayer<T>;
  shown: boolean;
  pending: boolean;
  visible: boolean;
  reducedMotion?: boolean;
  ready: (generation: number) => void;
  failed: (generation: number, error?: unknown) => void;
  departed: (generation: number) => void;
  renderArtwork: (entry: T, context: ArtworkRenderContext) => ReactNode;
}) {
  const motion = useMotion();
  const opacity = useSharedValue(shown ? 1 : 0);
  const reduced = motion.reduce || !!reducedMotion;
  const {generation} = layer;
  const onReady = useCallback(() => ready(generation), [generation, ready]);
  const onError = useCallback((error?: unknown) => failed(generation, error), [failed, generation]);
  const onDeparted = useCallback(() => departed(generation), [departed, generation]);
  useEffect(() => {
    opacity.value = withTiming(
      shown ? 1 : 0,
      {...motion.timing('slow'), ...(reduced ? {duration: heroSpec.rotation.reducedMs} : {})},
      finished => {
        if (finished && !shown && !pending) runOnJS(onDeparted)();
      },
    );
    return () => cancelAnimation(opacity);
  }, [motion, onDeparted, opacity, pending, reduced, shown]);
  const layerStyle = useAnimatedStyle(() => ({opacity: opacity.value}));
  const foregroundStyle = useAnimatedStyle<ViewStyle>(() => ({}));
  return (
    <Animated.View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, layerStyle]}>
      {renderArtwork(layer.entry, {onReady, onError, visible, active: shown, foregroundStyle})}
    </Animated.View>
  );
}

function TopHeaderScrim() {
  const {colors} = useTheme(), id = useId();
  return (
    <Svg pointerEvents="none" accessible={false} width="100%" height={tvFocusHeroSpec.topScrimHeight}
      style={{position: 'absolute', top: 0, left: 0, right: 0}}>
      <Defs>
        <LinearGradient id={id} x1="0" y1="0" x2="0" y2="100%">
          <Stop offset="0" stopColor={colors.ink} stopOpacity={0.76}/>
          <Stop offset="0.55" stopColor={colors.ink} stopOpacity={0.32}/>
          <Stop offset="1" stopColor={colors.ink} stopOpacity={0}/>
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" fill={`url(#${id})`}/>
    </Svg>
  );
}

export type TVFocusHeroBackdropProps<T extends HeroCandidate> = Readonly<{
  entry?: T;
  visible?: boolean;
  reducedMotion?: boolean;
  /** Subtle top scrim for screens with a pinned header/tab bar over the Layer 0 backdrop (Library Discover). */
  topScrim?: boolean;
  height?: number;
  renderArtwork: (entry: T, context: ArtworkRenderContext) => ReactNode;
  onArtworkReady?: (entry: T) => void;
  onArtworkError?: (error: unknown, entry: T) => void;
  testID?: string;
}>;

/** Layer 0 full-bleed smooth-crossfading ambient backdrop, spanning edge-to-edge behind the left rail, header, hero copy, and upper rows. */
export function TVFocusHeroBackdrop<T extends HeroCandidate>({
  entry,
  visible = true,
  reducedMotion = false,
  topScrim = false,
  height = tvFocusHeroSpec.backdropHeight,
  renderArtwork,
  onArtworkReady,
  onArtworkError,
  testID,
}: TVFocusHeroBackdropProps<T>) {
  const [layers, setLayers] = useState<readonly StagedLayer<T>[]>([]), [shown, setShown] = useState<number>();
  const layersRef = useRef(layers), shownRef = useRef(shown), target = useRef<number | undefined>(undefined), generation = useRef(0);
  const onReadyRef = useRef(onArtworkReady), onErrorRef = useRef(onArtworkError);
  onReadyRef.current = onArtworkReady;
  onErrorRef.current = onArtworkError;
  layersRef.current = layers;
  shownRef.current = shown;
  const [gate] = useState(() => createArtworkReadiness<number>(setShown, (failedGeneration, error) => {
    const failedLayer = layersRef.current.find(layer => layer.generation === failedGeneration);
    if (failedGeneration !== shownRef.current) setLayers(current => current.filter(layer => layer.generation !== failedGeneration));
    if (failedLayer) onErrorRef.current?.(error, failedLayer.entry);
  }));
  useEffect(() => {
    if (!entry) {target.current = undefined; setLayers([]); setShown(undefined); gate.clear(); return;}
    const currentTarget = layersRef.current.find(layer => layer.generation === target.current);
    if (currentTarget?.entry.id === entry.id) {
      if (currentTarget.entry !== entry) setLayers(current => current.map(layer => layer.generation === currentTarget.generation ? {...layer, entry} : layer));
      return;
    }
    const currentShown = layersRef.current.find(layer => layer.generation === shownRef.current);
    if (currentShown?.entry.id === entry.id) {
      target.current = currentShown.generation; gate.stage(currentShown.generation);
      setLayers([{...currentShown, entry}]); return;
    }
    const incoming = {entry, generation: ++generation.current};
    target.current = incoming.generation; gate.stage(incoming.generation);
    setLayers(currentShown ? [currentShown, incoming] : [incoming]);
  }, [entry, gate]);
  useEffect(() => () => {target.current = undefined; gate.clear();}, [gate]);
  const ready = useCallback((layerGeneration: number) => {
    if (target.current !== layerGeneration || !gate.ready(layerGeneration)) return;
    const layer = layersRef.current.find(candidate => candidate.generation === layerGeneration);
    if (layer) onReadyRef.current?.(layer.entry);
  }, [gate]);
  const failed = useCallback((layerGeneration: number, error: unknown) => {
    if (target.current === layerGeneration) gate.error(layerGeneration, error);
  }, [gate]);
  const departed = useCallback((layerGeneration: number) => {
    if (target.current === layerGeneration || shownRef.current === layerGeneration) return;
    setLayers(current => current.filter(layer => layer.generation !== layerGeneration));
  }, []);
  return (
    <View testID={testID} pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{position: 'absolute', top: 0, left: 0, right: 0, height}}>
      {layers.map(layer => (
        <BackdropLayer key={`${layer.entry.id}:${layer.generation}`} layer={layer} renderArtwork={renderArtwork}
          visible={visible} reducedMotion={reducedMotion} shown={shown === layer.generation}
          pending={target.current === layer.generation && shown !== layer.generation}
          ready={ready} failed={failed} departed={departed}/>
      ))}
      {topScrim ? <TopHeaderScrim/> : null}
    </View>
  );
}

export type TVFocusHeroProps<T extends HeroCandidate> = Readonly<{
  entry?: T;
  stage?: TVFocusHeroStage;
  height?: number;
  reducedMotion?: boolean;
  renderReason?: (entry: T) => ReactNode;
  renderMetadata?: (entry: T) => ReactNode;
  renderHint?: (entry: T) => ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}>;

/** Fixed-height pinned Focus-Stage Hero for TV Home and TV Library Discover.
 *  Clamps title to 2 lines and overview to 2 lines cleanly with zero vertical layout shift. */
export function TVFocusHero<T extends HeroCandidate>({
  entry,
  stage = 'home',
  height,
  reducedMotion = false,
  renderReason,
  renderMetadata,
  renderHint,
  style,
  testID,
}: TVFocusHeroProps<T>) {
  const theme = useTheme(), motion = useMotion();
  const spec = tvFocusHeroSpec[stage];
  const stageHeight = height ?? spec.height;
  const reduced = motion.reduce || reducedMotion;
  const opacity = useSharedValue(1);
  const previousId = useRef<string | undefined>(entry?.id);
  useLayoutEffect(() => {
    if (!entry) return;
    if (previousId.current === entry.id) return;
    previousId.current = entry.id;
    opacity.value = 0;
    opacity.value = withTiming(1, {...motion.timing('standard'), duration: reduced ? heroSpec.rotation.reducedMs : theme.motion.standard});
    return () => cancelAnimation(opacity);
  }, [entry, motion, opacity, reduced, theme.motion.standard]);
  const copyFade = useAnimatedStyle(() => ({opacity: opacity.value}));
  const reason = entry ? (renderReason ? renderReason(entry) : entry.reason ? (
    <Text {...textLines(1)} style={[theme.type.eyebrow, {includeFontPadding: false, color: theme.colors.accentStrong}]}>
      {entry.reason}
    </Text>
  ) : null) : null;
  const metadata = entry ? (renderMetadata ? renderMetadata(entry) : entry.facts?.length ? <HeroMetadata runtimeChip facts={entry.facts}/> : null) : null;
  const hint = entry && renderHint ? renderHint(entry) : null;
  return (
    <View testID={testID} pointerEvents="none" style={[{height: stageHeight, position: 'relative', overflow: 'hidden'}, style]}>
      {entry ? (
        <Animated.View pointerEvents="none" style={[{
          position: 'absolute',
          left: theme.layout.gutter.tv,
          top: spec.copyTop,
          width: spec.copyWidth,
          bottom: 12,
          justifyContent: 'flex-end',
        }, copyFade]}>
          {reason ? <View style={{marginBottom: spec.eyebrowGap}}>{reason}</View> : null}
          {entry.logo ? (
            <HeroTitleLogo title={entry.title} logo={entry.logo} variant="tv" align="left" size={spec.titleSize}
              lineRatio={spec.titleLineRatio} lines={2} maxWidth={560} maxHeight={stage === 'home' ? 120 : 88}
              style={{marginBottom: spec.titleGap}} lockupStyle={{textAlign: 'left'}}/>
          ) : (
            <Lockup title={entry.title} variant="tv" size={spec.titleSize} lineRatio={spec.titleLineRatio} lines={2}
              style={{textAlign: 'left', marginBottom: spec.titleGap}}/>
          )}
          {metadata ? <View style={{marginBottom: spec.factsGap}}>{metadata}</View> : null}
          {entry.overview ? (
            <Text {...textLines(2)} style={[theme.type.synopsis, {
              includeFontPadding: false,
              color: theme.colors.textSecondary,
              maxWidth: spec.synopsisMaxWidth,
              marginBottom: spec.synopsisGap,
            }]}>{entry.overview}</Text>
          ) : null}
          {hint ? <View style={{flexDirection: 'row', alignItems: 'center'}}>{hint}</View> : null}
        </Animated.View>
      ) : null}
    </View>
  );
}
