import {PreviewText} from './PreviewText';
import React, {createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {AppState, Text, View, type LayoutChangeEvent, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';
import Animated, {cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withDelay, withTiming, type SharedValue, type WithTimingConfig} from 'react-native-reanimated';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {heroSpec} from '@portico/design';
import type {FactPart} from '../../../../../packages/client-core/src/presentation/kit-model';
import {useTheme} from '../theme';
import {Focusable} from '../controls/Focusable';
import {focusTestID} from '../focus/registry';
import {useMotion} from '../useMotion';
import {useOverlayOpen} from '../overlays/OverlayHost';
import {Lockup} from './Lockup';
import {HeroTitleLogo} from './HeroTitleLogo';
import {curateHeroFacts} from './cinematic';
import {useFrameMetrics} from '../frames/metrics';
import {createArtworkReadiness, createRotationClock} from './model';
import type {ArtworkRenderContext, HeroCandidate, LayoutVariant, ThumbnailRenderContext} from './types';

/** The highest a hero's words may reach, from the hero's top: under the safe area and any bar drawn over the hero. A frame
 * that draws a hero sets it (BrowseFrame's Home adds its wordmark bar); without it the words start a header gap under the safe
 * area, so a kicker never sits tight under the status bar. */
export const HeroWordsTop = createContext<number | undefined>(undefined);

/** The overview's lines after the hero's words measured `top` from the hero's top: one fewer while they sit above `wordsTop`. */
export function heroOverviewLines(top: number, wordsTop: number, lines: number): number {
  return top < wordsTop && lines > 0 ? lines - 1 : lines;
}

export type HeroProps<T extends HeroCandidate> = {
  candidates: readonly T[];
  activeIndex?: number;
  onIndexChange?: (index: number) => void;
  active?: boolean;
  visible?: boolean;
  reducedMotion?: boolean;
  /** TV spotlight rotates only while one of its actual controls has focus. */
  heroFocused?: boolean;
  variant?: LayoutVariant;
  renderArtwork: (entry: T, context: ArtworkRenderContext) => ReactNode;
  renderActions: (entry: T) => ReactNode;
  renderMetadata?: (entry: T) => ReactNode;
  renderReason?: (entry: T) => ReactNode;
  renderAfterCopy?: (entry: T) => ReactNode;
  renderThumbnail?: (entry: T, context: ThumbnailRenderContext) => ReactNode;
  onArtworkError?: (error: unknown, entry: T) => void;
  /** The currently staged artwork decoded; presentation consumers may cover prior art now. */
  onArtworkReady?: (entry: T) => void;
  showOverview?: boolean;
  height?: number;
  copyTop?: number;
  /** A drawn sideways composition: the copy sits at this inset and width, left aligned, over a hero whose artwork owns the other side. Every number comes from the frame. */
  copySide?: Readonly<{inset: number; width: number; bottom: number}>;
  /** Optional composition metrics for native tablets; defaults retain each existing recipe. */
  copyStyle?: StyleProp<ViewStyle>;
  reasonTextStyle?: StyleProp<TextStyle>;
  metadataStyle?: StyleProp<ViewStyle>;
  overviewTextStyle?: StyleProp<TextStyle>;
  dotsStyle?: StyleProp<ViewStyle>;
  thumbnailSize?: Readonly<{width: number; height: number; labelSize?: number; bottom?: number; gap?: number; right?: number}>;
  /** The drawn lockup column for one composition, as one coherent size/lineHeight/tracking triple. */
  lockupStyle?: StyleProp<TextStyle>;
  longLockupStyle?: StyleProp<TextStyle>;
  style?: StyleProp<ViewStyle>;
  testID?: string;
};

/** `runtimeChip`: Home's hero outlines the runtime too (mock.html home); a title page draws it as plain text (phone-detail d1,
 * desktop-detail f1, f2). */
/** Set by a frame whose head is centred (a stacked title page): the facts under it centre too, also when they wrap. */
export const HeroFactsCentred = createContext(false);

export function HeroMetadata({facts, centered: given, runtimeChip: _runtimeChip = false, children}: {facts: readonly FactPart[]; centered?: boolean; runtimeChip?: boolean; children?: ReactNode}) {
  const theme = useTheme(), frameCentred = useContext(HeroFactsCentred), centered = given ?? frameCentred;
  const curated = curateHeroFacts(facts, theme.form === 'phone' ? 2 : 3);
  const gap = theme.isTV ? 12 : 8;
  return <View style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: centered ? 'center' : 'flex-start', columnGap: gap, rowGap: heroSpec.facts.rowGap[theme.column]}}>
    {/* Pill badges are reserved strictly for official content ratings; other facts flow with subtle middot separators. */}
    {curated.map((fact, index) => {
      const prev = index > 0 ? curated[index - 1] : undefined;
      const showDot = !!prev && !prev.badge && !fact.badge;
      return <React.Fragment key={fact.id}>
        {showDot && <Text accessible={false} importantForAccessibility="no-hide-descendants" style={[theme.type.meta, {includeFontPadding: false, color: theme.colors.textTertiary, opacity: 0.65}]}>·</Text>}
        <Text style={[fact.badge ? theme.type.tag : theme.type.meta, {includeFontPadding: false, color: fact.badge || fact.id === 'year' || fact.role === 'identity' ? theme.colors.text : theme.colors.textSecondary, fontFamily: fact.id === 'year' || fact.role === 'identity' ? theme.type.bodyStrong.fontFamily : (fact.badge ? theme.type.tag : theme.type.meta).fontFamily},
          fact.badge && {paddingHorizontal: theme.space.tight, paddingVertical: theme.space.hairline, borderWidth: theme.space.hairline, borderColor: `${theme.colors.text}47`, borderRadius: theme.baseRadii.control / 2, overflow: 'hidden'}]}>{fact.text}</Text>
      </React.Fragment>;
    })}
    {children}
  </View>;
}

/** A continuing title's place in the facts row (final3-tv-01, web `HeroProgress`): a short track and the time left, bold. */
export function HeroProgress({progress, remaining}: {progress: number; remaining: string}) {
  const theme = useTheme(), value = Math.max(0, Math.min(1, progress));
  return <View style={{flexDirection: 'row', alignItems: 'center', gap: theme.isTV ? 14 : 10}}>
    <View accessible={false} style={{width: theme.isTV ? 160 : 120, height: theme.isTV ? 6 : 4, borderRadius: 6, overflow: 'hidden', backgroundColor: `${theme.colors.text}38`}}><View style={{width: `${value * 100}%`, height: '100%', backgroundColor: theme.colors.accentStrong}}/></View>
    <Text style={[theme.type.meta, {includeFontPadding: false, color: theme.colors.text, fontFamily: theme.type.bodyStrong.fontFamily}]}>{remaining}</Text>
  </View>;
}

type LayerProps<T extends HeroCandidate> = {
  entry: T; shown: boolean; pending: boolean; fade: 'hero' | 'slow'; reducedMotion?: boolean; visible?: boolean;
  ready: () => void; failed: (error?: unknown) => void; departed: () => void;
  renderArtwork: HeroProps<T>['renderArtwork'];
};

function HeroLayer<T extends HeroCandidate>({entry, shown, pending, fade, ready, failed, departed, visible = true, renderArtwork, reducedMotion}: LayerProps<T>) {
  const motion = useMotion(), opacity = useSharedValue(0), drift = useSharedValue<number>(heroSpec.rotation.driftScaleFrom);
  const reduced = motion.reduce || !!reducedMotion;
  useEffect(() => {
    opacity.value = withTiming(shown ? 1 : 0, {...motion.timing(fade), ...(reduced ? {duration: heroSpec.rotation.reducedMs} : {})}, finished => {
      if (finished && !shown && !pending) runOnJS(departed)();
    });
    return () => cancelAnimation(opacity);
  }, [departed, fade, motion, opacity, pending, reduced, shown]);
  useEffect(() => {
    drift.value = reduced || motion.effects?.drift === false || fade !== 'hero' ? 1 : shown ? withTiming(1, {...motion.timing('hero'), duration: heroSpec.rotation.driftMs}) : heroSpec.rotation.driftScaleFrom;
    return () => cancelAnimation(drift);
  }, [drift, fade, motion, reduced, shown]);
  const layerStyle = useAnimatedStyle(() => ({opacity: opacity.value}));
  const foregroundStyle = useAnimatedStyle<ViewStyle>(() => ({transform: [{scale: drift.value}]}));
  return <Animated.View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, layerStyle]}>
    {renderArtwork(entry, {onReady: ready, onError: failed, visible, active: shown, foregroundStyle})}
  </Animated.View>;
}

type CopyProps<T extends HeroCandidate> = Omit<HeroProps<T>, 'candidates' | 'activeIndex' | 'onIndexChange'> & {entry: T; fade: 'hero' | 'slow'; wordsOnly?: boolean};

function CopyPart({identity, step, stagger, translate, timing, children, still = false}: {still?: boolean; identity: string; step: number; stagger: number; translate: number; timing: WithTimingConfig; children: ReactNode}) {
  const words = useSharedValue(still ? 1 : 0);
  useLayoutEffect(() => {
    if (still) {words.value = 1; return;}
    words.value = 0;
    words.value = withDelay(step * stagger, withTiming(1, timing));
    return () => cancelAnimation(words);
  }, [identity, stagger, step, still, timing, words]);
  const style = useAnimatedStyle(() => ({opacity: words.value, transform: [{translateY: (1 - words.value) * translate}]}));
  return <Animated.View pointerEvents="box-none" style={style}>{children}</Animated.View>;
}

/** One actual copy/control tree keeps native TV focus while the artwork layers crossfade. */
function HeroCopy<T extends HeroCandidate>({entry, fade, variant, renderActions, renderMetadata, renderReason, renderAfterCopy, showOverview = true, copyTop, copySide, copyStyle, reasonTextStyle, metadataStyle, overviewTextStyle, lockupStyle, longLockupStyle, reducedMotion, wordsOnly = false}: CopyProps<T>) {
  const theme = useTheme(), motion = useMotion();
  const reduced = motion.reduce || !!reducedMotion;
  const phone = variant === 'phone-app' || variant === 'phone-web' || (!variant && theme.layoutMode === 'phone'), tv = variant === 'tv' || (!variant && theme.isTV);
  const timing = useMemo(() => {
    const base = motion.timing('standard');
    return {...base, duration: reduced ? heroSpec.rotation.reducedMs : fade === 'hero' ? heroSpec.rotation.copyMs : (theme.motion?.standard ?? base.duration)};
  }, [fade, motion, reduced, theme.motion?.standard]);
  // kit.css draws .actions at 12 px (18 px under .tv); the phone/tablet spec column said 10.
  const actionsGap = theme.isTV ? 18 : 12;
  const side = !!copySide;
  // A long title in a short hero (two lines of 58 on the landscape tablet) lifted the words under the status bar. The words
  // never rise past the frame's line: while the block measures above it, the overview gives way a line at a time (3, 2, 1,
  // none); the title, facts and actions keep their place. Each title starts again from its full overview. With no overview
  // left to give, the title takes its long size, so a two-line title never runs off the top.
  const insets = useSafeAreaInsets(), frame = useFrameMetrics(), wordsTop = useContext(HeroWordsTop) ?? insets.top + frame.headerGap, [squeeze, setSqueeze] = useState<{id: string; lines: number; long?: boolean}>();
  const overviewLines = tv ? 2 : squeeze?.id === entry.id ? squeeze.lines : 3, shrunk = squeeze?.id === entry.id && !!squeeze.long;
  const longTitle = !!entry.long || shrunk;
  const fit = copyTop !== undefined || tv ? undefined : (event: LayoutChangeEvent) => {
    const top = event.nativeEvent.layout.y, lines = heroOverviewLines(top, wordsTop, overviewLines);
    const shrink = !shrunk && lines === overviewLines && !(showOverview && !phone && !!entry.overview && overviewLines > 0) && top < wordsTop;
    if (lines !== overviewLines || shrink) setSqueeze({id: entry.id, lines, long: shrunk || shrink});
  };
  const partProps = {still: wordsOnly, identity: entry.id, stagger: reduced || fade !== 'hero' ? 0 : heroSpec.rotation.copyStaggerMs, translate: reduced || tv || phone ? 0 : heroSpec.rotation.copyTranslate, timing};
  let step = 0;
  return <View onLayout={fit} style={[copySide ? {position: 'absolute', left: copySide.inset, right: undefined, width: copySide.width, top: undefined, bottom: copySide.bottom}
    : {position: 'absolute', left: tv ? (theme.layout?.gutter.tv ?? theme.gutter ?? 0) : phone ? (theme.layout?.gutter.phone ?? theme.gutter ?? 0) : (theme.gutter ?? 0),
      right: phone ? (theme.layout?.gutter.phone ?? theme.gutter ?? 0) : undefined, width: phone ? undefined : tv ? heroSpec.copy.width.tv : heroSpec.copy.width.web,
      top: copyTop ?? (tv ? 220 : undefined), bottom: copyTop !== undefined || tv ? undefined : phone ? heroSpec.copy.homeBottom.phone : heroSpec.copy.homeBottom.web}, copyStyle]}>
    {(renderReason || entry.reason) ? <CopyPart {...partProps} step={step++}>{renderReason ? renderReason(entry) : <Text style={[theme.type.eyebrow, {includeFontPadding: false, textAlign: side ? 'left' : phone ? 'center' : 'left', color: theme.colors.accentStrong, marginBottom: phone ? 8 : tv ? 16 : 14}, reasonTextStyle]}>{entry.reason}</Text>}</CopyPart> : null}
    <CopyPart {...partProps} step={step++}>
      {entry.logo
        ? <HeroTitleLogo title={entry.title} logo={entry.logo} logoDimensions={entry.logoDimensions} align={side ? 'left' : phone ? 'center' : 'left'} variant={variant} long={longTitle} lines={tv ? 2 : undefined}
            lockupStyle={[{textAlign: side ? 'left' : phone ? 'center' : 'left'}, lockupStyle, longTitle && longLockupStyle]}
            style={{marginBottom: phone ? 10 : tv ? 22 : 20}} />
        : <Lockup title={entry.title} long={longTitle} variant={variant} lines={tv ? 2 : undefined} style={[{textAlign: side ? 'left' : phone ? 'center' : 'left', marginBottom: phone ? 10 : tv ? 22 : 20}, lockupStyle, longTitle && longLockupStyle]} />}
    </CopyPart>
    {(renderMetadata || entry.facts?.length) ? <CopyPart {...partProps} step={step++}><View style={[{marginBottom: phone ? 18 : tv ? 18 : 16}, metadataStyle]}>{renderMetadata ? renderMetadata(entry) : <HeroMetadata runtimeChip facts={entry.facts ?? []} centered={side ? false : phone} />}</View></CopyPart> : null}
    {showOverview && !phone && entry.overview && overviewLines > 0 ? <CopyPart {...partProps} step={step++}><PreviewText lines={overviewLines} text={entry.overview} style={[theme.type.synopsis, {includeFontPadding: false, color: theme.colors.textSecondary, maxWidth: tv ? 800 : 540, marginBottom: tv ? 30 : 28}, overviewTextStyle]}/></CopyPart> : null}
    {/* tv-focus F-HOME-11: on TV the controls hold native focus through a rotation, so they
        never re-fade; only their labels change in place. Every other layout keeps the stagger. */}
    {!wordsOnly && <CopyPart {...partProps} still={tv} step={step++}><View style={{flexDirection: 'row', alignItems: 'center', justifyContent: side ? 'flex-start' : phone ? 'center' : 'flex-start', gap: actionsGap}}>{renderActions(entry)}</View></CopyPart>}
    {!wordsOnly && renderAfterCopy && <CopyPart {...partProps} still={tv} step={step}>{renderAfterCopy(entry)}</CopyPart>}
  </View>;
}

/** Only words are retained: no action renderer or trailing interactive tree is called. */
function OutgoingHeroWords<T extends HeroCandidate>({retire, ...props}: CopyProps<T> & {retire: () => void}) {
  const motion = useMotion(), opacity = useSharedValue(1);
  const reduce = motion.reduce || !!props.reducedMotion;
  useLayoutEffect(() => {
    opacity.value = withTiming(0, {...motion.timing('standard'), duration: reduce ? heroSpec.rotation.reducedMs : heroSpec.rotation.copyMs}, finished => {if (finished) runOnJS(retire)();});
    return () => cancelAnimation(opacity);
  }, [motion, opacity, reduce, retire]);
  const style = useAnimatedStyle(() => ({opacity: opacity.value}));
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, style]}>
    <HeroCopy {...props} wordsOnly/>
  </Animated.View>;
}

type StagedEntry<T> = Readonly<{entry: T; generation: number}>;

type StagedLayerProps<T extends HeroCandidate> = Omit<LayerProps<T>, 'entry' | 'ready' | 'failed' | 'departed'> & {
  layer: StagedEntry<T>; ready: (generation: number) => void; failed: (generation: number, error?: unknown) => void; departed: (generation: number) => void;
};
function StagedHeroLayer<T extends HeroCandidate>({layer, ready, failed, departed, ...props}: StagedLayerProps<T>) {
  const generation = layer.generation;
  const decoded = useCallback(() => ready(generation), [generation, ready]);
  const decodeFailed = useCallback((error?: unknown) => failed(generation, error), [failed, generation]);
  const faded = useCallback(() => departed(generation), [departed, generation]);
  return <HeroLayer {...props} entry={layer.entry} ready={decoded} failed={decodeFailed} departed={faded} />;
}

/** The shown foreground and one actual incoming foreground are the only mounted layers. */
export function HeroSurface<T extends HeroCandidate>({entry, fade = 'hero', ...props}: Omit<HeroProps<T>, 'candidates' | 'activeIndex' | 'onIndexChange'> & {entry: T | undefined; fade?: 'hero' | 'slow'}) {
  const [layers, setLayers] = useState<readonly StagedEntry<T>[]>(() => entry ? [{entry, generation: 1}] : []), [shown, setShown] = useState<number>();
  const layersRef = useRef(layers), shownRef = useRef(shown), target = useRef<number | undefined>(entry ? 1 : undefined), generation = useRef(entry ? 1 : 0);
  const onErrorRef = useRef(props.onArtworkError), onReadyRef = useRef(props.onArtworkReady);
  onReadyRef.current = props.onArtworkReady;
  onErrorRef.current = props.onArtworkError;
  shownRef.current = shown; layersRef.current = layers;
  const [gate] = useState(() => {
    const readiness = createArtworkReadiness<number>(setShown, (failedGeneration, error) => {
      const failedLayer = layersRef.current.find(layer => layer.generation === failedGeneration);
      if (failedGeneration !== shownRef.current) setLayers(current => current.filter(layer => layer.generation !== failedGeneration));
      if (failedLayer) onErrorRef.current?.(error, failedLayer.entry);
    });
    if (entry) readiness.stage(1);
    return readiness;
  });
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
    // A fading-out former target is remounted as a fresh incoming foreground.
    // Its old decode callback cannot reveal this new generation.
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
  const failed = useCallback((layerGeneration: number, error: unknown) => {if (target.current === layerGeneration) gate.error(layerGeneration, error);}, [gate]);
  const departed = useCallback((layerGeneration: number) => {
    if (target.current === layerGeneration || shownRef.current === layerGeneration) return;
    setLayers(current => current.filter(layer => layer.generation !== layerGeneration));
  }, []);
  const shownLayer = layers.find(layer => layer.generation === shown);
  // Render the initial entry's copy immediately instead of leaving the hero text and buttons blank
  // until remote backdrop decode finishes; transitions between entries still wait for shownLayer.
  const copyLayer = shownLayer ?? layers[0];
  const theme = useTheme();
  const tv = props.variant === 'tv' || (!props.variant && theme.isTV);
  const lastCopy = useRef<StagedEntry<T> | undefined>(undefined);
  const [outgoing, setOutgoing] = useState<StagedEntry<T>>();
  useLayoutEffect(() => {
    const previous = lastCopy.current;
    lastCopy.current = copyLayer;
    if (!copyLayer || !tv) {setOutgoing(undefined); return;}
    if (previous && previous.generation !== copyLayer.generation) setOutgoing(previous);
  }, [copyLayer, tv]);
  const retireWords = useCallback(() => {setOutgoing(current => current?.generation === outgoing?.generation ? undefined : current);}, [outgoing?.generation]);
  return <>{layers.map(layer => <StagedHeroLayer key={`${layer.entry.id}:${layer.generation}`} layer={layer} renderArtwork={props.renderArtwork} visible={props.visible} reducedMotion={props.reducedMotion}
    shown={shown === layer.generation} pending={target.current === layer.generation && shown !== layer.generation} ready={ready} failed={failed} departed={departed} fade={fade} />)}
    {outgoing && <OutgoingHeroWords key={outgoing.generation} {...props} entry={outgoing.entry} fade={fade} retire={retireWords}/>}
    {copyLayer && <HeroCopy {...props} entry={copyLayer.entry} fade={fade} />}
  </>;
}

function HeroThumbnail<T extends HeroCandidate>({entry, index, active, visible, progress, render, onPress, testID, size}: {testID?: string; size?: HeroProps<T>['thumbnailSize'];
  entry: T; index: number; active: boolean; visible: boolean; progress: SharedValue<number>;
  render: NonNullable<HeroProps<T>['renderThumbnail']>; onPress: () => void;
}) {
  const theme = useTheme(), [hovered, setHovered] = useState(false), [focused, setFocused] = useState(false);
  const width = size?.width ?? heroSpec.thumbnail.width, height = size?.height ?? heroSpec.thumbnail.height;
  const fill = useAnimatedStyle(() => ({transform: [{translateX: (progress.value - 1) * width / 2}, {scaleX: progress.value}]}));
  return <Focusable testID={testID} focusTreatment="none" accessibilityRole="button" accessibilityLabel={entry.title} accessibilityState={{selected: active}} onPress={onPress}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={{width, opacity: active ? 1 : hovered ? heroSpec.thumbnail.hoverOpacity : heroSpec.thumbnail.opacity}}>
    <View style={{width, height, borderRadius: heroSpec.thumbnail.radius, overflow: 'hidden'}}>{render(entry, {index, active, visible})}</View>
    {focused && <View pointerEvents="none" style={{position: 'absolute', left: -6, right: -6, top: -6, height: height + 12, borderRadius: heroSpec.thumbnail.radius + 6, borderWidth: theme.spec.focus.ringWidth.phone, borderColor: theme.colors.focus}} />}
    <View style={{marginTop: heroSpec.thumbnail.progressGap, height: heroSpec.thumbnail.progressHeight, borderRadius: 3, overflow: 'hidden', backgroundColor: `${theme.colors.text}2E`}}>
      {active && <Animated.View style={[{height: heroSpec.thumbnail.progressHeight, backgroundColor: theme.colors.text}, fill]} />}
    </View>
    <Text numberOfLines={1} style={[theme.type.thumbnailLabel, size?.labelSize === undefined ? undefined : {fontSize: size.labelSize * theme.textScale}, {marginTop: heroSpec.thumbnail.labelGap, color: theme.colors.textSecondary}]}>{entry.title}</Text>
  </Focusable>;
}

export function Hero<T extends HeroCandidate>({candidates, activeIndex, onIndexChange, active = true, visible = true, reducedMotion = false, heroFocused = false, variant, height, style, testID, ...props}: HeroProps<T>) {
  const theme = useTheme(), motion = useMotion(), [localIndex, setLocalIndex] = useState(0), [appVisible, setAppVisible] = useState(AppState.currentState === 'active'), [hovered, setHovered] = useState(false), [controlFocused, setControlFocused] = useState(false);
  const index = Math.max(0, Math.min(candidates.length - 1, activeIndex ?? localIndex));
  const tv = variant === 'tv' || (!variant && theme.isTV), phone = variant === 'phone-app' || variant === 'phone-web' || (!variant && theme.layoutMode === 'phone');
  const desktop = variant === 'desktop' || (!variant && theme.layoutMode === 'desktop');
  const renderThumbnail = props.renderThumbnail;
  const candidateId = candidates[index]?.id;
  // A replacement at the same index owns a fresh dwell clock.
  const rotation = useMemo(() => ({index, id: candidateId, clock: createRotationClock(heroSpec.rotation.intervalMs)}), [index, candidateId]), progress = useSharedValue(0);
  const rotationRun = useRef<object | undefined>(undefined);
  const change = useCallback((next: number) => {rotation.clock.reset(); progress.value = 0; if (activeIndex === undefined) setLocalIndex(next); onIndexChange?.(next);}, [activeIndex, rotation, onIndexChange, progress]);
  useEffect(() => {const subscription = AppState.addEventListener('change', next => setAppVisible(next === 'active')); return () => subscription.remove();}, []);
  const [touching, setTouching] = useState(false), overlayOpen = useOverlayOpen();
  // A menu opened from the hero (Hold OK) names the title it was opened on, so the hero holds still under it.
  const canRotate = candidates.length > 1 && active && visible && appVisible && !overlayOpen && !motion.reduce && motion.effects?.drift !== false && !reducedMotion && !hovered && !touching && (tv ? heroFocused : !controlFocused);
  useEffect(() => {progress.value = 0;}, [rotation, progress]);
  useEffect(() => {
    if (!canRotate) return;
    const owner = rotationRun, run = {rotation, animation: progress};
    owner.current = run;
    const remaining = run.rotation.clock.resume(Date.now());
    run.animation.value = withTiming(1, {...motion.timing('hero', 'linear'), duration: remaining});
    const timer = setTimeout(() => {if (owner.current === run) change((run.rotation.index + 1) % candidates.length);}, remaining);
    return () => {
      clearTimeout(timer);
      if (owner.current !== run) return;
      owner.current = undefined;
      run.rotation.clock.pause(Date.now());
      cancelAnimation(run.animation);
    };
  }, [canRotate, candidates.length, change, rotation, motion, progress]);
  const dots = candidates.length > 1 ? <View style={[{marginTop: tv ? 34 : heroSpec.phoneDots.marginTop, flexDirection: 'row', justifyContent: props.copySide || !phone ? 'flex-start' : 'center', gap: tv ? 10 : heroSpec.phoneDots.gap}, props.dotsStyle]}>
    {candidates.map((candidate, i) => tv ? <View key={candidate.id} style={{width: i === index ? 34 : 10, height: 10, borderRadius: 5, backgroundColor: i === index ? theme.colors.text : `${theme.colors.text}47`}} /> : <Focusable testID={testID ? focusTestID(testID, JSON.stringify(['candidate', candidate.id])) : undefined} focusTreatment="none" key={candidate.id} accessibilityRole="button" accessibilityLabel={candidate.title} accessibilityState={{selected: i === index}} onPress={() => change(i)} hitSlop={8}>
      <View style={{width: i === index ? heroSpec.phoneDots.activeWidth : heroSpec.phoneDots.size, height: heroSpec.phoneDots.size, borderRadius: 3, backgroundColor: i === index ? theme.colors.text : `${theme.colors.text}4D`}} />
    </Focusable>)}
  </View> : null;
  return <View testID={testID} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
    {...(tv ? {} : {onTouchStart: () => setTouching(true),
      onTouchEnd: (event: {nativeEvent: {touches: readonly unknown[]}}) => {if (event.nativeEvent.touches.length === 0) setTouching(false);},
      onTouchCancel: () => setTouching(false)})}
    onFocus={() => setControlFocused(true)} onBlur={() => setControlFocused(false)}
    style={[{height: height ?? (variant === 'phone-web' ? heroSpec.mobileWeb.homeHeight : variant === 'desktop' ? heroSpec.homeHeight.web : heroSpec.homeHeight[theme.column]), position: 'relative'}, style]}>
    <HeroSurface {...props} entry={candidates[index]} variant={variant} active={active} visible={visible && appVisible} reducedMotion={reducedMotion} heroFocused={heroFocused}
      renderAfterCopy={entry => <>{props.renderAfterCopy?.(entry)}{!desktop && dots}</>} />
    {desktop && renderThumbnail && <View style={{position: 'absolute', right: props.thumbnailSize?.right ?? theme.gutter, bottom: props.thumbnailSize?.bottom ?? heroSpec.thumbnail.bottom, flexDirection: 'row', gap: props.thumbnailSize?.gap ?? heroSpec.thumbnail.gap}}>
      {candidates.map((candidate, i) => <HeroThumbnail testID={testID ? focusTestID(testID, JSON.stringify(['thumbnail', candidate.id])) : undefined} key={candidate.id} entry={candidate} index={i} active={index === i} visible={visible && appVisible} progress={progress} render={renderThumbnail} size={props.thumbnailSize} onPress={() => change(i)} />)}
    </View>}
  </View>;
}
