import React, {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {findNodeHandle, Platform, Text, TVFocusGuideView, View} from 'react-native';
import {useTVKeyEvent} from '../../platform/tv-keys';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {clockText} from '../../../../../packages/client-core/src/presentation/kit-model/text';
import {AmbientArt, Artwork} from '../artwork';
import {Button, Focusable} from '../controls';
import {Icon, type IconName} from '../Icon';
import {useTheme} from '../theme';
import {focusTestID, type FocusHost, type FocusRegistry, type FocusSnapshot} from '../focus/registry';
import {FocusRegion, TV_MINI_PLAYER_REGION, useOptionalFocusRegistry} from '../focus';
import {useMotion} from '../useMotion';
import {BlurView, glassRecipe} from '../../platform/native-blur';
import {registerOverlayKeys} from '../../platform/overlay-keys';
import {commandAllowed, dockCommand, listeningTransportAction, playbackPosition, progressOf, seekBounds, seekTo} from './model';
import {alpha, DockFacts, dockStyles as s, dockType, LevelMeter} from './visual';
import type {DockAction, DockProgressSource, DockRenderOccupant, DockRenderProps} from './types';
import {registerBack} from '../navigation/back';

const noProgressSubscribe = () => () => {};
const isLiveProgressSource = (value: DockProgressSource | undefined): value is DockProgressSource =>
  !!value && typeof value.subscribe === 'function' && typeof value.getPositionSeconds === 'function';

/** Isolated progress strip for the quiet TV top-right pill so 2-4 Hz ticks never re-render NowPlayingCard. */
function NowPlayingQuietProgress({occupant, progressSource, playing}: {occupant: DockRenderOccupant; progressSource?: DockProgressSource; playing: boolean}) {
  const theme = useTheme(), liveSource = isLiveProgressSource(progressSource) ? progressSource : undefined;
  const readProgress = useCallback(() => {
    if (!liveSource) return progressOf(occupant);
    const bounds = seekBounds(occupant);
    if (!bounds) return undefined;
    const span = bounds.end - bounds.start;
    return span > 0 ? Math.max(0, Math.min(1, (liveSource.getPositionSeconds() - bounds.start) / span)) : 0;
  }, [occupant, liveSource]);
  const progress = useSyncExternalStore(liveSource ? liveSource.subscribe : noProgressSubscribe, readProgress);
  if (progress === undefined) return null;
  return <View pointerEvents="none" style={{position: 'absolute', left: 0, right: 0, bottom: 0, height: 4, backgroundColor: alpha(theme.colors.text, .14)}}>
    <View style={{height: 4, width: `${progress * 100}%`, backgroundColor: playing ? theme.colors.accentStrong : alpha(theme.colors.text, .5)}}/>
  </View>;
}

/** Isolated seek bar + time read-outs for the expanded TV Now Playing flyout. */
function NowPlayingExpandedSeek({occupant, progressSource, bounds, testID, visible, seek, fold, onFocusChange, seekWidth}: {
  occupant: DockRenderOccupant; progressSource?: DockProgressSource; bounds: Readonly<{start: number; end: number}> | undefined;
  testID?: string; visible: boolean; seek: (value: number) => void; fold: () => void;
  onFocusChange: (focused: boolean) => void; seekWidth: React.MutableRefObject<number>;
}) {
  const theme = useTheme(), t = defaultI18n.t, p = occupant.presentation;
  const liveSource = isLiveProgressSource(progressSource) ? progressSource : undefined;
  const readPosition = useCallback(
    () => liveSource ? liveSource.getPositionSeconds() : playbackPosition(occupant),
    [occupant, liveSource],
  );
  const position = useSyncExternalStore(liveSource ? liveSource.subscribe : noProgressSubscribe, readPosition);
  const progress = bounds && bounds.end > bounds.start ? Math.max(0, Math.min(1, (position - bounds.start) / (bounds.end - bounds.start))) : undefined;
  return <>
    <Focusable testID={controlID(testID, 'seek')} accessibilityRole="adjustable" accessibilityLabel={t('player.position')} focusRadius={8} disabled={!visible || !p.capabilities.seek || !bounds}
      accessibilityValue={{min: bounds?.start, max: bounds?.end, now: position, text: clockText(position)}}
      accessibilityActions={[{name: 'increment'}, {name: 'decrement'}]} onAccessibilityAction={event => seek(readPosition() + (event.nativeEvent.actionName === 'decrement' ? -p.skipBackSeconds : p.skipForwardSeconds ?? p.skipBackSeconds))}
      onFocus={() => onFocusChange(true)} onBlur={() => onFocusChange(false)} onLongPressAction={fold} onLayout={event => {seekWidth.current = event.nativeEvent.layout.width;}}
      onPress={event => {if (bounds) seek(bounds.start + Math.max(0, Math.min(1, event.nativeEvent.locationX / seekWidth.current)) * (bounds.end - bounds.start));}}
      style={{height: 8, borderRadius: 8, marginTop: 28, backgroundColor: alpha(theme.colors.text, .2)}}>
      {progress !== undefined && <View pointerEvents="none" style={{height: 8, borderRadius: 8, width: `${progress * 100}%`, backgroundColor: theme.colors.text}}/>}
    </Focusable>
    <View style={{flexDirection: 'row', justifyContent: 'space-between', marginTop: 10}}>{[position, p.durationSeconds].map((seconds, index) => <Text key={index} style={[dockType(theme, 20, 600), {color: theme.colors.textTertiary, fontVariant: ['tabular-nums']}]}>{clockText(seconds)}</Text>)}</View>
  </>;
}

export type NowPlayingCardProps = DockRenderProps & {
  expanded?: boolean;
  /** True while the TV navigation rail is expanded; shifts and hides the quiet top-right pill so it never overlaps page tabs. */
  railExpanded?: boolean;
  onExpandedChange: (expanded: boolean) => void;
  returnFocusRef?: React.RefObject<View | null>;
};

// Page-local glass surfaces; all brand colours use Theme.
const sourceSurfaces = {quiet: '#09131b', expanded: '#0f1d28'} as const;
const tvRailShiftPx = 270;

/** Where focus has been outside the mini player, latest first, per focus registry: the card leaves the screen while Now
 * Playing is open, and what it knew has to be there when it comes back. */
const visited = new WeakMap<FocusRegistry, readonly FocusSnapshot[]>();
/** The control Down from the mini player goes to: the latest one focus was on that is still there to take it. The card
 * floats over a page as tall as the screen, so Android finds nothing below it by position. */
function controlBelow(registry: FocusRegistry): FocusHost | undefined {
  const open = (id: string | undefined): boolean => {
    for (const seen = new Set<string>(); id !== undefined && !seen.has(id); id = registry.config(id)?.parent) {
      seen.add(id);
      const config = registry.config(id);
      if (!config || config.enabled === false) return false;
    }
    return true;
  };
  const loose = registry.looseFocus();
  if (loose) return loose;
  for (const at of visited.get(registry) ?? []) {
    const host = open(at.regionId) ? registry.child(at) ?? registry.entryTarget(at.regionId) : undefined;
    if (host) return host;
  }
  return registry.preferredAsk()?.host;
}

export function NowPlayingCard({occupant, onAction, progressSource, expanded = false, railExpanded = false, onExpandedChange, returnFocusRef, visible = true, style, testID}: NowPlayingCardProps) {
  const theme = useTheme(), motion = useMotion(), t = defaultI18n.t;
  const opener = useRef<View>(null), pause = useRef<View>(null);
  const registry = useOptionalFocusRegistry();
  const saved = useRef<FocusSnapshot | undefined>(undefined), release = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!registry || expanded) return;
    const note = () => {
      const at = registry.capture(), known = visited.get(registry) ?? [];
      if (!at || at.regionId === TV_MINI_PLAYER_REGION || known[0]?.regionId === at.regionId && known[0].childId === at.childId) return;
      visited.set(registry, [at, ...known.filter(one => one.regionId !== at.regionId)].slice(0, 8));
    };
    note();
    return registry.subscribe(note);
  }, [expanded, registry]);
  const [openerNode, setOpenerNode] = useState<View | null>(null), [onPill, setOnPill] = useState(false);
  const attachOpener = useCallback((node: View | null) => {opener.current = node; setOpenerNode(node);}, []);
  // Followed only while the pill holds focus: the page under it can change its controls meanwhile.
  const readBelow = () => onPill && registry ? controlBelow(registry) : undefined;
  const below = useSyncExternalStore(onPill && registry ? registry.subscribe : noProgressSubscribe, readBelow, readBelow);
  const open = () => {
    saved.current = registry?.capture();
    if (saved.current && !release.current) release.current = registry?.retain(saved.current);
    onExpandedChange(true);
  };
  const [seekFocused, setSeekFocused] = useState(false);
  const seekWidth = useRef(640);
  const fade = useSharedValue(1);
  const railShift = useSharedValue(railExpanded ? 1 : 0);
  const {presentation: p, playback} = occupant;
  const wasExpanded = useRef(false);
  const fold = useCallback(() => onExpandedChange(false), [onExpandedChange]);
  useEffect(() => {
    const leaving = wasExpanded.current && !expanded;
    wasExpanded.current = expanded;
    if (expanded) {
      saved.current ??= registry?.capture();
      if (saved.current && !release.current) release.current = registry?.retain(saved.current);
      return testID ? registry?.registerReturn(testID, saved.current) : undefined;
    }
    if (!leaving && !release.current && !saved.current) return;
    const frame = requestAnimationFrame(() => {
      release.current?.(); release.current = undefined;
      // Resolve after the quiet opener has reattached, never before its remount.
      if (returnFocusRef?.current) {
        returnFocusRef.current.requestTVFocus?.();
      } else if (!registry?.restore(saved.current)) opener.current?.requestTVFocus?.();
      saved.current = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, registry, returnFocusRef, testID]);
  useEffect(() => () => {release.current?.(); release.current = undefined;}, []);
  useEffect(() => {
    if (!expanded) return;
    const releaseBack = registerBack(() => {fold(); return true;}, {scope: 'surface'});
    const release = registerOverlayKeys(key => {if (key === 'escape' || key === 'menu') {fold(); return true;} return false;});
    return () => {releaseBack(); release();};
  }, [expanded, fold]);
  const fadedExpanded = useRef(expanded);
  useEffect(() => {
    if (fadedExpanded.current !== expanded) {
      fadedExpanded.current = expanded;
      fade.value = 0;
      fade.value = withTiming(1, motion.timing('standard'));
    }
    if (!expanded) return;
    const timer = setTimeout(() => pause.current?.requestTVFocus?.(), motion.duration('standard'));
    return () => clearTimeout(timer);
  }, [expanded, motion, fade]);
  useEffect(() => {
    railShift.value = motion.transforms ? withTiming(railExpanded ? 1 : 0, motion.timing('standard')) : railExpanded ? 1 : 0;
  }, [motion, railExpanded, railShift]);
  const animated = useAnimatedStyle(() => ({opacity: fade.value}));
  const quietAnimated = useAnimatedStyle(() => ({
    opacity: fade.value * (1 - railShift.value),
    transform: motion.transforms ? [{translateX: railShift.value * tvRailShiftPx}] : [],
  }));
  const act = useCallback((type: DockAction) => {if (commandAllowed(occupant, type)) onAction(dockCommand(occupant, type));}, [occupant, onAction]);
  const seek = useCallback((value: number) => {const command = seekTo(occupant, value); if (command) onAction(command);}, [occupant, onAction]);
  useTVKeyEvent(event => {
    if (!expanded || !visible || event.phase !== 'press') return;
    if (event.key === 'down') fold();
    else if (seekFocused && (event.key === 'left' || event.key === 'right')) {
      const livePos = isLiveProgressSource(progressSource) ? progressSource.getPositionSeconds() : playbackPosition(occupant);
      seek(livePos + (event.key === 'left' ? -p.skipBackSeconds : p.skipForwardSeconds ?? p.skipBackSeconds));
    }
  });
  // TV never has a minimized video surface or a phone's sender controls.
  if (occupant.mode !== 'music' && occupant.mode !== 'audiobook') return null;
  if (!expanded) return <>
  {/* The pill sits in the top corner, out of line with most of the page: a strip along the whole top edge sends Up to it. */}
  {openerNode && visible && !railExpanded && (Platform.OS as string) !== 'kepler' && <TVFocusGuideView testID={controlID(testID, 'up')} destinations={[openerNode]}
    style={{position: 'absolute', left: 0, right: 0, top: 0, height: 1}}/>}
  <Animated.View pointerEvents={railExpanded ? 'none' : 'auto'} accessibilityElementsHidden={railExpanded}
    importantForAccessibility={railExpanded ? 'no-hide-descendants' : 'auto'} style={[quietAnimated, style]} testID={testID}>
    <FocusRegion id={TV_MINI_PLAYER_REGION} enabled={visible && !railExpanded}>
    <Focusable focusId={controlID(testID, 'open') ?? 'open'} testID={controlID(testID, 'open')} ref={attachOpener} disabled={!visible || railExpanded} focusable={railExpanded ? false : undefined} focusRadius={18} focusKind="card" accessibilityRole="button" accessibilityLabel={t('player.nowPlayingTitle', {title: p.identity.title})}
      nextFocusDown={below && (Platform.OS as string) !== 'ios' ? findNodeHandle(below as View) ?? undefined : undefined}
      onFocus={() => setOnPill(true)} onBlur={() => setOnPill(false)} onPress={open} style={[s.tvQuiet, {backgroundColor: alpha(sourceSurfaces.quiet, .8), borderWidth: 1, borderColor: alpha(theme.colors.text, .1)}]}>
      {/* The focus ring is drawn outside the pill, so only what fills the pill is clipped to it. */}
      <View pointerEvents="none" style={[s.fill, {borderRadius: 17, overflow: 'hidden'}]}>
        {glassRecipe().nativeBlur && <BlurView pointerEvents="none" style={s.fill} blurType="dark" blurAmount={24} reducedTransparencyFallbackColor={sourceSurfaces.quiet}/>}
        <NowPlayingQuietProgress occupant={occupant} progressSource={progressSource} playing={playback.playing}/>
      </View>
      <Artwork source={p.artwork} width={64} height={64} visible={visible} priority style={{borderRadius: 10, overflow: 'hidden'}}/>
      <View style={s.text}><Text style={[dockType(theme, 24, 700, -.01), {color: theme.colors.text}]}>{p.identity.title}</Text>
        <View style={{marginTop: 3}}><DockFacts parts={p.identity.subtitle} gap={16} style={{...dockType(theme, 20, 600), color: theme.colors.textSecondary}}/></View>
      </View>
      <View style={[s.center, {width: 28}]}>{playback.playing ? <LevelMeter large/> : <Icon name="i-pause" size={22} color={theme.colors.textTertiary}/>}</View>
    </Focusable>
    </FocusRegion>
    {/* tvOS moves by position: the strip under the pill is the nearest thing down, and stands for the control below. */}
    {below && (Platform.OS as string) === 'ios' && <TVFocusGuideView testID={controlID(testID, 'down')} destinations={[below as View]}
      style={{position: 'absolute', left: 0, right: 0, bottom: -24, height: 1}}/>}
  </Animated.View></>;

  const playAction = listeningTransportAction(occupant);
  const playLabel = p.finished ? t('player.post.replay') : t(playback.playing ? 'action.pause' : 'action.play');
  const control = (type: DockAction, icon: IconName, label: string, primary = false) => <Focusable key={primary ? 'transport' : type} testID={controlID(testID, primary ? 'transport' : type)} ref={primary ? pause : undefined} preferredFocus={primary}
    focusRadius={primary ? 44 : 36} accessibilityRole="button" accessibilityLabel={label} disabled={!visible || !commandAllowed(occupant, type)} onPress={() => act(type)} onLongPressAction={fold}
    style={[s.tvButton, primary && s.tvPrimary, {backgroundColor: primary ? theme.colors.text : alpha(theme.colors.text, .12), opacity: commandAllowed(occupant, type) ? 1 : .32}]}>
    <Icon name={icon} size={primary ? 40 : type === 'stop' ? 26 : 30} color={primary ? theme.colors.ink : theme.colors.text}/>
  </Focusable>;
  const bounds = seekBounds(occupant);
  return <Animated.View style={[s.tvFlyout, {backgroundColor: sourceSurfaces.expanded, borderWidth: 1, borderColor: alpha(theme.colors.text, .1), shadowColor: theme.colors.shadow, shadowOpacity: .9, shadowOffset: {width: 0, height: 40}, shadowRadius: 45}, animated, style]} testID={testID}>
    <AmbientArt source={p.ambient} palette={p.palette} treatment="cover" width={700} height={470} visible={visible} priority style={s.fill}/>
    {/* The TV dock is given a testID only while a playback fence exists; an empty region id throws on TV
        ("requires a stable caller identity") and took Home down. One card is mounted at a time, so a fixed id is unique. */}
    <FocusRegion id={testID || 'tv.now-playing-card'} entry={controlID(testID, 'transport')} entryPolicy="entry" hold enabled={visible} accessibilityViewIsModal>
      <View style={{flexDirection: 'row', alignItems: 'center', gap: 26}}>
        <Artwork source={p.artwork} width={168} height={168} visible={visible} priority style={{borderRadius: 16, overflow: 'hidden'}}/>
        <View style={{flex: 1, minWidth: 0}}>
          <View style={{flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 8}}>{playback.playing ? <LevelMeter large/> : <Icon name="i-pause" size={20} color={theme.colors.accentStrong}/>}<Text style={[dockType(theme, 20, 700), {color: theme.colors.accentStrong}]}>{t(playback.playing ? 'player.miniPlaying' : 'player.miniPaused')}</Text></View>
          <Text style={[dockType(theme, 52, 800, -.04, 52), {color: theme.colors.text}]}>{p.identity.title}</Text>
          <View style={{marginTop: 10}}><DockFacts parts={p.identity.subtitle} style={{...dockType(theme, 26, 700), color: theme.colors.textSecondary}}/></View>
          {p.album?.length ? <View style={{marginTop: 6}}><DockFacts parts={p.album} gap={16} style={{...dockType(theme, 22, 400), color: theme.colors.textTertiary}}/></View> : null}
        </View>
      </View>
      <NowPlayingExpandedSeek occupant={occupant} progressSource={progressSource} bounds={bounds} testID={testID} visible={visible} seek={seek} fold={fold} onFocusChange={setSeekFocused} seekWidth={seekWidth}/>
      <View style={{flexDirection: 'row', alignItems: 'center', gap: 18, marginTop: 22}}>
        {control('previous', 't-prev', p.previousLabel ?? t('player.previous'))}
        {control(playAction, p.finished ? 'i-restart' : playback.playing ? 't-pause' : 'i-play', playLabel, true)}
        {control('next', 't-next', p.nextLabel ?? t('player.next'))}
        {control('close', 'i-stop', t('action.stop'))}
        <Button testID={controlID(testID, 'expand')} disabled={!visible || !commandAllowed(occupant, 'expand')} variant="glass" size="compact" icon="i-expand" iconSize={26} accessibilityLabel={t('player.queueNowPlaying')} onLongPressAction={fold} onPress={() => act('expand')}
          style={{height: 72, paddingHorizontal: 28, marginLeft: 'auto', gap: 14, borderRadius: 14}} textStyle={dockType(theme, 24, 700)}>{t('player.queueNowPlaying')}</Button>
      </View>
      <View style={{flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 22}}><Text style={[dockType(theme, 17, 800), {height: 36, minWidth: 44, paddingHorizontal: 10, paddingTop: 5, borderWidth: 1.5, borderColor: alpha(theme.colors.text, .3), borderRadius: 9, color: theme.colors.textSecondary}]}>{t('action.back')}</Text><Text style={[dockType(theme, 20, 600), {color: theme.colors.textTertiary}]}>{t('next.dock.native.foldAway')}</Text></View>
    </FocusRegion>
  </Animated.View>;
}

const controlID = (prefix: string | undefined, ...parts: readonly string[]) => prefix ? focusTestID(prefix, JSON.stringify(parts)) : undefined;
