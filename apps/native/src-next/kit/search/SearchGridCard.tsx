import React, {useRef} from 'react';
import {Text, View} from 'react-native';
import {useFocusWaiting} from '../focus';
import type {ContentEntry} from '../../../../../packages/client-core/src/library-content';
import type {SearchEntry, SearchGroup} from '../../../../../packages/client-core/src/search';
import {PosterCard, SquareCard, CircleCard, EpisodeTile, type CardSelection} from '../cards';
import type {NativeShellRuntime} from '../../shell/runtime';
import {Artwork} from '../artwork';
import {ArtFrame, CardFrame, type CardFrameSurfaceProps} from '../cards/primitives';
import {SongRow} from '../browse';
import {SelectionCircle} from '../selection';
import {Icon} from '../Icon';
import {browseType} from '../browse/presentation';
import {useTheme} from '../theme';
import {cardText, nameInitials} from '../../../../../packages/client-core/src/presentation/kit-model';
import {nativeSearchCardText} from '../../screens/home/model';
import {nativeSearchEntryKey} from '../../screens/search/model';
import type {NativeSearchActions} from '../../screens/search/types';
const media = (entry: SearchEntry): entry is ContentEntry => entry.kind !== 'person' && entry.kind !== 'channel';

export function SearchGridCard({entry, group, runtime, actions, selection, width, disabled, onFocus, onBlur, focusId, testID, index, previousFocused, titleLines, onCaptionLayout}: {onCaptionLayout?: (height: number) => void; titleLines?: 0 | 1 | 2; entry?: SearchEntry; index?: number; previousFocused?: boolean; focusId?: string; testID?: string; group: SearchGroup; runtime: NativeShellRuntime; actions: NativeSearchActions; selection?: CardSelection; width: number; disabled?: boolean; onFocus?: () => void; onBlur?: () => void}) {
  const waiting = useFocusWaiting(), theme = useTheme();
  const menuAnchorRef = useRef<View>(null), content = entry && media(entry) ? entry : undefined;
  if (!entry && !waiting) throw new Error('A search card requires a served entry or an owned waiting slot.');
  const text = content ? theme.isTV && group === 'songs' ? cardText({id: content.id, kind: 'song', title: content.displayTitle ?? content.title, artist: content.artist?.name, album: content.album?.name, durationSeconds: content.duration}, 'song-row', runtime.text) : nativeSearchCardText(content, runtime.text) : undefined;
  const props = {...(theme.isTV ? {titleLines: 2 as const, titleTextStyle: browseType(theme, 20, 600, 0, 26), captionTextStyle: browseType(theme, 18, 400)} : {}), ...(titleLines !== undefined ? {titleLines} : {}), onCaptionLayout, testID: testID ?? (entry ? `search-result-${nativeSearchEntryKey(group, entry)}` : undefined), focusId: focusId ?? (entry ? nativeSearchEntryKey(group, entry) : undefined), disabled, onFocus, onBlur, density: 'grid' as const, primaryAction: 'navigate' as const, title: content?.displayTitle || entry?.title || '', width, caption: text?.caption,
    onNavigate: () => {if (entry) actions.open(entry, group);}, onMore: !entry || actions.canMenu?.(entry, group) === false ? undefined : () => actions.menu(entry, group, menuAnchorRef), selection, menuAnchorRef, moreExpanded: entry ? actions.isMenuOpen?.(entry, group) : undefined};
  if (theme.isTV && group === 'songs' && entry && text) return <View style={{width}}><SongRow row={{id: entry.id, text,
    artwork: <Artwork source={runtime.artwork(entry.posterUrl)} width={56} height={56}/>}} focusId={props.focusId} testID={props.testID} index={index} previousFocused={previousFocused} disabled={disabled} onFocus={onFocus} onBlur={onBlur}
    onPlay={() => {if (!disabled) actions.play(entry, group);}} onMore={props.onMore} selected={selection?.selected} onEnter={() => selection?.onEnter()}
    onSelectionChange={selection?.active ? () => selection.onToggle() : undefined}
    selection={selection?.active ? <SelectionCircle selected={selection.selected} selecting interactive={false} variant="row" accessibilityLabel={entry.title}/> : undefined}/></View>;
  if (group === 'live-tv') return <ChannelCard {...props} onCaptionLayout={onCaptionLayout} subtitle={entry?.subtitle} artwork={runtime.artwork(entry?.posterUrl)}/>;
  if (group === 'movies' || group === 'shows') return <PosterCard {...props} artwork={runtime.artwork(entry?.posterUrl)}/>;
  if (group === 'episodes') return <EpisodeTile {...props} caption={undefined} label={text?.caption ?? []} layout="tile" artwork={runtime.artwork(content?.stillUrl ?? content?.backdropUrl ?? entry?.posterUrl)}/>;
  if (group === 'people') return <CircleCard {...props} person art={{source: runtime.artwork(entry?.posterUrl), initials: nameInitials(entry?.title ?? '')}}/>;
  if (group === 'artists') return <CircleCard {...props} art={{covers: content?.artworkPaths?.flatMap(path => {const source = runtime.artwork(path); return source ? [source] : [];}) ?? [], alt: entry?.title}}/>;
  return <SquareCard {...props} artwork={runtime.artwork(entry?.posterUrl)}/>;
}


/** Search's channel projection has a name and optional logo, not a programme or
 * an authoritative monogram. Keep the channel shape without inventing either. */
function ChannelCard({subtitle, artwork, onCaptionLayout, ...props}: CardFrameSurfaceProps & {
  subtitle?: string; artwork?: ReturnType<NativeShellRuntime['artwork']>; onCaptionLayout?: (height: number) => void;
}) {
  const theme = useTheme(), tv = theme.isTV;
  const height = tv ? 225 : props.width ?? 120;
  const iconSize = tv ? 64 : Math.round(height * 0.32);
  const logoSize = tv ? 112 : Math.round(height * 0.6);
  return <CardFrame {...props}>{state => <>
    <ArtFrame width={props.width} height={height} radius={tv ? 12 : theme.radii.artwork} focused={state.focused} hovered={state.hovered} holding={state.holding}>
      <View style={{flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.raised}}>
        {artwork ? <Artwork source={artwork} width={logoSize} height={logoSize} fit="contain"/> : <Icon name="i-tv" size={iconSize} color={theme.colors.textSecondary}/>}
      </View>
    </ArtFrame>
    <View onLayout={onCaptionLayout && (event => onCaptionLayout(event.nativeEvent.layout.height))} style={{paddingTop: theme.space.tight, gap: theme.space.hairline}}>
      <Text style={[tv ? theme.type.rowHeading : theme.type.cardTitle, {color: theme.colors.text}]}>{props.title}</Text>
      {!!subtitle && <Text style={[tv ? theme.type.rowHelp : theme.type.cardSubtitle, {color: theme.colors.textTertiary}]}>{subtitle}</Text>}
    </View>
  </>}</CardFrame>;
}
