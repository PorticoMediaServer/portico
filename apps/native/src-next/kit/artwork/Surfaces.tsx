import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Animated, StyleSheet, View} from 'react-native';
import Reanimated from 'react-native-reanimated';
import Svg, {Defs, LinearGradient, Mask, RadialGradient, Rect, Stop} from 'react-native-svg';
import {useTheme} from '../theme';
import * as motionHooks from '../useMotion';
import {useNativeObservation} from '../dev-observation';
import {ArtworkAlphaMask} from '../../platform/ArtworkAlphaMask';
import {Artwork} from './Artwork';
import {artworkArrivalDuration} from './model';
import type {AmbientArtProps, ArtworkPalette} from './types';

/** Generous eased bottom alpha-dissolve spans so hero artwork, washes, and side scrims
 * dissolve completely into StandardBackdrop well before the container edge. */
export const HERO_FADE = Object.freeze({
  foregroundBottomOpaqueAt: 0.58,
  phoneHeroBottomOpaqueAt: 0.58,
  washBottomOpaqueAt: 0.72,
  sideScrimBottomFade: 0.42,
} as const);

/** Phone & upright tablet Home hero readability cushion: darkens behind the centred copy/actions
 * and returns smoothly to alpha 0 before the bottom edge so no solid-ink seam meets StandardBackdrop. */
export const PHONE_HERO_OVERLAY = Object.freeze([
  {at: 0, alpha: 0.42},
  {at: 0.16, alpha: 0},
  {at: 0.36, alpha: 0},
  {at: 0.58, alpha: 0.52},
  {at: 0.72, alpha: 0.68},
  {at: 0.84, alpha: 0.42},
  {at: 0.93, alpha: 0.14},
  {at: 1, alpha: 0},
] as const);

const EASE_SAMPLES = [0, 0.14, 0.28, 0.44, 0.62, 0.8, 1] as const;
const easedFadeStops = (opaqueAt: number) => EASE_SAMPLES.map(t => ({
  offset: Math.round(t * opaqueAt * 1000) / 1000,
  opacity: Math.round(t * t * t * (t * (6 * t - 15) + 10) * 1000) / 1000,
}));

type Glow = Readonly<{x: number; y: number; rx: number; ry: number; colour: string; stops: readonly (readonly [number, number])[]}>;

const hexAlpha = (color: string, opacity: number): string =>
  color.startsWith('#') && (color.length === 7 || color.length === 9)
    ? `${color.slice(0, 7)}${Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0')}`
    : color;

const GlowLayer = React.memo(function GlowLayer({glows, background}: {glows: readonly Glow[]; background?: string}) {
  return <Svg pointerEvents="none" accessible={false} width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none" style={StyleSheet.absoluteFillObject}>
    <Defs>{glows.map((g, i) => <RadialGradient key={i} id={`glow-${i}`} gradientUnits="userSpaceOnUse" cx={g.x * 1000} cy={g.y * 1000} rx={g.rx * 1000} ry={g.ry * 1000}>
      {g.stops.map(([offset, alpha]) => <Stop key={offset} offset={offset} stopColor={g.colour} stopOpacity={alpha}/>)}</RadialGradient>)}</Defs>
    {background ? <Rect width="1000" height="1000" fill={background}/> : null}
    {[...glows].map((_, i) => glows.length - i - 1).map(i => <Rect key={i} width="1000" height="1000" fill={`url(#glow-${i})`}/>)}
  </Svg>;
});

/** DESIGN.md "Boot and loading", the standard backdrop (binding): ink under the blue and green
 * ambient glows. Phone width draws the glows as a 560 pt band at the top; tablet, desktop and
 * TV draw them over the whole window. Every screen without artwork stands on exactly this, and
 * artwork screens layer their art over it. Every effects tier, lite included, draws all three
 * glows (Justin, 29 Oct): one static radial costs nothing worth saving.
 *
 * Only kit/shell/Layer.tsx draws it (owner, 17 Nov): it is not exported from the kit's artwork index. */
export const StandardBackdrop = React.memo(function StandardBackdrop() {
  const {colors, width, layout} = useTheme();
  const band = width < layout.breakpoint.phone;
  const backdropStyle = useMemo(() => [StyleSheet.absoluteFillObject, {backgroundColor: colors.ink}], [colors.ink]);
  const observation = useNativeObservation<View>({kind: 'view', semanticId: 'colour-backdrop',
    flattenedStyle: typeof __DEV__ !== 'undefined' && __DEV__ ? StyleSheet.flatten(backdropStyle) : undefined, declaredStyleComplete: true});
  const glows: readonly Glow[] = useMemo(() => band ? [
    {x: 0.96, y: -0.06, rx: 0.9, ry: 0.54, colour: colors.accentDeep, stops: [[0, 0.5], [0.48, 0.15], [0.76, 0]]},
    {x: -0.08, y: 0.3, rx: 0.84, ry: 0.44, colour: colors.generatedGreen, stops: [[0, 0.5], [0.52, 0.13], [0.78, 0]]},
    {x: 0.3, y: 0, rx: 0.7, ry: 0.4, colour: colors.ambient, stops: [[0, 0.8], [0.72, 0]]},
  ] : [
    {x: 0.86, y: 0.04, rx: 0.44, ry: 0.66, colour: colors.accentDeep, stops: [[0, 0.46], [0.46, 0.15], [0.74, 0]]},
    {x: 0.64, y: 1.04, rx: 0.42, ry: 0.58, colour: colors.generatedGreen, stops: [[0, 0.6], [0.5, 0.18], [0.76, 0]]},
    {x: 0.04, y: 0, rx: 0.38, ry: 0.5, colour: colors.ambient, stops: [[0, 0.75], [0.72, 0]]},
  ], [band, colors.accentDeep, colors.generatedGreen, colors.ambient]);
  return <View ref={observation.ref} pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" testID="standard-backdrop" style={backdropStyle}>
    <View style={band ? {position: 'absolute', top: 0, left: 0, right: 0, height: 560} : StyleSheet.absoluteFillObject}><GlowLayer glows={glows}/></View>
  </View>;
});

export function PaletteWash({palette, generated = false}: {palette: ArtworkPalette; generated?: boolean}) {
  const {colors} = useTheme();
  return <GlowLayer background={generated ? colors.raisedSoft : undefined} glows={[
    {x: generated ? 0.85 : 0.22, y: generated ? 0.1 : 0.12, rx: 0.7, ry: 1.2, colour: palette.first, stops: [[0, generated ? 1 : 0.62], [0.6, 0]]},
    {x: 0.6, y: 1.1, rx: 0.6, ry: 0.9, colour: palette.second, stops: [[0, generated ? 1 : 0.52], [0.65, 0]]},
  ]}/>;
}

function ArtScrims({phone, side, bottom = true, bottomAt = 0.42, top = false, phoneOverlay = false, tvSide = false, tvSideBottomFade = 0, width, height}: {
  phone: boolean; side: boolean; bottom?: boolean; bottomAt?: number; top?: boolean; phoneOverlay?: boolean; tvSide?: boolean; tvSideBottomFade?: number; width?: number; height?: number;
}) {
  const {colors, spec} = useTheme();
  const explicitSize = typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0
    ? {width, height} : undefined;
  // Drawn at its measured size once laid out when explicit dimensions are not supplied: a percent-sized Svg kept its first
  // height when its box grew (a tablet title page whose words run longer), and the unfaded wash showed as a band under the fade.
  const [measured, setMeasured] = useState<Readonly<{width: number; height: number}>>();
  const size = explicitSize ?? measured;
  const tvFadeStops = tvSide && tvSideBottomFade > 0 ? easedFadeStops(tvSideBottomFade) : undefined;
  return <View pointerEvents="none" style={StyleSheet.absoluteFillObject} onLayout={explicitSize ? undefined : event => {const {width: w, height: h} = event.nativeEvent.layout; if (w > 0 && h > 0) setMeasured(prev => prev?.width === w && prev.height === h ? prev : {width: w, height: h});}}>
    <Svg accessible={false} pointerEvents="none" width={size?.width ?? '100%'} height={size?.height ?? '100%'} viewBox="0 0 1000 1000" preserveAspectRatio="none">
      <Defs>
        {bottom ? <LinearGradient id="art-bottom" x1="0" y1="100%" x2="0" y2="0"><Stop offset="0" stopColor={colors.ink}/><Stop offset={bottomAt} stopColor={colors.ink} stopOpacity={0}/></LinearGradient> : null}
        {side ? <LinearGradient id="art-side"><Stop offset="0" stopColor={colors.ink}/><Stop offset={phone ? 0.48 : 0.38} stopColor={colors.ink} stopOpacity={0}/></LinearGradient> : null}
        {top ? <LinearGradient id="art-top" x1="0" y1="0" x2="0" y2="100%"><Stop offset="0" stopColor={colors.ink} stopOpacity={0.4}/><Stop offset="0.35" stopColor={colors.ink} stopOpacity={0}/></LinearGradient> : null}
        {phoneOverlay ? <LinearGradient id="phone-overlay" x1="0" y1="0" x2="0" y2="100%">{spec.hero.scrim.phoneOverlay.map(stop => <Stop key={stop.at} offset={stop.at} stopColor={colors.ink} stopOpacity={stop.alpha}/>)}</LinearGradient> : null}
        {tvSide ? <LinearGradient id="art-tv-side" x1="0%" y1="0%" x2="100%" y2="0%">{spec.hero.scrim.tvLeft.map(stop => <Stop key={stop.at} offset={stop.at} stopColor={colors.ink} stopOpacity={stop.alpha}/>)}</LinearGradient> : null}
        {tvFadeStops ? <>
          <LinearGradient id="art-tv-side-bottom" x1="0%" y1="100%" x2="0%" y2="0%">
            {tvFadeStops.map(stop => <Stop key={stop.offset} offset={stop.offset} stopColor="#fff" stopOpacity={stop.opacity}/>)}
          </LinearGradient>
          <Mask id="art-tv-side-mask" x="0" y="0" width="1000" height="1000" maskUnits="userSpaceOnUse" maskType="alpha">
            <Rect width="1000" height="1000" fill="url(#art-tv-side-bottom)"/>
          </Mask>
        </> : null}
      </Defs>
      {bottom ? <Rect width="1000" height="1000" fill="url(#art-bottom)"/> : null}
      {side ? <Rect width="1000" height="1000" fill="url(#art-side)"/> : null}
      {top ? <Rect width="1000" height="1000" fill="url(#art-top)"/> : null}
      {phoneOverlay ? <Rect width="1000" height="1000" fill="url(#phone-overlay)"/> : null}
      {tvSide ? <Rect width="1000" height="1000" fill="url(#art-tv-side)" mask={tvFadeStops ? 'url(#art-tv-side-mask)' : undefined}/> : null}
    </Svg>
  </View>;
}

const LITE_HERO_SHARP_HEIGHT_RATIO = 0.82;
const LITE_HERO_BOTTOM_STOPS = Object.freeze([
  {at: 0, alpha: 0},
  {at: 0.36, alpha: 0},
  {at: 0.50, alpha: 0.18},
  {at: 0.62, alpha: 0.48},
  {at: 0.72, alpha: 0.80},
  {at: 0.78, alpha: 0.95},
  {at: LITE_HERO_SHARP_HEIGHT_RATIO, alpha: 1},
  {at: 1, alpha: 1},
] as const);

/** Single static SVG scrim for motion.lite TV hardware (Fire TV Vega OS / low-RAM Android TV):
 *  uses two plain LinearGradients (zero RNCMaskedView, zero SVG <Mask>, zero CSS linear-gradient)
 *  over a full-width sharp backdrop so both left readability and bottom dissolve stay seamless
 *  across the full 1080p canvas with zero ANR or frame-time stalls. */
const LiteHeroSvgScrims = React.memo(function LiteHeroSvgScrims({width, height}: Readonly<{width?: number; height?: number}>) {
  const {colors, spec} = useTheme();
  const explicitSize = typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0
    ? {width, height} : undefined;
  const leftStops = spec.hero.scrim.tvLeft.at(-1)?.at === 1
    ? spec.hero.scrim.tvLeft
    : [...spec.hero.scrim.tvLeft, {at: 1, alpha: 0}];
  return <Svg accessible={false} pointerEvents="none"
    width={explicitSize?.width ?? '100%'} height={explicitSize?.height ?? '100%'}
    viewBox="0 0 1000 1000" preserveAspectRatio="none"
    style={StyleSheet.absoluteFillObject}>
    <Defs>
      <LinearGradient id="lite-tv-left" x1="0%" y1="0%" x2="100%" y2="0%">
        {leftStops.map(stop => <Stop key={stop.at} offset={stop.at} stopColor={colors.ink} stopOpacity={stop.alpha}/>)}
      </LinearGradient>
      <LinearGradient id="lite-tv-bottom" x1="0%" y1="0%" x2="0%" y2="100%">
        {LITE_HERO_BOTTOM_STOPS.map(stop => <Stop key={stop.at} offset={stop.at} stopColor={colors.ink} stopOpacity={stop.alpha}/>)}
      </LinearGradient>
    </Defs>
    <Rect width="1000" height="1000" fill="url(#lite-tv-left)"/>
    <Rect width="1000" height="1000" fill="url(#lite-tv-bottom)"/>
  </Svg>;
});

/** An ink overlay drawn from a token's stops, top to bottom, using a native linear-gradient (zero SVG or layout re-measure). */
function OverlayStops({stops}: {id: string; stops: readonly Readonly<{at: number; alpha: number}>[]}) {
  const {colors} = useTheme();
  const gradient = useMemo(
    () => `linear-gradient(to bottom, ${stops.map(stop => `${hexAlpha(colors.ink, stop.alpha)} ${Math.round(stop.at * 1000) / 10}%`).join(', ')})`,
    [colors.ink, stops],
  );
  return <View pointerEvents="none" accessible={false} style={[StyleSheet.absoluteFillObject, {experimental_backgroundImage: gradient}]}/>;
}

/** tv.html .np-shade, over Q43's served ambient image or the real palette. */
function MusicScrims() {
  const {colors} = useTheme();
  return <Svg accessible={false} pointerEvents="none" width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none" style={StyleSheet.absoluteFillObject}>
    <Defs>
      <RadialGradient id="music-radial" gradientUnits="userSpaceOnUse" cx="260" cy="420" rx="600" ry="700">
        <Stop offset="0" stopColor={colors.ink} stopOpacity={0}/><Stop offset="0.62" stopColor={colors.ink} stopOpacity={.55}/><Stop offset="1" stopColor={colors.ink} stopOpacity={.9}/>
      </RadialGradient>
      <LinearGradient id="music-bottom" x1="0" y1="100%" x2="0" y2="0">
        <Stop offset="0" stopColor={colors.ink} stopOpacity={.94}/><Stop offset="0.4" stopColor={colors.ink} stopOpacity={.4}/><Stop offset="0.62" stopColor={colors.ink} stopOpacity={0}/>
      </LinearGradient>
      <LinearGradient id="music-right" x1="0" y1="0" x2="100%" y2="0"><Stop offset="0.5" stopColor={colors.ink} stopOpacity={0}/><Stop offset="1" stopColor={colors.ink} stopOpacity={.6}/></LinearGradient>
    </Defs>
    <Rect width="1000" height="1000" fill="url(#music-right)"/><Rect width="1000" height="1000" fill="url(#music-bottom)"/><Rect width="1000" height="1000" fill="url(#music-radial)"/>
  </Svg>;
}

// Capability memory lasts for this app session, shared by all native ambient surfaces.
const ambientV1Servers = new Set<string>();

/** Continuous ambient wash and independently sharp foreground, with Q43's cheap TV representation. */
export function AmbientArt({source, sources, foreground, palette, treatment = 'hero', width, height, visible = true, priority = false, arrivalDurationMs, position, style, foregroundFrameStyle, foregroundStyle, foregroundFraction, foregroundFade, onReady, onFallbackReady, onError, onStatusChange, testID}: AmbientArtProps) {
  const theme = useTheme();
  const reduce = motionHooks.useReducedMotion();
  const lite = typeof motionHooks.useLiteEffects === 'function' ? motionHooks.useLiteEffects() : false;
  const fallbackOpacity = useRef(new Animated.Value(1)).current;
  const [, retryAmbient] = useState(0);
  const phone = treatment === 'phone' || (theme.layoutMode === 'phone' && (treatment === 'hero' || treatment === 'title'));
  const desktop = theme.layoutMode === 'desktop' && (treatment === 'hero' || treatment === 'title');
  const foregroundWidth = desktop ? treatment === 'title' ? theme.spec.hero.backdrop.titleWidthFraction.web : theme.spec.hero.backdrop.widthFraction.web : theme.spec.hero.backdrop.widthFraction.tv;
  const wash = treatment === 'wash' || treatment === 'library';
  const cover = treatment === 'cover' || treatment === 'artist';
  const music = treatment === 'music';
  const person = treatment === 'person';
  // TV: a title page fades its art into the ambient wash as Home's hero does; a side scrim to ink left a hard edge where the art began.
  // The same on a wide tablet, where the art also sits in the right part of the hero: it fades into the wash by alpha, with no edge.
  const maskedHero = (theme.isTV || desktop) && (treatment === 'hero' || treatment === 'title');
  // phone-detail `.th` and `.amb-l` (W1): on a phone title page the backdrop fades out by alpha and the blurred backdrop
  // washes the top of the page behind it, past the hero, so the page takes its colour from the art and no edge shows.
  // Only a title page that has a backdrop (film, show, collection): other "title" callers keep their own washes.
  // A phone and an upright tablet (`medium`): the upright tablet's title page is the phone's column (ruling 6), so its art
  // fades the same way; the generic art ended in solid ink, a hard line where the backdrop began under it.
  const phoneTitle = (theme.form === 'phone' || theme.form === 'medium') && treatment === 'title' && !!foreground;
  // phone-app `.amb-l` with no backdrop (album and artist pages): the same wash, nothing over it.
  const pageWash = theme.platform === 'phone' && treatment === 'page';
  // Home hero on phone and upright tablet (`medium`): fades both its wash and sharp foreground out by alpha over
  // StandardBackdrop with a readability cushion that returns to alpha 0 before the bottom edge.
  const phoneHero = !!foreground && (treatment === 'phone' || (theme.layoutMode === 'phone' && treatment === 'hero'));
  const list = (sources ?? (source ? [source] : [])).slice(0, 3).map(ambient => {
    if (ambient.variant !== 'ambient-v2' || !ambientV1Servers.has(new URL(ambient.uri).origin)) return ambient;
    return {...ambient, variant: 'ambient-v1' as const, url: ambient.url.replace('size=ambient-v2', 'size=ambient-v1'),
      uri: ambient.uri.replace('size=ambient-v2', 'size=ambient-v1'), cacheKey: JSON.stringify([ambient.cacheKey, 'ambient-v1'])};
  });
  const sourceIdentity = JSON.stringify(list.map(item => item.cacheKey));
  const empty = !foreground && list.length === 0, fallbackReported = useRef(false);
  useLayoutEffect(() => {
    if (!empty) {fallbackReported.current = false; return;}
    // The palette is a real committed presentation when no image was offered.
    // Keep this separate from onReady: no source or decode fact is fabricated.
    if (visible && !fallbackReported.current && onFallbackReady) {
      fallbackReported.current = true;
      onFallbackReady();
    }
  });
  useEffect(() => {fallbackOpacity.stopAnimation(); fallbackOpacity.setValue(1);}, [sourceIdentity, fallbackOpacity]);
  useEffect(() => () => fallbackOpacity.stopAnimation(), [fallbackOpacity]);
  const alpha = phoneTitle || pageWash || treatment === 'page' ? theme.spec.hero.phoneTitle.wash.alpha : person ? .55 : music ? .85 : wash ? 0.42 : cover ? 0.62 : theme.spec.hero.ambient.alpha[theme.column];
  const defaultPalette = {first: theme.colors.accentDeep, second: theme.colors.generatedGreen};
  // ambient-v1 is already blurred by the server. Android TV never runs a live blur filter.
  const allowLiveBlur = !theme.isTV;
  const liteMaskedHero = maskedHero && lite;
  const fgFraction = liteMaskedHero ? 1 : foregroundFraction !== undefined ? foregroundFraction : phone ? 1 : foregroundWidth;
  const sharpWidth = width !== undefined && !(phoneTitle || pageWash) ? width * fgFraction : width;
  const sharpHeight = liteMaskedHero && height !== undefined ? Math.round(height * LITE_HERO_SHARP_HEIGHT_RATIO) : height;
  const washWidthFactor = person ? 1.4 : music ? 1.5 : wash && list.length > 1 ? 0.7 : cover ? 1.3 : 1.24;
  const washHeightFactor = person ? 1.4 : music ? 1.5 : cover ? 1.6 : wash ? 1.3 : 1.24;
  const washWidth = width !== undefined ? width * washWidthFactor : undefined;
  const washHeight = height !== undefined ? height * washHeightFactor : undefined;
  const sharp = <Reanimated.View style={[StyleSheet.absoluteFillObject, foregroundStyle]}>
    <Artwork source={foreground} width={sharpWidth} height={sharpHeight} style={StyleSheet.absoluteFillObject} visible={visible} priority={priority} arrivalDurationMs={arrivalDurationMs} shimmer={false} position={position ?? (desktop && treatment === 'title' ? {x: 0.3, y: 0.25} : {x: phone ? 0.38 : 0.5, y: 0.3})}
      onReady={onReady} onError={onError} onStatusChange={onStatusChange}/>
  </Reanimated.View>;
  const fallback = <>
    <Animated.View style={[StyleSheet.absoluteFillObject, {backgroundColor: cover && list.length === 0 ? theme.colors.raised : lite && !cover ? 'transparent' : theme.colors.ink, opacity: fallbackOpacity}]}>
      {lite && !cover ? null : <PaletteWash palette={palette ?? defaultPalette}/>}
    </Animated.View>
  </>;
  const washes = <>
    {list.map((ambient, index) => <View key={ambient.cacheKey} style={[StyleSheet.absoluteFillObject, {
      left: person ? '-20%' : music ? '-25%' : wash && list.length > 1 ? `${(index * 0.68 - 0.25) * 100}%` : '-12%',
      top: person ? '-20%' : music ? '-25%' : wash ? '-30%' : cover ? '-50%' : '-12%', right: undefined, bottom: undefined,
      width: person ? '140%' : music ? '150%' : wash && list.length > 1 ? '70%' : cover ? '130%' : '124%',
      // A wash starts 30 % above its box, so it runs 130 % tall to reach the box's foot: at 124 % it stopped at 94 % and the
      // page showed a hard line there, under the bottom fade's last 6 % (a person's page on a tablet on its side).
      height: person ? '140%' : music ? '150%' : cover ? '160%' : wash ? '130%' : '124%',
      opacity: index === 1 && wash ? 0.34 : alpha,
    }]}>
      <Artwork source={ambient} width={washWidth} height={washHeight} style={StyleSheet.absoluteFillObject} visible={visible} sized priority={priority} arrivalDurationMs={arrivalDurationMs} shimmer={false} onReady={(decoded, cached) => {
        if (index === 0) {
          fallbackOpacity.stopAnimation();
          const duration = lite ? 0 : artworkArrivalDuration(arrivalDurationMs, theme.motion.standard, reduce, Boolean(cached));
          if (duration <= 0) fallbackOpacity.setValue(0);
          else Animated.timing(fallbackOpacity, {toValue: 0, duration, useNativeDriver: true}).start();
          if (!foreground) onReady?.(decoded);
        }
      }} onError={failed => {
        if (ambient.variant === 'ambient-v2') {
          ambientV1Servers.add(new URL(ambient.uri).origin);
          retryAmbient(value => value + 1);
        } else if (!foreground && index === 0) onError?.(failed);
      }}
        onStatusChange={status => {
          if (status === 'error' && ambient.variant === 'ambient-v2') return; // v1 gets its turn first.
          if (index === 0 && status === 'error') {fallbackOpacity.stopAnimation(); fallbackOpacity.setValue(1);}
          if (!foreground && index === 0) onStatusChange?.(status);
        }}
        blurRadius={allowLiveBlur ? wash ? 12 : 8 : undefined}/>
    </View>)}
  </>;
  if (phoneTitle || pageWash) {
    const title = theme.spec.hero.phoneTitle;
    const washBoxHeight = Math.max(height ?? 0, title.wash.height);
    return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {width, height}, style]}>
      <View testID={testID ? `${testID}-wash` : undefined} style={{position: 'absolute', top: 0, left: 0, right: 0, height: washBoxHeight}}>
        <ArtworkAlphaMask leftOpaqueAt={0} bottomOpaqueAt={1 - title.wash.opaqueAt} width={width} height={washBoxHeight}><View style={[StyleSheet.absoluteFillObject, {overflow: 'hidden'}]}>{fallback}{washes}</View></ArtworkAlphaMask>
      </View>
      {phoneTitle && <>
        <ArtworkAlphaMask leftOpaqueAt={0} bottomOpaqueAt={1 - title.artOpaqueAt} width={width} height={height}>{sharp}</ArtworkAlphaMask>
        <OverlayStops id="phone-title-overlay" stops={title.overlay}/>
      </>}
    </View>;
  }
  // Any page/hero wash without a sharp foreground over StandardBackdrop (library/Saved headers, tablet album/artist/book/
  // person/series washes, or heroes with backdrops disabled) dissolves out by alpha to 0 at its box's foot instead of
  // painting solid ink over the lighter teal-navy ambient canvas. On motion.lite (1 GiB Vega/Fire TV), skip RNCMaskedView
  // to avoid JSReactThread ANRs and let the gentle blurred wash span the full canvas over StandardBackdrop.
  if (!foreground && !music && treatment !== 'cover') {
    if (lite) {
      return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {overflow: 'hidden', width, height}, style]}>
        {fallback}{washes}
      </View>;
    }
    return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {width, height}, style]}>
      <ArtworkAlphaMask leftOpaqueAt={0} bottomOpaqueAt={HERO_FADE.washBottomOpaqueAt} width={width} height={height}><View style={[StyleSheet.absoluteFillObject, {overflow: 'hidden'}]}>{fallback}{washes}</View></ArtworkAlphaMask>
    </View>;
  }
  if (phoneHero) return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {overflow: 'hidden', width, height}, style]}>
    <ArtworkAlphaMask leftOpaqueAt={0} bottomOpaqueAt={HERO_FADE.washBottomOpaqueAt} width={width} height={height}><View style={[StyleSheet.absoluteFillObject, {overflow: 'hidden'}]}>{fallback}{washes}</View></ArtworkAlphaMask>
    <View style={[{position: 'absolute', top: 0, right: 0, height: '100%',
      width: foregroundFraction !== undefined ? `${foregroundFraction * 100}%` : '100%', overflow: 'hidden'}, foregroundFrameStyle]}>
      <ArtworkAlphaMask leftOpaqueAt={foregroundFade === 'left' ? theme.spec.hero.mask.leftOpaqueAt : 0} bottomOpaqueAt={HERO_FADE.phoneHeroBottomOpaqueAt} width={sharpWidth} height={height}>{sharp}</ArtworkAlphaMask>
    </View>
    <OverlayStops id="phone-hero-overlay" stops={PHONE_HERO_OVERLAY}/>
  </View>;
  // Wide tablet & TV heroes (Home, Title, Collection):
  // - Full tier: wash, foreground art, and the left readability scrim all dissolve smoothly to alpha 0 before the hero's
  //   foot and left edge so StandardBackdrop continues underneath with zero seam.
  // - Lite tier (1 GiB Fire TV Vega OS / low-RAM Android TV): avoids RNCMaskedView (which stalls JSReactThread into ANR
  //   on Vega) and spans the sharp backdrop across the full width (zero left cutoff) with a single static <Svg> dual
  //   LinearGradient overlay that dissolves seamlessly to ink across the full 1080p canvas (zero horizon seam).
  if (maskedHero) {
    if (lite) {
      return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {overflow: 'hidden', width, height}, style]}>
        {fallback}{washes}
        <View style={[{position: 'absolute', top: 0, left: 0, right: 0, height: `${LITE_HERO_SHARP_HEIGHT_RATIO * 100}%`, overflow: 'hidden'}, foregroundFrameStyle]}>
          {sharp}
        </View>
        <LiteHeroSvgScrims width={width} height={height}/>
      </View>;
    }
    return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {overflow: 'hidden', width, height}, style]}>
      <ArtworkAlphaMask leftOpaqueAt={0} bottomOpaqueAt={HERO_FADE.washBottomOpaqueAt} width={width} height={height}><View style={[StyleSheet.absoluteFillObject, {overflow: 'hidden'}]}>{fallback}{washes}</View></ArtworkAlphaMask>
      <View style={[{position: 'absolute', top: 0, right: 0, height: '100%',
        width: foregroundFraction !== undefined ? `${foregroundFraction * 100}%` : `${foregroundWidth * 100}%`, overflow: 'hidden'}, foregroundFrameStyle]}>
        <ArtworkAlphaMask leftOpaqueAt={theme.spec.hero.mask.leftOpaqueAt} bottomOpaqueAt={HERO_FADE.foregroundBottomOpaqueAt} width={sharpWidth} height={height}>{sharp}</ArtworkAlphaMask>
      </View>
      <ArtScrims phone={false} side={false} bottom={false} tvSide tvSideBottomFade={HERO_FADE.sideScrimBottomFade} width={width} height={height}/>
    </View>;
  }
  return <View pointerEvents="none" accessible={false} testID={testID} style={[StyleSheet.absoluteFillObject, {overflow: 'hidden', width, height}, style]}>
    {fallback}{washes}
    {foreground ? <View style={[{position: 'absolute', top: 0, right: 0, height: '100%',
      width: foregroundFraction !== undefined ? `${foregroundFraction * 100}%` : phone ? '100%' : `${foregroundWidth * 100}%`}, foregroundFrameStyle]}>
      <>{sharp}<ArtScrims phone={phone} side={!phone || foregroundFade === 'left'} bottomAt={phone ? theme.spec.hero.mask.phoneBottomOpaqueAt : theme.spec.hero.mask.bottomOpaqueAt} phoneOverlay={phone}/></>
    </View> : null}
    {music ? <MusicScrims/> : <ArtScrims phone={phone} side={false} bottomAt={cover ? 0.7 : 0.42}/>}
  </View>;
}
