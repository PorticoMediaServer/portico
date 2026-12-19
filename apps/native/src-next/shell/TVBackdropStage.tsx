import React, {useCallback, useEffect, useMemo, useSyncExternalStore} from 'react';
import {StyleSheet, View} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import Svg, {Defs, LinearGradient, Rect, Stop} from 'react-native-svg';
import {frameSpec, heroSpec, layout as designLayout} from '@portico/design';
import {HomeHeroArt} from '../kit/home';
import {TVFocusHeroBackdrop, tvFocusHeroSpec, type ArtworkRenderContext, type HeroCandidate} from '../kit/layout';
import {useTheme} from '../kit/theme';
import {useMotion} from '../kit/useMotion';
import type {NativeShellRuntime} from './runtime';
import type {TVBackdropStore} from './tv-backdrop';

type StageCandidate = HeroCandidate & Readonly<{artPath: string}>;

/** Single persistent TV backdrop stage mounted at `TVShell` root (`1920×900`, `sharpWidth = 1500`).
 *  Keyed strictly by canonical `artPath` so Home / Library Discover → Title Detail transitions
 *  reuse the already-decoded GPU-resident image with 0 ms latency, zero re-decode, and zero fade-in. */
export const TVBackdropStage = React.memo(function TVBackdropStage({
  store,
  runtime,
  visible,
  allowHomeLayer = true,
}: Readonly<{
  store: TVBackdropStore;
  runtime: NativeShellRuntime;
  visible: boolean;
  allowHomeLayer?: boolean;
}>) {
  const theme = useTheme();
  const motion = useMotion();
  const spec = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const onlyHome = !store.hasLayer('route') && !store.hasLayer('base');
  const activeSpec = onlyHome && !allowHomeLayer ? undefined : spec;
  const artPath = activeSpec?.artPath;
  const showBackdrops = Boolean(activeSpec?.showBackdrops) && runtime.appearanceShowBackdrops !== false;
  const effectiveVisible = visible && Boolean(activeSpec?.visible) && Boolean(artPath);
  const dimmed = Boolean(activeSpec?.dimmed);
  const dimAlpha = 1 - frameSpec.hero.title.tvCollapsedArt;
  const dimProgress = useSharedValue(dimmed ? 1 : 0);

  useEffect(() => {
    if (motion.lite) {
      dimProgress.value = dimmed ? 1 : 0;
      return;
    }
    dimProgress.value = withTiming(dimmed ? 1 : 0, motion.timing('standard'));
  }, [dimProgress, dimmed, motion]);

  const dimStyle = useAnimatedStyle(() => ({opacity: dimProgress.value * dimAlpha}));
  const entry = useMemo<StageCandidate | undefined>(
    () => artPath ? {id: artPath, title: '', artPath} : undefined,
    [artPath],
  );
  const backdropHeight = motion.lite ? heroSpec.tvHome.canvasHeight : tvFocusHeroSpec.backdropHeight;
  const renderArtwork = useCallback((candidate: StageCandidate, context: ArtworkRenderContext) => (
    <HomeHeroArt
      ambient={runtime.ambient(candidate.artPath)}
      picture={showBackdrops ? runtime.artwork(candidate.artPath) : undefined}
      context={context}
      width={heroSpec.tvHome.canvasWidth}
      height={backdropHeight}
      visible={effectiveVisible}
    />
  ), [backdropHeight, effectiveVisible, runtime, showBackdrops]);

  if (!entry) return null;

  return <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    testID="tv-backdrop-stage" style={{position: 'absolute', top: 0, left: 0, right: 0, bottom: 0}}>
    <TVFocusHeroBackdrop
      testID="tv-backdrop-stage-hero"
      entry={entry}
      visible={effectiveVisible}
      topScrim={Boolean(activeSpec?.topScrim)}
      height={backdropHeight}
      renderArtwork={renderArtwork}
    />
    {motion.lite ? (
      dimmed ? <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.ink, opacity: dimAlpha}}/> : null
    ) : (
      <Animated.View pointerEvents="none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.ink}, dimStyle]}/>
    )}
  </View>;
});

/** Smooth native SVG rail scrim for Kepler (Vega OS), where CSS `experimental_backgroundImage`
 *  is ignored and stepped opaque Views left visible vertical stripes behind the rail icons. */
export const KeplerRailScrim = React.memo(function KeplerRailScrim({ink, open}: Readonly<{ink: string; open: boolean}>) {
  const width = heroSpec.tvHome.canvasWidth;
  const clear = designLayout.gutter.tv - 20;
  const id = open ? 'kepler-rail-open' : 'kepler-rail-closed';
  return <Svg pointerEvents="none" accessible={false} width="100%" height="100%"
    viewBox={`0 0 ${width} 1000`} preserveAspectRatio="none" style={StyleSheet.absoluteFillObject}>
    <Defs>
      {open ? <LinearGradient id={id} x1="0%" y1="0%" x2="100%" y2="0%">
        <Stop offset="0" stopColor={ink} stopOpacity={0.99}/>
        <Stop offset={370 / width} stopColor={ink} stopOpacity={0.96}/>
        <Stop offset={560 / width} stopColor={ink} stopOpacity={0.42}/>
        <Stop offset="1" stopColor={ink} stopOpacity={0.42}/>
      </LinearGradient> : <LinearGradient id={id} x1="0%" y1="0%" x2="100%" y2="0%">
        <Stop offset="0" stopColor={ink} stopOpacity={0.78}/>
        <Stop offset={Math.round(clear * 0.45) / width} stopColor={ink} stopOpacity={0.42}/>
        <Stop offset={clear / width} stopColor={ink} stopOpacity={0}/>
        <Stop offset="1" stopColor={ink} stopOpacity={0}/>
      </LinearGradient>}
    </Defs>
    <Rect width={width} height="1000" fill={`url(#${id})`}/>
  </Svg>;
});
