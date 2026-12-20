import React, {createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, Image, PixelRatio, StyleSheet, View, type LayoutChangeEvent} from 'react-native';
import {sizedUri, useArtworkPlacement, useArtworkSlot} from '../../platform/ArtworkPipeline';
import {artworkArrivalScreen, type createArtworkArrivals} from '../../platform/artwork-arrival';
import {useTheme} from '../theme';
import {useLiteEffects, useReducedMotion} from '../useMotion';
import {artworkDescriptor} from '../../../../../packages/client-core/src/artwork/index';
import {artworkArrivalDuration, artworkAttemptSource, artworkDecodeScale, artworkFrame, artworkHeadersKey, artworkPlaceholderState, artworkResizeMultiplier, isAmbientArtworkSource} from './model';
import type {ArtworkProps, ArtworkSource} from './types';
import {Picture} from './Picture';

type ScheduledProps = ArtworkProps & {source: ArtworkSource; boxWidth: number; boxHeight: number};
/** A surface's authored picture fade (Home cards: 240 ms). An explicit prop wins;
 * reduced motion and cached art keep their own timing. */
export const ArtworkArrivalContext = createContext<number | undefined>(undefined);

/** Lightweight native-driver skeleton shimmer while a real artwork URL is loading.
 *  Short-circuits to a plain static View without allocating an Animated.Value under reduced
 *  motion or the lite hardware tier. */
export function ArtworkShimmer({width, animate, testID}: {width: number; animate: boolean; testID?: string}) {
  const {colors} = useTheme();
  const active = animate && width > 0;
  const progressRef = useRef<Animated.Value | null>(null);
  if (active && !progressRef.current) progressRef.current = new Animated.Value(0);
  const progress = progressRef.current;
  const bandWidth = Math.max(48, Math.round(width * 0.65));
  useEffect(() => {
    if (!active || !progress) {
      progress?.stopAnimation();
      progress?.setValue(0);
      return;
    }
    progress.setValue(0);
    const sweep = Animated.timing(progress, {toValue: 1, duration: 1350, easing: shimmerEase, useNativeDriver: true});
    const cycle = typeof Animated.sequence === 'function' && typeof Animated.delay === 'function'
      ? Animated.sequence([sweep, Animated.delay(250)])
      : sweep;
    const loop = typeof Animated.loop === 'function' ? Animated.loop(cycle) : cycle;
    loop.start();
    return () => {
      loop.stop?.();
      progress.stopAnimation();
    };
  }, [active, width, progress]);
  const translateX = active && progress && typeof progress.interpolate === 'function'
    ? progress.interpolate({inputRange: [0, 1], outputRange: [-bandWidth, width + bandWidth]})
    : 0;
  return <View testID={testID} pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={[StyleSheet.absoluteFillObject, {backgroundColor: colors.raised, overflow: 'hidden'}]}>
    {active ? <Animated.View pointerEvents="none" style={{position: 'absolute', top: -24, bottom: -24, left: 0, width: bandWidth, transform: [{translateX}]}}>
      <View pointerEvents="none" style={{flex: 1, flexDirection: 'row', transform: [{skewX: '-16deg'}]}}>
        <View style={{flex: 1, backgroundColor: colors.raisedBright, opacity: 0.08}}/>
        <View style={{flex: 1, backgroundColor: colors.raisedBright, opacity: 0.22}}/>
        <View style={{flex: 1.4, backgroundColor: colors.raisedBright, opacity: 0.42}}/>
        <View style={{flex: 1, backgroundColor: colors.raisedBright, opacity: 0.22}}/>
        <View style={{flex: 1, backgroundColor: colors.raisedBright, opacity: 0.08}}/>
      </View>
    </Animated.View> : null}
  </View>;
}

const DESCRIPTOR_CACHE_LIMIT = 512;
const descriptorCache = new Map<string, ReturnType<typeof artworkDescriptor>>();
function cachedDescriptor(uri: string): ReturnType<typeof artworkDescriptor> {
  if (descriptorCache.has(uri)) {
    const hit = descriptorCache.get(uri);
    descriptorCache.delete(uri);
    descriptorCache.set(uri, hit);
    return hit;
  }
  const parsed = artworkDescriptor(uri);
  descriptorCache.set(uri, parsed);
  if (descriptorCache.size > DESCRIPTOR_CACHE_LIMIT) descriptorCache.delete(descriptorCache.keys().next().value!);
  return parsed;
}

function ScheduledImage({source, boxWidth, boxHeight, alt, fit = 'cover', resizeMode, position, zoom = 1, saturation = 1, brightness = 1, blurRadius, filter, priority = false, arrivalDurationMs, sized = false, imageStyle, imageOverlay, fallback, shimmer = true, testID, onReady, onLoad, onSize, onError, onStatusChange}: ScheduledProps) {
  const placement = useArtworkPlacement();
  const reduced = useReducedMotion();
  const lite = useLiteEffects();
  const theme = useTheme();
  // The request URL is chosen before anything is keyed on it: two boxes that need different
  // slots of one picture are two images, and one slot is one image wherever it appears.
  const pixelRatio = PixelRatio.get();
  const decodeScale = artworkDecodeScale(pixelRatio, lite, blurRadius);
  const mode = resizeMode ?? fit;
  const uri = sized ? source.uri : sizedUri(source.uri, boxWidth, boxHeight, decodeScale, mode === 'contain' ? 'contain' : 'cover', zoom);
  const slot = useArtworkSlot(uri === source.uri ? source.cacheKey : JSON.stringify([source.cacheKey, uri]), placement, priority);
  const surfaceArrival = useContext(ArtworkArrivalContext), arrivalMs = arrivalDurationMs ?? surfaceArrival;
  const arrivalMotion = useRef({arrivalDurationMs: arrivalMs, standard: theme.motion.standard, reduced});
  arrivalMotion.current = {arrivalDurationMs: arrivalMs, standard: theme.motion.standard, reduced};
  const [decoded, setDecoded] = useState(false);
  const [admitted, setAdmitted] = useState(slot.cached);
  const [settled, setSettled] = useState(slot.cached);
  const cachedAtMount = useRef(slot.cached).current;
  const arrivalQueue = useRef(artworkArrivalScreen()).current;
  const arrival = useRef<ReturnType<ReturnType<typeof createArtworkArrivals>['register']> | undefined>(undefined);
  const [intrinsic, setIntrinsic] = useState<{width: number; height: number} | null>(null);
  const displayedAttempt = useRef(slot.attempt);
  if (!decoded) displayedAttempt.current = slot.attempt;
  const requestAttempt = displayedAttempt.current;
  const useFade = !lite && !reduced;
  const opacityRef = useRef<Animated.Value | null>(null);
  if (useFade && !opacityRef.current) {
    opacityRef.current = new Animated.Value(slot.cached ? 1 : 0);
  }
  const opacity = opacityRef.current;
  const callbacks = useRef({source, onReady, onLoad, onSize, onError, onStatusChange});
  const live = useRef(true);
  const reportedFailure = useRef(false);
  callbacks.current = {source, onReady, onLoad, onSize, onError, onStatusChange};
  const status = slot.gaveUp ? 'error' : decoded && admitted && !slot.recovering ? 'ready' : slot.active ? 'loading' : 'queued';
  useEffect(() => {
    callbacks.current.onStatusChange?.(status);
    if (status === 'error' && !reportedFailure.current) {reportedFailure.current = true; callbacks.current.onError?.(callbacks.current.source);}
  }, [status]);
  useEffect(() => {
    if (!slot.active || slot.recovering && status !== 'ready') {
      setDecoded(false);
      setSettled(false);
      opacity?.stopAnimation();
      opacity?.setValue(0);
    }
  }, [slot.active, slot.recovering, status, opacity]);
  useEffect(() => () => {opacityRef.current?.stopAnimation();}, []);
  useLayoutEffect(() => {live.current = true; return () => {live.current = false;};}, []);

  const attemptIdentity = JSON.stringify([uri, requestAttempt]);
  const currentAttempt = useRef(attemptIdentity);
  currentAttempt.current = attemptIdentity;
  const order = placement ? placement.row * 1000 + (placement.column ?? 0) : undefined;
  const ordered = order !== undefined, arrivalOrder = useRef(order);
  arrivalOrder.current = order;
  useLayoutEffect(() => {
    // Standalone art and cached pictures are immediate. Siblings with a declared
    // visual placement share decode admission, independently of network slots.
    if (cachedAtMount || !ordered || slot.gaveUp) return;
    const ticket = arrivalQueue.register(arrivalOrder.current!);
    arrival.current = ticket;
    return () => {ticket.retire(); if (arrival.current === ticket) arrival.current = undefined;};
  }, [attemptIdentity, cachedAtMount, ordered, slot.gaveUp, arrivalQueue]);
  useEffect(() => {if (order !== undefined) arrival.current?.move(order);}, [order]);
  const crop = mode === 'cover' || mode === 'contain';
  const ambient = isAmbientArtworkSource(source, uri);
  const customPosition = position !== undefined && (position.x !== 0.5 || position.y !== 0.5);
  const needsCustomFrame = crop && (customPosition || zoom !== 1);
  // Decode target dimensions MUST stay deterministic before `onLoad` (never mutated by post-load
  // `intrinsic`), so undescribed `/v1/images/{hash}` URLs decode strictly once per image.
  const chosen = cachedDescriptor(source.uri)?.[uri.includes('size=large') ? 'large' : 'small'];
  const described = chosen && !sized ? {width: chosen.width, height: chosen.height} : null;
  const decodeBox = described && crop
    ? artworkFrame(boxWidth, boxHeight, described.width, described.height, mode, position, zoom)
    : {width: boxWidth, height: boxHeight};
  const decodeWidth = Math.round(decodeBox.width), decodeHeight = Math.round(decodeBox.height);
  const natural = needsCustomFrame ? (intrinsic ?? described) : described;
  const frame = natural && needsCustomFrame
    ? artworkFrame(boxWidth, boxHeight, natural.width, natural.height, mode, position, zoom)
    : {width: boxWidth, height: boxHeight};
  const loaded = (event: Parameters<NonNullable<React.ComponentProps<typeof Image>['onLoad']>>[0]) => {
    if (!live.current || currentAttempt.current !== attemptIdentity) return;
    const loadedSize = event.nativeEvent.source;
    if (loadedSize?.width > 0 && loadedSize.height > 0) {
      if (needsCustomFrame) {
        setIntrinsic(previous => previous?.width === loadedSize.width && previous.height === loadedSize.height ? previous : {width: loadedSize.width, height: loadedSize.height});
      }
      callbacks.current.onSize?.({width: loadedSize.width, height: loadedSize.height});
    }
    slot.loaded();
    reportedFailure.current = false;
    setDecoded(true);
    const reveal = () => {
      if (!live.current || currentAttempt.current !== attemptIdentity) return;
      setAdmitted(true);
      callbacks.current.onReady?.(source, cachedAtMount);
      callbacks.current.onLoad?.(source);
      const policy = arrivalMotion.current;
      // On lite or reduced motion tiers, reveal decoded bitmaps immediately without allocating
      // Animated.Value nodes or running opacity timers.
      const duration = !useFade ? 0 : artworkArrivalDuration(policy.arrivalDurationMs, policy.standard, policy.reduced, cachedAtMount);
      opacityRef.current?.stopAnimation();
      if (duration <= 0 || !opacityRef.current) {
        opacityRef.current?.setValue(1);
        setSettled(true);
      } else {
        Animated.timing(opacityRef.current, {toValue: 1, duration, useNativeDriver: true}).start((result?: {finished?: boolean}) => {
          if ((result?.finished ?? true) && live.current && currentAttempt.current === attemptIdentity) setSettled(true);
        });
      }
    };
    if (arrival.current) arrival.current.ready(reveal); else reveal();
  };
  const headersKey = artworkHeadersKey(source.headers);
  const headersCache = useRef<{key: string; value: ArtworkSource['headers']}>({key: headersKey, value: source.headers});
  if (headersCache.current.key !== headersKey) headersCache.current = {key: headersKey, value: source.headers};
  const stableHeaders = headersCache.current.value;
  // Keep Image source referentially stable across decode/settle/parent renders, even when a
  // caller creates a fresh source wrapper with identical uri and headers.
  const pictureSource = useMemo(
    () => artworkAttemptSource(
      stableHeaders ? {uri: source.uri, cacheKey: source.cacheKey, headers: stableHeaders} : {uri: source.uri, cacheKey: source.cacheKey},
      uri,
      requestAttempt,
      ambient ? undefined : {width: decodeWidth, height: decodeHeight, scale: decodeScale},
    ),
    [source.uri, source.cacheKey, stableHeaders, uri, requestAttempt, ambient, decodeWidth, decodeHeight, decodeScale],
  );
  const resizeMultiplier = artworkResizeMultiplier(pixelRatio, lite, blurRadius);
  const placeholder = artworkPlaceholderState(true, status, cachedAtMount && !slot.recovering, shimmer);
  const showFallback = placeholder === 'fallback';
  const showShimmer = placeholder === 'shimmer' || (shimmer && status === 'ready' && !settled);
  const filterStyle = filter ?? (saturation !== 1 || brightness !== 1 ? [{saturate: saturation}, {brightness}] : undefined);
  const pictureElement = slot.active ? <Picture key={requestAttempt} source={pictureSource}
    accessible={Boolean(alt)} accessibilityLabel={alt} fadeDuration={0} blurRadius={blurRadius}
    // Decode at display size. iOS and tvOS decode to the declared painted
    // size × decodeScale. Android scales ResizeOptions from physical view pixels
    // using artworkResizeMultiplier so 3x/lite/blurred slots never decode 4x bitmaps.
    // Only 64px ambient washes bypass decode downsampling.
    resizeMethod={ambient ? 'scale' : 'resize'} resizeMultiplier={resizeMultiplier}
    resizeMode={mode}
    style={[{position: 'absolute'}, frame, !(natural && needsCustomFrame) && zoom !== 1 ? {transform: [{scale: zoom}]} : undefined, imageStyle]}
    onLoad={loaded} onError={() => {
      if (!live.current || currentAttempt.current !== attemptIdentity) return;
      setDecoded(false); setSettled(false); opacityRef.current?.stopAnimation(); opacityRef.current?.setValue(0);
      setAdmitted(false); arrival.current?.retire(); arrival.current = undefined;
      slot.failed();
      if (!reportedFailure.current) {reportedFailure.current = true; callbacks.current.onError?.(source);}
    }}/> : null;
  return <>
    {showFallback ? fallback : null}
    {showShimmer ? <ArtworkShimmer width={boxWidth} animate={placeholder === 'shimmer' && !reduced && !lite} testID={testID ? `${testID}-shimmer` : 'artwork-shimmer'}/> : null}
    {slot.active ? (useFade && opacity ? (
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFillObject, {opacity, filter: filterStyle}]}>
        {pictureElement}
        {imageOverlay}
      </Animated.View>
    ) : (
      <View pointerEvents="none" style={[StyleSheet.absoluteFillObject, {opacity: admitted ? 1 : 0, filter: filterStyle}]}>
        {pictureElement}
        {imageOverlay}
      </View>
    )) : null}
  </>;
}

/** The platform queue controls Image mounts, retries and offscreen cancellation. No I/O lives here. */
export function Artwork({source, width, height, style, fallback, visible = true, shimmer = true, testID, ...props}: ArtworkProps) {
  const theme = useTheme();
  const sizedBox = typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0;
  const [box, setBox] = useState({width: width ?? 0, height: height ?? 0});
  const onLayout = sizedBox ? undefined : (event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout;
    setBox(previous => previous.width === next.width && previous.height === next.height ? previous : {width: next.width, height: next.height});
  };
  const w = width ?? box.width, h = height ?? box.height;
  return <View testID={testID} onLayout={onLayout} style={[styles.box, width === undefined && height === undefined ? StyleSheet.absoluteFillObject : undefined, {width, height}, style]}>
    {!source ? fallback
      : visible && w > 0 && h > 0 ? <ScheduledImage key={JSON.stringify([source.cacheKey, source.uri])} {...props} source={source} boxWidth={w} boxHeight={h} fallback={fallback} shimmer={shimmer} testID={testID}/>
      : shimmer ? <View testID={testID ? `${testID}-shimmer` : 'artwork-shimmer'} pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFillObject, {backgroundColor: theme.colors.raised}]}/> : null}
  </View>;
}

export type MediaArtKind = 'poster' | 'wide' | 'square' | 'still' | 'book' | 'periodical' | 'newspaper';
export type MediaArtProps = ArtworkProps & {kind: MediaArtKind; backdropFallback?: boolean};

/** Geometry/treatment only. Progress, selection, playback and navigation belong to the card. */
export function MediaArt({kind, backdropFallback = false, style, width, height, position, zoom, saturation, brightness, ...props}: MediaArtProps) {
  const theme = useTheme();
  const aspectRatio = kind === 'poster' || kind === 'book' ? 2 / 3 : kind === 'wide' || kind === 'still' ? 16 / 9 : kind === 'square' ? 1 : 3 / 4;
  const fallback = kind === 'still' && backdropFallback;
  const resolvedHeight = height ?? (width !== undefined ? width / aspectRatio : undefined);
  return <View style={[{width, height, aspectRatio: height === undefined ? aspectRatio : undefined, overflow: 'hidden', borderRadius: theme.radii.artwork, backgroundColor: theme.colors.raised}, style]}>
    <Artwork {...props} width={width} height={resolvedHeight} style={StyleSheet.absoluteFillObject} position={position ?? (kind === 'newspaper' ? {x: 0.5, y: 0} : undefined)}
      zoom={zoom ?? (fallback ? theme.spec.episode.fallback.cropScale : 1)}
      saturation={saturation ?? (fallback ? theme.spec.episode.fallback.saturation : 1)}
      brightness={brightness ?? (fallback ? theme.spec.episode.fallback.brightness : 1)}
      imageOverlay={kind === 'book' ? <BookSpine/> : props.imageOverlay}/>
  </View>;
}

const hexAlpha = (color: string, opacity: number) => `${color.slice(0, 7)}${Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0')}`;

export function BookSpine() {
  const {colors} = useTheme();
  const backgroundImage = `linear-gradient(to right, ${hexAlpha(colors.ink, 0.34)} 0%, ${hexAlpha(colors.text, 0.16)} 1.6%, ${hexAlpha(colors.ink, 0.1)} 3.6%, ${hexAlpha(colors.ink, 0)} 8%)`;
  return <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFillObject, {experimental_backgroundImage: backgroundImage}]}/>;
}

const shimmerEase = (t: number) => t * t * (3 - 2 * t);
const styles = StyleSheet.create({box: {overflow: 'hidden'}});
