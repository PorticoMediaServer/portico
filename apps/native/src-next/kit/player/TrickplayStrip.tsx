import React, {useMemo, useState} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {clockText} from '../../../../../packages/client-core/src/presentation/kit-model/text';
import type {TrickplaySet} from '../../../../../packages/client-core/src/trickplay';
import type {ArtworkSource} from '../artwork';
import {useTheme} from '../theme';
import {shellType} from '../shell/visual';
import {frameSpec} from '@portico/design';
import {PlayerFilmstrip, PlayerFrameTime} from './parts';
import {SCRUB_CARD, nativeTrickplayWindow, scrubCardCentre as cardCentre} from '../../screens/watch/trickplay-frame';

/** Where the scrub card's centre sits on the timeline (trickplay-frame's rule, for the timeline). */
export const scrubCardCentre = cardCentre;

/** The five-picture strip above the seek bar. Real trickplay sheets supply each
 * frame. The middle tile is the one the viewer would land on: with no picture for
 * it the strip is only its time, never a row of empty boxes. */
export type NativeTrickplayStripProps = Readonly<{
  /** The playing session's preview set; absent or null leaves only the time. */
  set?: TrickplaySet | null;
  /** The authority's image resolver: sheets are authenticated server paths. */
  artwork?: (path?: string) => ArtworkSource | undefined;
  /** The landing time in seconds; the strip is centred on it. */
  seconds: number;
  start: number;
  end: number;
}>;

const SLOTS = [-2, -1, 0, 1, 2] as const, FILM = frameSpec.player.filmstrip;

/** The frame's window of its trickplay sheet and where that sheet is read from; nothing when there is no picture to show. */
function previewPicture(set: TrickplaySet | null | undefined, artwork: NativeTrickplayStripProps['artwork'], seconds: number, box: Readonly<{width: number; height: number}>) {
  const frame = nativeTrickplayWindow(set, seconds, box);
  // A download's sheets are files on this device, not server paths for the authority's resolver.
  const image = frame && (frame.tileUrl.startsWith('file://') ? {uri: frame.tileUrl, headers: undefined} : artwork?.(frame.tileUrl));
  return frame && image?.uri ? {frame, image} : undefined;
}

/** One tile's picture. */
function Picture({picture: {frame, image}, onFailed}: {picture: NonNullable<ReturnType<typeof previewPicture>>; onFailed: (tileUrl: string) => void}) {
  const {uri, headers} = image, {tileUrl} = frame;
  const source = useMemo(() => ({uri, ...(headers ? {headers: {...headers}} : {})}), [uri, headers]);
  return <View style={[styles.window, frame.window, {transform: [{scaleX: frame.scaleX}, {scaleY: frame.scaleY}]}]}>
    {/* The sheet at its own size: the same decode for every tile on it, shared, never upscaled. */}
    <Image source={source} resizeMethod="scale" fadeDuration={0} onError={() => onFailed(tileUrl)} style={[styles.sheet, frame.sheet]}/>
  </View>;
}

/** The strip is the kit's `PlayerFilmstrip`; this fills its tiles from the session's trickplay sheets. It hangs
 * 12 above the bar, which is the top 40 of the timeline box. */
export function NativeTrickplayStrip({set, artwork, seconds, start, end}: NativeTrickplayStripProps) {
  const step = set ? set.intervalSeconds : 10, [failed, setFailed] = useState<string>();
  const picture = (at: number, large: boolean) => {
    const found = previewPicture(set, artwork, at, large ? FILM.large : FILM.small);
    return found && found.frame.tileUrl !== failed ? <Picture picture={found} onFailed={setFailed}/> : undefined;
  };
  const middle = picture(seconds, true);
  return <View pointerEvents="none" style={{position: 'absolute', bottom: 52, alignSelf: 'center'}}>
    {middle ? <PlayerFilmstrip frames={SLOTS.map(slot => {const at = Math.max(start, Math.min(end, seconds + slot * step)); return {time: clockText(at) ?? '', picture: slot === 0 ? middle : picture(at, false)};})}/>
      : <PlayerFrameTime time={clockText(seconds) ?? ''}/>}
  </View>;
}

const CARD = SCRUB_CARD;
/** While you drag, the picture at that point and its time, in a card above the
 * knob. Only a real preview frame draws it; without one the caller keeps the plain time bubble. */
export function NativeScrubPreview({set, artwork, seconds, left, fallback}: Readonly<{set?: TrickplaySet | null; artwork?: NativeTrickplayStripProps['artwork']; seconds: number; /** The card's centre, in points from the timeline's left edge (`scrubCardCentre`). */ left: number; fallback?: React.ReactNode}>) {
  const theme = useTheme();
  const [failed, setFailed] = useState<string>(), found = previewPicture(set, artwork, seconds, CARD);
  if (!found || found.frame.tileUrl === failed) return fallback ?? null;
  return <View pointerEvents="none" testID="scrub-preview" style={[{position: 'absolute', bottom: 44, left, width: CARD.width, marginLeft: -CARD.width / 2, height: CARD.height, borderRadius: 9,
    overflow: 'hidden', backgroundColor: '#000', borderWidth: 1.5, borderColor: '#edf5fa8c'}, styles.shadowCard]}>
    <Picture picture={found} onFailed={setFailed}/>
    <View style={{position: 'absolute', left: 0, right: 0, bottom: 0, paddingTop: 14, paddingBottom: 5, alignItems: 'center'}}>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.scrubScrim]}/>
      <Text style={[shellType(14, 800, 'normal', 0, theme.textScale), {color: '#edf5fa', fontVariant: ['tabular-nums']}]}>{clockText(seconds)}</Text>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  shadowCard: {shadowColor: '#000', shadowOpacity: .9, shadowRadius: 17, shadowOffset: {width: 0, height: 18}},
  scrubScrim: {experimental_backgroundImage: 'linear-gradient(to top, rgba(3,8,12,0.85) 0%, rgba(3,8,12,0) 100%)'},
  window: {position: 'absolute', left: 0, top: 0, overflow: 'hidden', transformOrigin: 'left top'},
  sheet: {position: 'absolute'},
});
