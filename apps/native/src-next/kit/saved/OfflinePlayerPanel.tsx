import React, {useState, type ComponentType, type ReactNode} from 'react';
import {Pressable, ScrollView, Text, View, useWindowDimensions} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {Artwork} from '../artwork';
import {Button, RichSelect} from '../controls';
import {useTheme} from '../theme';

const t = defaultI18n.t;

type Choice = Readonly<{label: string; value: string; disabled: boolean; onValueChange: (value: string) => void;
  options: readonly Readonly<{value: string; label: string; description?: string; disabled?: boolean}>[]}>;

export type OfflinePlayerPanelProps = Readonly<{
  Surface: ComponentType;
  isAudio?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  nowPlaying?: Readonly<{title: string; subtitle?: string; artworkUrl?: string}>;
  toggle?: Readonly<{label: string; disabled: boolean; onPress: () => void; position: string}>;
  scrubber?: Readonly<{
    positionSeconds: number;
    durationSeconds: number;
    positionLabel: string;
    durationLabel: string;
    disabled: boolean;
    onSeek: (seconds: number) => void;
    onSkipBack: () => void;
    onSkipForward: () => void;
  }>;
  navigation?: Readonly<{
    previous?: Readonly<{disabled: boolean; onPress: () => void}>;
    next?: Readonly<{disabled: boolean; onPress: () => void}>;
  }>;
  speed?: Choice;
  chapters?: Choice;
  audio?: Choice;
  subtitles?: Choice;
  subtitleError?: string;
  timing?: Readonly<{label: string; value: string; steps: readonly Readonly<{id: string; label: string; accessibilityLabel: string; disabled: boolean; onPress: () => void}>[]}>;
  error?: string;
}>;

/** Keeps the player mounted at a stable React position above the list so toggling fullscreen
 *  never unmounts or restarts the native video Surface. */
export function OfflineDownloadsStage({fullscreen, player, list}: {fullscreen: boolean; player?: ReactNode; list: ReactNode}) {
  const theme = useTheme();
  return <View style={{flex: 1, backgroundColor: fullscreen ? theme.colors.ink : undefined}}>
    {player && <View style={fullscreen ? {flex: 1} : {marginHorizontal: 16, marginTop: theme.space.xs, marginBottom: theme.space.sm}}>{player}</View>}
    <View style={fullscreen ? {height: 0, overflow: 'hidden'} : {flex: 1}} pointerEvents={fullscreen ? 'none' : 'auto'}>
      {list}
    </View>
  </View>;
}

/** The player a phone keeps for its downloads while it can't reach the server (states 4a, "Your downloads still play"):
 *  inline 16:9 or fullscreen video (or compact audio card), Play/Pause, ±10s skip, interactive seek bar,
 *  formatted timestamps, playback speed, chapter picker, prev/next item switching, and audio/subtitle choices. */
export function OfflinePlayerPanel({
  Surface, isAudio = false, fullscreen = false, onToggleFullscreen, nowPlaying,
  toggle, scrubber, navigation, speed, chapters, audio, subtitles, subtitleError, timing, error,
}: OfflinePlayerPanelProps) {
  const theme = useTheme(), {width, height} = useWindowDimensions(), insets = useSafeAreaInsets();
  const [barWidth, setBarWidth] = useState(0);
  const note = (text: string) => <Text accessibilityRole="alert" style={[theme.type.body, {color: theme.colors.textSecondary}]}>{text}</Text>;
  const ratio = scrubber && scrubber.durationSeconds > 0
    ? Math.max(0, Math.min(1, scrubber.positionSeconds / scrubber.durationSeconds))
    : 0;
  const videoHeight = !toggle || isAudio
    ? 0
    : fullscreen
      ? Math.max(220, Math.round(height * 0.56))
      : Math.round((width - 32) * 9 / 16);

  const handleScrub = (locationX: number) => {
    if (!scrubber || scrubber.disabled || barWidth <= 0) return;
    const nextRatio = Math.max(0, Math.min(1, locationX / barWidth));
    scrubber.onSeek(nextRatio * scrubber.durationSeconds);
  };

  const controls = <>
    {isAudio && toggle && nowPlaying && <View testID="remembered-player-audio-card" style={{
      flexDirection: 'row', alignItems: 'center', gap: theme.space.sm,
      padding: theme.space.sm, borderRadius: 14, backgroundColor: theme.colors.raised,
    }}>
      {nowPlaying.artworkUrl && <Artwork source={{uri: nowPlaying.artworkUrl, cacheKey: nowPlaying.artworkUrl}} width={56} height={56} style={{borderRadius: 8}}/>}
      <View style={{flex: 1, minWidth: 0}}>
        <Text style={[theme.type.rowLabel, {color: theme.colors.text}]}>{nowPlaying.title}</Text>
        {nowPlaying.subtitle && <Text style={[theme.type.caption, {color: theme.colors.textSecondary, marginTop: 2}]}>{nowPlaying.subtitle}</Text>}
      </View>
    </View>}
    {scrubber && <View testID="remembered-player-scrubber" style={{gap: 6}}>
      <Pressable
        testID="remembered-player-seek-bar"
        accessibilityRole="adjustable"
        accessibilityLabel={t('player.position')}
        disabled={scrubber.disabled}
        onLayout={event => setBarWidth(event.nativeEvent.layout.width)}
        onPress={event => handleScrub(event.nativeEvent.locationX)}
        style={{paddingVertical: 10, justifyContent: 'center'}}>
        <View style={{height: 6, borderRadius: 3, backgroundColor: theme.colors.raisedBright, overflow: 'hidden'}}>
          <View style={{height: 6, width: `${ratio * 100}%`, backgroundColor: theme.colors.accentStrong}}/>
        </View>
      </Pressable>
      <View style={{flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center'}}>
        <Text testID="remembered-player-position" style={[theme.type.caption, {color: theme.colors.textSecondary, fontVariant: ['tabular-nums']}]}>{scrubber.positionLabel}</Text>
        <Text testID="remembered-player-duration" style={[theme.type.caption, {color: theme.colors.textTertiary, fontVariant: ['tabular-nums']}]}>{scrubber.durationLabel}</Text>
      </View>
    </View>}
    {toggle && <View style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.space.controlGap}}>
      {navigation?.previous && <Button testID="remembered-player-prev" variant="glass" disabled={navigation.previous.disabled} onPress={navigation.previous.onPress}>{t('player.previous')}</Button>}
      {scrubber && <Button testID="remembered-player-skip-back" variant="glass" disabled={scrubber.disabled} onPress={scrubber.onSkipBack}>-10s</Button>}
      <Button testID="remembered-player-toggle" variant="glass" disabled={toggle.disabled} onPress={toggle.onPress}>{toggle.label}</Button>
      {scrubber && <Button testID="remembered-player-skip-forward" variant="glass" disabled={scrubber.disabled} onPress={scrubber.onSkipForward}>+10s</Button>}
      {navigation?.next && <Button testID="remembered-player-next" variant="glass" disabled={navigation.next.disabled} onPress={navigation.next.onPress}>{t('player.next')}</Button>}
      {onToggleFullscreen && <Button testID="remembered-player-fullscreen" variant="glass" onPress={onToggleFullscreen}>{fullscreen ? t('action.close') : t('sheet.expand')}</Button>}
      {!scrubber && <Text style={[theme.type.body, {color: theme.colors.textSecondary, fontVariant: ['tabular-nums']}]}>{toggle.position}</Text>}
    </View>}
    {speed && <RichSelect testID="remembered-player-speed" label={speed.label} value={speed.value} disabled={speed.disabled} options={[...speed.options]} onValueChange={speed.onValueChange}/>}
    {chapters && <RichSelect testID="remembered-player-chapters" label={chapters.label} value={chapters.value} disabled={chapters.disabled} options={[...chapters.options]} onValueChange={chapters.onValueChange}/>}
    {audio && <RichSelect testID="remembered-player-audio" label={audio.label} value={audio.value} disabled={audio.disabled} options={[...audio.options]} onValueChange={audio.onValueChange}/>}
    {subtitles && <RichSelect testID="remembered-player-subtitles" label={subtitles.label} value={subtitles.value} disabled={subtitles.disabled} options={[...subtitles.options]} onValueChange={subtitles.onValueChange}/>}
    {subtitleError && note(subtitleError)}
    {timing && <View style={{flexDirection: 'row', alignItems: 'center', gap: theme.space.controlGap}}>
      <Text style={[theme.type.body, {color: theme.colors.textSecondary}]}>{timing.label}</Text>
      <Text style={[theme.type.caption, {color: theme.colors.textSecondary}]}>{timing.value}</Text>
      {timing.steps.map(step => <Button key={step.id} variant="glass" disabled={step.disabled} accessibilityLabel={step.accessibilityLabel} onPress={step.onPress}>{step.label}</Button>)}
    </View>}
    {error && note(error)}
  </>;

  return <View testID="remembered-player" style={fullscreen
    ? {flex: 1, paddingTop: insets.top, paddingBottom: Math.max(theme.space.md, insets.bottom), gap: theme.space.sm}
    : {gap: toggle ? theme.space.sm : 0}}>
    {/* The surface stays mounted at this exact position (opening needs it) and never unmounts on fullscreen toggle. */}
    <View style={{
      height: videoHeight,
      borderRadius: fullscreen ? 0 : 14,
      overflow: 'hidden',
      backgroundColor: theme.colors.raised,
    }}>
      <Surface/>
    </View>
    {fullscreen ? <ScrollView contentContainerStyle={{paddingHorizontal: 16, gap: theme.space.sm, paddingBottom: theme.space.md}}>{controls}</ScrollView> : controls}
  </View>;
}
