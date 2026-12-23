import React, {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject} from 'react';
import {FlatList, Text, View, VirtualizedList, type ViewToken} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src';
import type {CardTextModel, FactPart} from '../../../../../packages/client-core/src/presentation/kit-model';
import type {WindowedCollection} from '../../../../../packages/client-core/src/collections';
import {Button, Chip, Focusable, type FocusableProps} from '../controls';
import {Icon} from '../Icon';
import {CardFrame} from '../cards/primitives';
import {cardAccessibilityLabel} from '../cards/model';
import {useTheme} from '../theme';
import {Artwork, type ArtworkSource} from '../artwork';
import {alpha, browseType} from './presentation';

const t = defaultI18n.t;
export type TrackRowData = Readonly<{
  id: string; text: CardTextModel; number?: number; plays?: number; addedAt?: string;
  duration?: FactPart; artwork?: ReactNode;
  /** The row's cover from its data, drawn by the kit at each row's own size (a TV row 56, a ranked row 46). */
  artworkSource?: ArtworkSource; favorite?: boolean; playing?: boolean;
  done?: boolean; current?: boolean; progress?: number;
}>;
/** A row's cover at `size`: the node a caller drew, else its source drawn here. */
function rowArt(row: TrackRowData, size: number): ReactNode {
  return row.artwork ?? (row.artworkSource ? <Artwork source={row.artworkSource} width={size} height={size}/> : undefined);
}
export type TrackSelection = Readonly<{
  active: boolean; isSelected: (id: string) => boolean; onToggle: (id: string) => void; onEnter: (id: string) => void;
  /** The supplied selection family renders a nonfocusable mark inside the TV row. */
  renderControl: (row: TrackRowData, selected: boolean, onPress: () => void) => ReactNode;
}>;
type TrackActions = Readonly<{
  onPlay: (id: string) => void; onMore?: (id: string, anchor?: RefObject<View | null>) => void;
  isMenuOpen?: (id: string) => boolean;
  onToggleFavorite?: (id: string, favorite: boolean) => void;
}>;
type TVTrackFocus = Pick<FocusableProps, 'focusId' | 'testID' | 'onFocus' | 'onBlur' | 'disabled'> & Readonly<{index?: number; previousFocused?: boolean}>;
export type TrackVariant = 'album' | 'top-songs' | 'songs' | 'chapters';
export type TrackColumn = 'number' | 'title' | 'artist' | 'album' | 'plays' | 'duration' | 'added';
export type TrackTableProps = TrackActions & Readonly<{
  variant: TrackVariant; columns?: readonly TrackColumn[]; selection: TrackSelection;
  sort?: Readonly<{column: TrackColumn; direction: 'asc' | 'desc'}>;
  onSort?: (column: TrackColumn) => void; sortable?: readonly TrackColumn[];
  onVisibleRange?: (first: number, last: number) => void; empty?: ReactNode;
  testID?: string;
}> & (
  | Readonly<{rows: readonly TrackRowData[]; collection?: never; groups?: never; disc?: never}>
  | Readonly<{variant: 'songs'; collection: WindowedCollection<TrackRowData>; rows?: never; groups?: never; disc?: never}>
  | Readonly<{groups: readonly Readonly<{id: string; title: ReactNode; discNumber: number; rows: readonly TrackRowData[]}>[]; disc: Readonly<{value: string; onValueChange: (id: string) => void}>; rows?: never; collection?: never}>
);

export const trackColumns = {
  album: ['number', 'title', 'plays', 'duration'],
  'top-songs': ['number', 'title', 'plays', 'duration'],
  songs: ['number', 'title', 'artist', 'album', 'duration', 'plays', 'added'],
  chapters: ['number', 'title', 'duration'],
} as const;
const columnKeys = {number: 'next.browse.native.number', title: 'next.browse.native.title', artist: 'next.browse.native.artist', album: 'next.browse.native.album', plays: 'next.browse.native.plays', duration: 'filter.field.duration', added: 'next.browse.native.added'} as const;
const viewability = {itemVisiblePercentThreshold: 1} as const;
const boundedProgress = (value: number | undefined) => value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : undefined;

function trackLabel(row: TrackRowData): string {
  return cardAccessibilityLabel(row.text.title, row.text.caption, row.duration ? [...row.text.detail, row.duration] : row.text.detail,
    [row.playing ? t('next.kit.session.playing') : row.current ? t('profile.current') : undefined, row.done ? t('title.finished') : undefined]);
}

export function LevelMeter() {
  const theme = useTheme();
  return <View accessible={false} style={{height: 14, width: 18, flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: 2}}>{[8, 14, 10].map((height, index) => <View key={index} style={{height, width: 3, borderRadius: 1, backgroundColor: theme.colors.accentStrong}}/>)}</View>;
}

/** A track's number column: at least `width` wide and as wide as the list's longest number (`digits`) at the system text
 * size, on one line, so "10" never breaks into "1" over "0" and every row's title starts at the same place; the level
 * meter in its place while the track plays. */
export function TrackNumber({number, digits = String(number).length, playing, width, size, weight = 600}: {number: number | string; digits?: number; playing?: boolean; width: number; size: number; weight?: 600 | 700}) {
  const theme = useTheme();
  // Tabular digits are about .6 em wide.
  return <View style={{minWidth: Math.max(width, Math.ceil(digits * size * 0.6 * theme.textScale * theme.fontScale)), alignItems: 'center'}}>{playing ? <LevelMeter/> : <Text numberOfLines={1} style={[browseType(theme, size, weight), {color: theme.colors.textTertiary, fontVariant: ['tabular-nums']}]}>{number}</Text>}</View>;
}

/** tv-more6/8: the whole 84 dp row owns focus and its focused Menu action. */
const TVTrackRow = React.memo(function TVTrackRow({row, onPress, onMenu, selection, selected, selectionMode = false, showArtwork = false, showCaption = false, index = Math.max(0, (row.number ?? 1) - 1), previousFocused = false, ...focus}: TVTrackFocus & {
  row: TrackRowData; onPress: () => void; onMenu?: () => void; selection?: ReactNode; selected: boolean;
  selectionMode?: boolean; showArtwork?: boolean; showCaption?: boolean;
}) {
  const theme = useTheme(), duration = row.duration ?? row.text.detail.find(part => part.id === 'duration');
  const grow = theme.fontScale > 1 || theme.textScale > 1;
  // A focus region refuses a control it cannot name, so a row whose caller names it neither way is named by its song.
  return <Focusable {...focus} focusId={focus.focusId ?? focus.testID ?? `track.${row.id}`} accessibilityRole={selectionMode ? 'checkbox' : 'button'} focusKind="row" focusScale={1.015} focusRadius={16} onPress={onPress} onLongPressAction={onMenu} accessibilityLabel={t(selectionMode ? 'card.select' : 'next.browse.native.play', {title: trackLabel(row)})} accessibilityState={selectionMode ? {checked: selected} : {selected}} style={{minHeight: 84, borderRadius: 16}}>
    {/* No cut text on TV (r7 S9): a title takes a second line and the row grows, never cut by the row's height. */}
    {({focused}) => <View style={{minHeight: 84, paddingVertical: 6, paddingLeft: 18, paddingRight: 28, flexDirection: 'row', gap: 22, alignItems: 'center', borderRadius: 16, borderTopWidth: index === 0 || focused || previousFocused ? 0 : 1, borderTopColor: alpha(theme.colors.line, .6), backgroundColor: focused ? theme.colors.raisedHigh : selected ? alpha(theme.colors.accent, .18) : row.playing ? alpha(theme.colors.text, .07) : undefined}}>
      {selection}
      <View style={{width: 44, alignItems: 'center'}}>{row.playing ? <LevelMeter/> : <Text style={[browseType(theme, 24, 600), {color: theme.colors.textTertiary, fontVariant: ['tabular-nums']}]}>{row.number}</Text>}</View>
      {showArtwork && rowArt(row, 56) && <View style={{width: 56, height: 56, borderRadius: 8, overflow: 'hidden'}}>{rowArt(row, 56)}</View>}
      <View style={{flex: 1, minWidth: 0}}><Text numberOfLines={grow ? undefined : 2} style={[browseType(theme, 28, 700), {color: row.playing ? theme.colors.accentStrong : theme.colors.text}]}>{row.text.title}</Text>{showCaption && <View style={{flexDirection: 'row', gap: 12, marginTop: 2}}>{row.text.caption.map(part => <Text key={part.id} numberOfLines={grow ? undefined : 1} style={[browseType(theme, 20, 600), {color: theme.colors.textTertiary, flexShrink: 1}]}>{part.text}</Text>)}</View>}</View>
      {row.favorite && <Icon name="i-heart-f" size={22} color={theme.colors.accentStrong}/>}
      <Text style={[browseType(theme, 24), {color: theme.colors.textTertiary, width: 80, textAlign: 'right', fontVariant: ['tabular-nums']}]}>{duration?.text}</Text>
    </View>}
  </Focusable>;
});

/** The row's title/caption are already canonical parts, never a parsed subtitle. */
export function SongRow({row, onPlay, onMore, selection, selected = false, onSelectionChange, onEnter, isMenuOpen, ranked = false, focusId, testID, onFocus, onBlur, disabled, index, previousFocused}: TrackActions & TVTrackFocus & {
  row: TrackRowData; selection?: ReactNode; selected?: boolean; onSelectionChange?: () => void; onEnter: () => void; ranked?: boolean;
}) {
  const theme = useTheme(), tv = theme.isTV, duration = row.duration ?? row.text.detail.find(part => part.id === 'duration');
  const grow = theme.fontScale > 1 || theme.textScale > 1;
  const menuAnchorRef = useRef<View>(null);
  const caption = row.text.caption.filter(part => part.id === (ranked ? 'album' : 'artist'));
  if (tv) return <TVTrackRow {...{focusId, testID, onFocus, onBlur, disabled, index, previousFocused}} row={row} selected={selected} selectionMode={onSelectionChange !== undefined} selection={selection} onPress={onSelectionChange ?? (() => onPlay(row.id))} onMenu={onMore ? () => onMore(row.id) : undefined} showArtwork showCaption/>;
  // Rule 10: the title is a row label, two lines before any ellipsis; the row is at least its drawn height and grows for a second line.
  return <View style={{minHeight: ranked ? 62 : 58, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: tv ? 20 : 14, paddingLeft: 6, paddingRight: 12, borderRadius: 10, backgroundColor: selected ? alpha(theme.colors.accent, .18) : undefined}}>
    {selection}
    <CardFrame menuAnchorRef={menuAnchorRef} moreExpanded={isMenuOpen?.(row.id)} title={row.text.title} primaryAction="play" onPlay={() => onPlay(row.id)} onMore={onMore ? () => onMore(row.id, menuAnchorRef) : undefined}
      selection={{active: !!onSelectionChange, selected, onToggle: onSelectionChange ?? onEnter, onEnter}}
      accessibilityLabel={onSelectionChange ? trackLabel(row) : t('next.browse.native.play', {title: trackLabel(row)})} style={{flex: 1, alignSelf: 'stretch'}} pressableStyle={{flex: 1, justifyContent: 'center'}}>
      {() =>
      <View style={{flexDirection: 'row', alignItems: 'center', gap: tv ? 20 : 14, flex: 1, minWidth: 0}}>
        {ranked && row.number !== undefined && <TrackNumber number={row.number} playing={row.playing} width={22} size={tv ? 22 : 15} weight={700}/>}
        {rowArt(row, tv ? 72 : ranked ? 46 : 44) && <View style={{width: tv ? 72 : ranked ? 46 : 44, height: tv ? 72 : ranked ? 46 : 44, borderRadius: 6, overflow: 'hidden'}}>{rowArt(row, tv ? 72 : ranked ? 46 : 44)}</View>}
        <View style={{flex: 1, minWidth: 0}}>
          <Text numberOfLines={grow ? undefined : 2} style={[browseType(theme, tv ? 24 : 15, 700), {color: row.playing ? theme.colors.accentStrong : theme.colors.text}]}>{row.text.title}</Text>
          {caption.length > 0 && <View style={{flexDirection: 'row', gap: 10, marginTop: 2}}>{caption.map(part => <Text key={part.id} numberOfLines={grow ? undefined : 1} style={[browseType(theme, 13, 400), {color: theme.colors.textTertiary, flexShrink: 1}]}>{part.text}</Text>)}</View>}
        </View>
        {duration && <Text style={[browseType(theme, tv ? 20 : 13), {color: theme.colors.textTertiary, fontVariant: ['tabular-nums']}]}>{duration.text}</Text>}
      </View>
      }
    </CardFrame>
    {onMore && <Button variant="icon" size="small" iconOnly icon="i-more" accessibilityLabel={t('next.browse.native.moreFor', {title: row.text.title})} onPress={() => onMore(row.id, menuAnchorRef)}/>}
  </View>;
}

function columnStyle(column: TrackColumn, variant: TrackVariant) {
  if (column === 'title') return {flex: variant === 'songs' ? 2.3 : 1, minWidth: 0};
  if (column === 'artist') return {flex: 1.25, minWidth: 0};
  if (column === 'album') return {flex: 1.7, minWidth: 0};
  return {width: column === 'number' ? 44 : column === 'duration' ? variant === 'songs' ? 86 : variant === 'chapters' ? 90 : 80 : column === 'plays' ? variant === 'songs' ? 64 : 90 : 124};
}

/** The columns that fit a table `width` wide: Plays goes first, then the length, until the title keeps room to be read. A
 * table beside a side column on an unfolded phone otherwise gave every point to its numbers and none to the songs' names. */
export function fittingTrackColumns(columns: readonly TrackColumn[], variant: TrackVariant, width: number, scale = 1): readonly TrackColumn[] {
  if (!(width > 0)) return columns;
  let shown = columns;
  for (const [column, titleMin] of [['plays', 200], ['duration', 120]] as const) {
    const fixed = shown.reduce((sum, item) => sum + ((columnStyle(item, variant) as {width?: number}).width ?? 0), 0);
    // The row's own padding (20), its actions (84) and a 16 gap before each part after the first.
    if (width - fixed - 104 - 16 * shown.length >= titleMin * scale) break;
    shown = shown.filter(item => item !== column);
  }
  return shown;
}

/** A track row's resting height, at the system text size: a list that windows its rows (`TrackWindow`) steps by it. */
export function trackRowHeight(theme: Pick<ReturnType<typeof useTheme>, 'platform'>, variant: TrackVariant, current?: boolean): number {
  // The chapter you are in is taller on every form: its own progress and the time left in it sit under its title.
  // A TV row is at least 84 (`TVTrackRow`, tv-more frames 6 and 8): a window must not stack them closer.
  return theme.platform === 'tv' ? 84 : variant === 'chapters' && current ? 76 : theme.platform === 'phone' ? 54 : variant === 'songs' ? 56 : 60;
}

export function TrackRow({row, variant, columns = trackColumns[variant], selection, onPlay, onMore, onToggleFavorite, isMenuOpen, focusId, testID, onFocus, onBlur, disabled, index, previousFocused, opens = false}: TrackActions & TVTrackFocus & {row: TrackRowData; variant: TrackVariant; columns?: readonly TrackColumn[]; selection: TrackSelection;
  /** The row opens its place rather than playing it (a book's chapter opens the reader there): said "Open", not "Play". */
  opens?: boolean}) {
  const theme = useTheme(), phone = theme.platform === 'phone', tv = theme.isTV, selected = selection.isSelected(row.id);
  const grow = theme.fontScale > 1 || theme.textScale > 1;
  const height = trackRowHeight(theme, variant, row.current);
  const menuAnchorRef = useRef<View>(null);
  const duration = row.duration ?? row.text.detail.find(part => part.id === 'duration');
  const progress = boundedProgress(row.progress ?? row.text.progress), remaining = row.text.detail.find(part => part.id === 'remaining');
  if (tv) return <TVTrackRow {...{focusId, testID, onFocus, onBlur, disabled, index, previousFocused}} row={row} selected={selected} selectionMode={selection.active} selection={selection.active ? selection.renderControl(row, selected, () => selection.onToggle(row.id)) : undefined} onPress={() => selection.active ? selection.onToggle(row.id) : onPlay(row.id)} onMenu={onMore ? () => onMore(row.id) : undefined} showArtwork={variant === 'top-songs' || variant === 'songs'} showCaption={variant === 'top-songs' || variant === 'songs'}/>;
  // A phone's chapter rows have no buttons: the row itself plays the chapter (collections 41a, phone-read 8).
  const actions = phone && variant === 'chapters' ? null : <View style={{width: phone ? 44 : variant === 'chapters' ? 60 : 84, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center'}}>
    {variant === 'chapters' ? <Button variant="icon" size="small" iconOnly icon={opens ? 'i-book' : 'i-play'} accessibilityLabel={t(opens ? 'next.layout.openTitle' : 'next.browse.native.play', {title: row.text.title})} onPress={() => onPlay(row.id)}/> : <>
    {row.favorite !== undefined && onToggleFavorite && !phone && <Button variant="text" size="small" iconOnly icon={row.favorite ? 'i-heart-f' : 'i-heart'} iconColor={row.favorite ? theme.colors.accentStrong : theme.colors.textTertiary} accessibilityLabel={t(row.favorite ? 'next.browse.native.unfavorite' : 'next.browse.native.favorite')} accessibilityState={{checked: row.favorite}} onPress={() => onToggleFavorite(row.id, !row.favorite)}/>}
    {/* The heart and ⋯ are plain glyphs, as the music frames draw them (tablet-play 11). Touch only: TV
 returned its own row above. */}
    {onMore && <Button variant="text" size="small" iconOnly icon="i-more" iconColor={theme.colors.textTertiary} accessibilityLabel={t('next.browse.native.moreFor', {title: row.text.title})} onPress={() => onMore(row.id, menuAnchorRef)}/>}
    </>}
  </View>;
  const select = () => selection.onToggle(row.id);
  return <View style={{height: grow ? undefined : height, minHeight: height, paddingVertical: grow ? 6 : undefined, paddingLeft: phone ? 20 : 8, paddingRight: phone && !actions ? 20 : 12, flexDirection: 'row', alignItems: 'center', gap: phone ? 14 : 16, borderRadius: 10, backgroundColor: selected ? alpha(theme.colors.accent, .18) : (!phone || variant === 'chapters') && (row.playing || row.current) ? alpha(theme.colors.text, .08) : undefined}}>
    {selection.active && selection.renderControl(row, selected, select)}
    <CardFrame menuAnchorRef={menuAnchorRef} moreExpanded={isMenuOpen?.(row.id)} title={row.text.title} primaryAction="play" onPlay={() => onPlay(row.id)} onMore={onMore ? () => onMore(row.id, menuAnchorRef) : undefined}
      selection={{active: selection.active, selected, onToggle: select, onEnter: () => selection.onEnter(row.id)}}
      accessibilityLabel={selection.active ? trackLabel(row) : t(opens ? 'next.layout.openTitle' : 'next.browse.native.play', {title: trackLabel(row)})} style={{flex: 1, height: grow ? undefined : '100%'}} pressableStyle={{flex: 1, justifyContent: 'center'}}>
      {() =>
      <View style={{flex: 1, flexDirection: 'row', alignItems: 'center', gap: phone ? 14 : 16, minWidth: 0}}>
        {(phone ? (['number', 'title', 'duration'] as const) : columns).map(column => {
          if (column === 'number') return <View key={column} style={{width: phone ? 18 : 44, alignItems: 'center'}}>{row.playing ? <LevelMeter/> : row.done ? <Icon name="i-check" size={phone ? 16 : 20} color={theme.colors.textTertiary}/> : row.number !== undefined ? <Text style={[browseType(theme, tv ? 22 : phone ? 14 : 15, row.current ? 800 : 600), {color: row.current ? theme.colors.accentStrong : theme.colors.textTertiary}]}>{row.number}</Text> : null}</View>;
          // A title wraps to a second line before it is cut; two lines fit the 54-point phone row (the old song row, W4 F7) and the
          // 56-60 point tablet rows ("Maxwell's Silver Hammer (2019 Mix)" was cut at one line on an iPad).
          if (column === 'title') return <View key={column} style={[columnStyle(column, variant), {flexDirection: 'row', alignItems: 'center', gap: 14}]}>
            {!phone && (variant === 'songs' || variant === 'top-songs') && rowArt(row, variant === 'songs' ? 40 : 42) && <View style={{width: variant === 'songs' ? 40 : 42, height: variant === 'songs' ? 40 : 42, borderRadius: 6, overflow: 'hidden'}}>{rowArt(row, variant === 'songs' ? 40 : 42)}</View>}
            <View style={{flex: 1, minWidth: 0}}><Text numberOfLines={grow ? undefined : 2} style={[browseType(theme, tv ? 24 : phone ? 15.5 : variant === 'songs' ? 15 : 16, row.done ? 500 : 600), {color: row.current || row.playing ? theme.colors.accentStrong : row.done ? theme.colors.textTertiary : theme.colors.text}]}>{row.text.title}</Text>
              {!phone && variant === 'top-songs' && row.text.caption.some(part => part.id === 'album') && <View style={{flexDirection: 'row', gap: 10, marginTop: 2}}>{row.text.caption.filter(part => part.id === 'album').map(part => <Text key={part.id} numberOfLines={grow ? undefined : 1} style={[browseType(theme, 13), {color: theme.colors.textTertiary, flexShrink: 1}]}>{part.text}</Text>)}</View>}
              {row.current && progress !== undefined && <View style={{flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8, maxWidth: 360}}><View style={{flex: 1, height: 4, borderRadius: 4, backgroundColor: alpha(theme.colors.text, .22)}}><View style={{height: 4, width: `${progress * 100}%`, borderRadius: 4, backgroundColor: theme.colors.accentStrong}}/></View>{remaining && <Text style={[browseType(theme, 12), {color: theme.colors.textTertiary}]}>{remaining.text}</Text>}</View>}
            </View>
          </View>;
          const part = column === 'duration' ? duration?.text : column === 'artist' || column === 'album' ? row.text.caption.find(fact => fact.id === column)?.text : column === 'plays' ? row.plays === undefined ? undefined : defaultI18n.number(row.plays) : row.addedAt;
          return <Text key={column} numberOfLines={grow ? undefined : 1} style={[phone ? {maxWidth: 70, marginLeft: 'auto'} : columnStyle(column, variant), browseType(theme, tv ? 20 : phone ? 13.5 : 14), {color: column === 'artist' || column === 'album' ? theme.colors.textSecondary : theme.colors.textTertiary, textAlign: column === 'plays' || column === 'duration' ? 'right' : 'left', fontVariant: ['tabular-nums']}]}>{part}</Text>;
        })}
      </View>
      }
    </CardFrame>
    {actions}
  </View>;
}

export function TrackHeader({variant, columns = trackColumns[variant], sort, sortable = [], onSort}: Pick<TrackTableProps, 'variant' | 'columns' | 'sort' | 'sortable' | 'onSort'>) {
  const theme = useTheme();
  const grow = theme.fontScale > 1 || theme.textScale > 1;
  if (theme.platform === 'phone' || theme.isTV || variant === 'chapters') return null;
  return <View style={{height: grow ? undefined : 42, minHeight: 42, paddingLeft: 8, paddingRight: 12, flexDirection: 'row', alignItems: 'center', gap: 16, borderBottomWidth: 1, borderBottomColor: theme.colors.line, marginBottom: 6}}>
    {/* A number column's name sits over its numbers' right edge, as the rows set them (tablet-play 11). */}
    {columns.map(column => <View key={column} style={[columnStyle(column, variant), column === 'plays' || column === 'duration' ? {alignItems: 'flex-end'} : undefined]}>{column === 'number' ? <Text accessibilityLabel={t('next.browse.native.number')} style={[browseType(theme, 13), {color: theme.colors.textTertiary, textAlign: 'center'}]}>{t('next.browse.native.numberSign')}</Text> : (onSort && sortable.includes(column) ? <Focusable accessibilityRole="button" focusKind="row" onPress={() => onSort(column)} style={{height: grow ? undefined : 42, minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 6}}><Text style={[browseType(theme, 13), {color: sort?.column === column ? theme.colors.text : theme.colors.textTertiary}]}>{t(columnKeys[column])}</Text>{sort?.column === column && <Icon name={sort.direction === 'asc' ? 'i-down' : 'i-up'} size={14} color={theme.colors.accentStrong}/>}</Focusable> : <Text style={[browseType(theme, 13), {color: theme.colors.textTertiary}]}>{t(columnKeys[column])}</Text>)}</View>)}
    <View style={{width: 84}}/>
  </View>;
}

const MemoTrackRow = React.memo(TrackRow);

type SharedTrackRowProps = Readonly<{
  variant: TrackVariant; columns?: readonly TrackColumn[]; selection: TrackSelection;
  onPlay: TrackActions['onPlay']; onMore?: TrackActions['onMore'];
  isMenuOpen?: TrackActions['isMenuOpen']; onToggleFavorite?: TrackActions['onToggleFavorite'];
  testID?: string;
}>;

const WindowedTrackSlot = React.memo(function WindowedTrackSlot({collection, index, previousFocused, onFocusIndex, onBlurIndex, shared}: {
  collection: WindowedCollection<TrackRowData>; index: number; previousFocused: boolean;
  onFocusIndex: (index: number) => void; onBlurIndex: (index: number) => void;
  shared: SharedTrackRowProps;
}) {
  const theme = useTheme(), page = collection.pageOf(index);
  const subscribe = useCallback((changed: () => void) => collection.subscribePage(page, changed), [collection, page]);
  const snapshot = useCallback(() => collection.getPageVersion(page), [collection, page]);
  useSyncExternalStore(subscribe, snapshot, snapshot);
  const handleFocus = useCallback(() => onFocusIndex(index), [onFocusIndex, index]);
  const handleBlur = useCallback(() => onBlurIndex(index), [onBlurIndex, index]);
  const row = collection.itemAt(index);
  if (row) {
    return <MemoTrackRow row={row} variant={shared.variant} columns={shared.columns} selection={shared.selection}
      onPlay={shared.onPlay} onMore={shared.onMore} isMenuOpen={shared.isMenuOpen} onToggleFavorite={shared.onToggleFavorite}
      testID={shared.testID ? `${shared.testID}.row.${row.id}` : undefined}
      index={index} previousFocused={previousFocused} onFocus={handleFocus} onBlur={handleBlur}/>;
  }
  return <View accessible={false} importantForAccessibility="no-hide-descendants" style={{height: theme.isTV ? 84 : theme.platform === 'phone' ? 54 : 56, flexDirection: 'row', gap: 14, alignItems: 'center', paddingHorizontal: 20}}><View style={{width: 40, height: 40, borderRadius: 6, backgroundColor: theme.colors.raisedHigh}}/><View style={{width: '40%', height: 12, borderRadius: 6, backgroundColor: theme.colors.raisedHigh}}/></View>;
});

const TrackTableRowItem = React.memo(function TrackTableRowItem({row, index, previousFocused, onFocusIndex, onBlurIndex, shared}: {
  row: TrackRowData; index: number; previousFocused: boolean;
  onFocusIndex: (index: number) => void; onBlurIndex: (index: number) => void;
  shared: SharedTrackRowProps;
}) {
  const handleFocus = useCallback(() => onFocusIndex(index), [onFocusIndex, index]);
  const handleBlur = useCallback(() => onBlurIndex(index), [onBlurIndex, index]);
  return <MemoTrackRow row={row} variant={shared.variant} columns={shared.columns} selection={shared.selection}
    onPlay={shared.onPlay} onMore={shared.onMore} isMenuOpen={shared.isMenuOpen} onToggleFavorite={shared.onToggleFavorite}
    testID={shared.testID ? `${shared.testID}.row.${row.id}` : undefined}
    index={index} previousFocused={previousFocused} onFocus={handleFocus} onBlur={handleBlur}/>;
});

const getTrackIndex = (_data: unknown, index: number) => index;
const trackKey = (row: TrackRowData) => row.id;

function useVisibleRange(onVisibleRange: TrackTableProps['onVisibleRange']) {
  const callback = useRef(onVisibleRange);
  useEffect(() => {callback.current = onVisibleRange;}, [onVisibleRange]);
  return useCallback(({viewableItems}: {viewableItems: ViewToken[]}) => {
    const indices = viewableItems.flatMap(item => item.index === null ? [] : [item.index]);
    if (indices.length) callback.current?.(Math.min(...indices), Math.max(...indices));
  }, []);
}

function WindowedTracks({collection, ...props}: Omit<TrackTableProps, 'rows' | 'groups' | 'collection'> & {collection: WindowedCollection<TrackRowData>}) {
  const theme = useTheme(), snapshot = useSyncExternalStore(collection.subscribe, collection.getSnapshot, collection.getSnapshot);
  const grow = theme.fontScale > 1 || theme.textScale > 1;
  const [focused, setFocused] = useState<number>();
  const rowHeight = theme.isTV ? 84 : theme.platform === 'phone' ? 54 : 56, headerHeight = theme.isTV || theme.platform === 'phone' ? 0 : 48, rangeCallback = useRef(props.onVisibleRange);
  useEffect(() => {rangeCallback.current = props.onVisibleRange;}, [props.onVisibleRange]);
  useEffect(() => {collection.ensureRange(0, 12);}, [collection]);
  const visible = useCallback(({viewableItems}: {viewableItems: ViewToken[]}) => {
    const indices = viewableItems.flatMap(item => item.index === null ? [] : [item.index]);
    if (!indices.length) return;
    const first = Math.min(...indices), last = Math.max(...indices);
    collection.ensureRange(first, last); rangeCallback.current?.(first, last);
  }, [collection]);
  const onFocusIndex = useCallback((index: number) => setFocused(index), []);
  const onBlurIndex = useCallback((index: number) => setFocused(value => value === index ? undefined : value), []);
  const shared = useMemo<SharedTrackRowProps>(() => ({
    variant: props.variant, columns: props.columns, selection: props.selection,
    onPlay: props.onPlay, onMore: props.onMore, isMenuOpen: props.isMenuOpen,
    onToggleFavorite: props.onToggleFavorite, testID: props.testID,
  }), [props.variant, props.columns, props.selection, props.onPlay, props.onMore, props.isMenuOpen, props.onToggleFavorite, props.testID]);
  const getItemCount = useCallback(() => snapshot.total ?? 0, [snapshot.total]);
  const keyExtractor = useCallback((index: number) => collection.keyAt(index), [collection]);
  const getItemLayout = useMemo(
    () => grow ? undefined : (_data: unknown, index: number) => ({length: rowHeight, offset: headerHeight + rowHeight * index, index}),
    [grow, headerHeight, rowHeight],
  );
  const renderItem = useCallback(
    ({item: index}: {item: number}) => <WindowedTrackSlot collection={collection} index={index} previousFocused={focused === index - 1}
      onFocusIndex={onFocusIndex} onBlurIndex={onBlurIndex} shared={shared}/>,
    [collection, focused, onFocusIndex, onBlurIndex, shared],
  );
  const listHeader = useMemo(
    () => <TrackHeader variant={props.variant} columns={props.columns} sort={props.sort} sortable={props.sortable} onSort={props.onSort}/>,
    [props.variant, props.columns, props.sort, props.sortable, props.onSort],
  );
  const listEmpty = useMemo(() => <>{props.empty}</>, [props.empty]);
  return <VirtualizedList<number> testID={props.testID} data={collection} getItem={getTrackIndex} getItemCount={getItemCount} keyExtractor={keyExtractor} extraData={`${snapshot.generation}:${theme.fontScale}:${theme.textScale}`}
    renderItem={renderItem} getItemLayout={getItemLayout} onViewableItemsChanged={visible} viewabilityConfig={viewability}
    initialNumToRender={12} maxToRenderPerBatch={8} windowSize={5} removeClippedSubviews={!theme.isTV}
    ListHeaderComponent={listHeader} ListEmptyComponent={listEmpty}/>;
}

/** Songs accepts the canonical sparse collection; no eager array is created from its total. */
export function TrackTable(props: TrackTableProps) {
  const theme = useTheme(), visible = useVisibleRange(props.onVisibleRange);
  const [focused, setFocused] = useState<number>();
  const onFocusIndex = useCallback((index: number) => setFocused(index), []);
  const onBlurIndex = useCallback((index: number) => setFocused(value => value === index ? undefined : value), []);
  const shared = useMemo<SharedTrackRowProps>(() => ({
    variant: props.variant, columns: props.columns, selection: props.selection,
    onPlay: props.onPlay, onMore: props.onMore, isMenuOpen: props.isMenuOpen,
    onToggleFavorite: props.onToggleFavorite, testID: props.testID,
  }), [props.variant, props.columns, props.selection, props.onPlay, props.onMore, props.isMenuOpen, props.onToggleFavorite, props.testID]);
  const renderRow = useCallback(
    ({item, index}: {item: TrackRowData; index: number}) => <TrackTableRowItem row={item} index={index} previousFocused={focused === index - 1}
      onFocusIndex={onFocusIndex} onBlurIndex={onBlurIndex} shared={shared}/>,
    [focused, onFocusIndex, onBlurIndex, shared],
  );
  const activeGroupRows = useMemo(
    () => props.groups ? props.groups.find(group => group.id === props.disc.value)?.rows ?? [] : undefined,
    [props.groups, props.disc?.value],
  );
  const listEmpty = useMemo(() => <>{props.empty}</>, [props.empty]);
  const header = useMemo(() => {
    const trackHeader = <TrackHeader variant={props.variant} columns={props.columns} sort={props.sort} sortable={props.sortable} onSort={props.onSort}/>;
    if (!props.groups) return trackHeader;
    return <><View style={{flexDirection: 'row', gap: theme.isTV ? 14 : 8, paddingHorizontal: theme.isTV ? 18 : 8, marginBottom: 16}}>{props.groups.map(group => <Chip key={group.id} variant="pill" selected={group.id === props.disc.value} onPress={() => props.disc.onValueChange(group.id)} accessibilityRole="radio" accessibilityState={{checked: group.id === props.disc.value}}>{group.title ?? t('next.browse.native.disc', {number: group.discNumber})}</Chip>)}</View>{trackHeader}</>;
  }, [props.variant, props.columns, props.sort, props.sortable, props.onSort, props.groups, props.disc, theme.isTV]);
  if (props.collection) return <WindowedTracks {...props} collection={props.collection}/>;
  if (props.groups) return <FlatList testID={props.testID} data={activeGroupRows!} keyExtractor={trackKey} renderItem={renderRow} onViewableItemsChanged={visible} viewabilityConfig={viewability} initialNumToRender={12} maxToRenderPerBatch={8} windowSize={5}
    ListHeaderComponent={header} ListEmptyComponent={listEmpty}/>;
  return <FlatList testID={props.testID} data={props.rows} keyExtractor={trackKey} renderItem={renderRow} onViewableItemsChanged={visible} viewabilityConfig={viewability} initialNumToRender={12} maxToRenderPerBatch={8} windowSize={5} ListHeaderComponent={header} ListEmptyComponent={listEmpty}/>;
}
