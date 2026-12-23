import React, {useId, useState, type RefObject} from 'react';
import {View} from 'react-native';
import {TrackHeader, TrackRow, fittingTrackColumns, trackColumns, trackRowHeight, type TrackColumn, type TrackRowData, type TrackSelection, type TrackVariant} from '../browse';
import type {CardSelection} from '../layout/types';
import {PanelBlock, PanelHeading} from '../frames/title-parts';
import {FocusRegion} from '../focus';
import {SelectionCircle} from '../selection';
import {useTheme} from '../theme';
import {usePageWidth} from '../layout/page-inset';
import {MusicWindow} from './MusicWindow';

export type TrackWindowProps = Readonly<{
  /** A heading over the rows, drawn with them as one section: quiet or a section heading
   * with muted words at its end (collections 41a's "Chapters  17"), or its count right after the title (collections 43's TV
   * "Chapters 17"). */
  heading?: Readonly<{title: string; quiet?: boolean; trailing?: string; count?: string}>;
  rows: readonly TrackRowData[]; variant: Extract<TrackVariant, 'album' | 'top-songs' | 'chapters'>;
  /** A row's place in the page's selection, when the page has one. */
  select?: (id: string) => CardSelection | undefined;
  onPlay: (id: string) => void; onMore?: (id: string, anchor?: RefObject<View | null>) => void;
  /** A tablet's song table: the heart on each row (tablet-play 11). */
  onFavorite?: (id: string) => void;
  /** Its rows open their place rather than play it (a book's chapters open the reader there). */
  opens?: boolean;
  /** The row that holds focus (a keyboard or switch on a phone), so the server's pages keep it while it is focused. */
  onFocusRow?: (id: string) => void; onBlurRow?: (id: string) => void;
  /** TV: false for a window already in its column (`TitleFrame`'s `beside`, an album's songs beside its cover): no gutter of its own. */
  inset?: boolean;
  /** TV: names the rows' focus region, stable while the page is drawn again, so Back returns to the row that was left.
   * Without one the region takes a generated id. */
  focusKey?: string;
}>;

/** An album's songs or a book's chapters inside a music scroller: its track rows, only the ones in view
 * mounted, as the old album screen windowed them. A row taller at a larger text size gets the room it needs. */
export function TrackWindow({heading, rows, variant, select, onPlay, onMore, onFavorite, onFocusRow, onBlurRow, inset = true, opens, focusKey}: TrackWindowProps) {
  const generated = useId(), pageWidth = usePageWidth(), [measured, setMeasured] = useState<number>(), theme = useTheme(), scale = Math.max(1, theme.fontScale * theme.textScale);
  // Built on every draw: a row's place in the selection changes without the rows changing.
  const selection: TrackSelection = {active: rows.some(row => select?.(row.id)?.active),
    isSelected: id => select?.(id)?.selected === true, onToggle: id => select?.(id)?.onToggle(), onEnter: id => select?.(id)?.onEnter(),
    renderControl: (row, selected) => <SelectionCircle selected={selected} selecting accessibilityLabel={row.text.title} variant="row" interactive={false}/>};
  // The chapter you are in is drawn taller (its progress under its title); the rows after it move down.
  // Plays only when some song has a count (no empty column under its name).
  const named = (trackColumns[variant] as readonly TrackColumn[]).filter(column => column !== 'plays' || rows.some(row => row.plays !== undefined));
  const table = theme.platform !== 'phone' && !theme.isTV && variant !== 'chapters';
  const columns = table ? fittingTrackColumns(named, variant, measured ?? pageWidth, scale) : named;
  const current = variant === 'chapters' ? rows.findIndex(row => row.current) : -1, height = Math.ceil(trackRowHeight(theme, variant) * scale);
  const window = <MusicWindow items={rows} itemHeight={height}
    expanded={current >= 0 ? {index: current, extra: Math.ceil(trackRowHeight(theme, variant, true) * scale) - height} : undefined}
    renderItem={(row, index) => <View onFocus={() => onFocusRow?.(row.id)} onBlur={() => onBlurRow?.(row.id)}>
      <TrackRow row={row} variant={variant} columns={columns} index={index} selection={selection} onPlay={onPlay} onMore={onMore} opens={opens} onToggleFavorite={onFavorite && (id => onFavorite(id))}/></View>}/>;
  // On TV the rows sit in the page's gutter under their heading (tv-more frame 8); a phone row carries its own padding.
  // A tablet's songs are a table under its column names (tablet-play 11); the header draws nothing on a phone, TV or chapters.
  const list = <View onLayout={table ? event => setMeasured(event.nativeEvent.layout.width) : undefined}><TrackHeader variant={variant} columns={columns}/>
    {/* On TV the rows are one region of their own. Straight inside a page's section, every row would take that section's Up
        and Down edges and each press would leave the list. */}
    {theme.isTV ? <FocusRegion id={`tracks.${focusKey ?? generated}`} order={rows.map(row => `track.${row.id}`)}>{window}</FocusRegion> : window}</View>;
  const placed = theme.isTV && inset ? <PanelBlock>{list}</PanelBlock> : list;
  // The heading sits where the rows do: in the page's gutter, or in the column beside a cover (`inset={false}`).
  return heading ? <View><PanelBlock inset={!theme.isTV || inset}><PanelHeading quiet={heading.quiet} title={heading.title} count={heading.count} trailing={heading.trailing}/></PanelBlock>{placed}</View> : placed;
}
