import {useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode} from 'react';
import {defaultI18n} from '@i18n';
import type {BrowseSortCapability, BrowseSortSelection} from '@core/browse';
import {sortDirectionKind} from '@core/presentation/browse-toolbar';
import type {BrowseToolbarModel} from '@core/presentation/kit-model';
import {Button, Chip, Segmented} from '../controls';
import {Menu, MenuRow} from '../overlays';
import {Icon, type IconName} from '../Icon';
import type {AppliedChip, BrowseLabels, BrowsePlatform, BrowseView, CardSizeControl, SaveViewControl} from './types';
import styles from './browse.module.css';
import {nextBrowseSort, surfaceSortLabels} from './model';
import {useAcceptedArrival, useAppearanceFade, type AcceptedAnswer} from './use-arrival';

const t = defaultI18n.t;
export function sortDirectionLabel(field: string, direction: 'asc' | 'desc'): string {
  return t(`next.browse.${direction}.${sortDirectionKind(field)}`);
}
/** `matches`: at phone width the toolbar has no count line, so while a filter applies the control reads "Filters · 12" (owner,
 * 18 Nov) in place of the applied-filter badge. */
export type FiltersButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & Readonly<{count?: number; matches?: number; open?: boolean}>;
export function FiltersButton({count = 0, matches, open = false, className, ...props}: FiltersButtonProps) {
  return <Button {...props} variant="glass" size="small" icon="i-filter" className={[styles.filtersButton, className].filter(Boolean).join(' ')} aria-expanded={open}>
    <span className={styles.filtersLabel}>{matches !== undefined ? t('next.browse.filtersMatching', {count: matches}) : t('next.browse.filters')}{count > 0 && matches === undefined && <span className={styles.filterBadge} aria-label={t('next.browse.filterCount', {count})}>{defaultI18n.number(count)}</span>}</span>
  </Button>;
}
export type QuickToggleProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & Readonly<{
  selected: boolean; onCheckedChange: (checked: boolean) => void; icon?: IconName; count?: number;
}>;
export function QuickToggle({selected, onCheckedChange, icon, count, children, className, ...props}: QuickToggleProps) {
  return <Chip {...props} variant="quick" selected={selected} icon={icon} count={count} onClick={event => { props.onClick?.(event); if (!event.defaultPrevented) onCheckedChange(!selected); }} className={[styles.quickToggle, className].filter(Boolean).join(' ')}>{children}</Chip>;
}
export type SortMenuProps = Readonly<{
  sorts: readonly BrowseSortCapability[]; value: BrowseToolbarModel['sort']; onValueChange: (value: BrowseSortSelection) => void;
  label: BrowseLabels['sort']; open?: boolean; onOpenChange?: (open: boolean) => void; onReshuffle?: () => void;
  /** A surface that names its own order draws no direction word beside it. */
  showOrder?: boolean;
  /** `saved` is the Saved toolbar's drawn chip: a 15px inset and a 4px rule before the order word. */
  variant?: 'default' | 'saved';
}>;
export function SortMenu({sorts, value, onValueChange, label, open: controlledOpen, onOpenChange, onReshuffle, showOrder: allowOrder = true, variant = 'default'}: SortMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [localOpen, setLocalOpen] = useState(false), open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onOpenChange?.(next); };
  const selected = sorts.find(sort => sort.id === value.field), showOrder = allowOrder && value.flippable && selected;
  const pick = (sort: BrowseSortCapability) => {
    if (sort.id === value.field && value.reshufflable) {
      if (onReshuffle) onReshuffle(); else onValueChange({field: value.field, direction: value.direction, seed: (value.seed ?? 0) + 1});
      setOpen(false); return;
    }
    const next = nextBrowseSort(sorts, value, sort.id);
    if (next) onValueChange(next);
    setOpen(false);
  };
  return <Menu presentation="anchored" returnFocusRef={triggerRef} open={open} onOpenChange={setOpen} title={t('next.browse.sortBy')} accessibilityLabel={t('next.browse.sortBy')} placement="bottom-end" width={300} className={styles.sortMenu}
    trigger={<Chip ref={triggerRef} variant="default" icon="i-sort" iconSize={18} trailingIcon="i-down" trailingSize={16} className={styles.sortTrigger} data-saved={variant === 'saved' || undefined} aria-label={[selected ? label(selected) : t('next.browse.sort'), value.flippable ? sortDirectionLabel(value.field, value.direction) : undefined].filter(Boolean).join(', ')} aria-expanded={open}><span className={styles.sortLabel}>{selected ? label(selected) : t('next.browse.sort')}{showOrder && <>{variant === 'saved' && <span className={styles.orderSeparator} aria-hidden="true" />}<span className={styles.direction}>{sortDirectionLabel(value.field, value.direction)}</span></>}</span></Chip>}>
    <div className={styles.menuHeading}>{t('next.browse.sortBy')}</div>
    {sorts.map(sort => <MenuRow key={sort.id} role="menuitemradio" aria-checked={sort.id === value.field} data-menu-item="" tabIndex={-1}
      selected={sort.id === value.field} onClick={() => pick(sort)} description={sort.expensive ? t('next.browse.expensive') : undefined}>{label(sort)}</MenuRow>)}
    {showOrder && <div className={styles.sortOrder}><div className={styles.menuHeading}>{t('next.browse.order')}</div>
      <Segmented variant="browse" value={value.direction} aria-label={t('next.browse.order')} onValueChange={direction => { if ((direction === 'asc' || direction === 'desc') && selected.directions.includes(direction)) onValueChange({field: value.field, direction}); }}
        items={[...selected.directions].sort(direction => direction === selected.defaultDirection ? -1 : 1).map(direction => ({value: direction, label: sortDirectionLabel(value.field, direction)}))}/></div>}
  </Menu>;
}
export function ViewToggle({value, onValueChange}: BrowseView) {
  return <div className={styles.viewToggle} role="group" aria-label={t('next.browse.view')}>
    <Button variant="icon" size="small" icon="i-grid" iconOnly aria-label={t('next.browse.grid')} aria-pressed={value === 'grid'} onClick={() => onValueChange('grid')}/>
    <Button variant="icon" size="small" icon="i-list" iconOnly aria-label={t('next.browse.list')} aria-pressed={value === 'list'} onClick={() => onValueChange('list')}/>
  </div>;
}
export function CardSizeButton({value, options, onValueChange}: CardSizeControl) {
  const [open, setOpen] = useState(false);
  return <Menu presentation="anchored" open={open} onOpenChange={setOpen} title={t('next.browse.cardSize')} accessibilityLabel={t('next.browse.cardSize')} placement="bottom-end" width={180}
    trigger={<Button variant="icon" size="small" icon="i-size" iconOnly aria-label={t('next.browse.cardSize')}/>}>
    {options.map(option => <MenuRow key={option.value} role="menuitemradio" aria-checked={option.value === value} data-menu-item="" tabIndex={-1}
      selected={option.value === value} onClick={() => {onValueChange(option.value); setOpen(false);}}>{option.label}</MenuRow>)}
  </Menu>;
}
export function SaveViewButton({canSave, onSave}: SaveViewControl) {
  return <Button variant="text" size="small" icon="i-save" className={styles.saveView} disabled={!canSave} onClick={onSave}>{t('next.browse.saveView')}</Button>;
}
export type AppliedFilterChipsProps = Readonly<{items: readonly AppliedChip[]; onRemove: (id: string) => void; onClear?: () => void; className?: string}>;
/** One applied chip; motion 3.8 fades the chip in when its own identity appears under the toolbar. */
function AppliedChipButton({chip, onRemove}: {chip: AppliedChip; onRemove: (id: string) => void}) {
  const ref = useRef<HTMLButtonElement>(null), {id, parts} = chip;
  useAppearanceFade(ref);
  return <button ref={ref} type="button" className={styles.appliedChip} aria-label={t('next.browse.removeFilter', {field: parts.field.text})} onClick={() => onRemove(id)}>
    <span className={styles.appliedField}>{parts.field.text}</span>
    {parts.operator !== 'equals' && parts.operator !== 'in' && !(parts.operator === 'contains-any' && parts.values.length === 1) && <span className={styles.appliedOperator}>{parts.operatorPart.text}</span>}
    {parts.values.map(value => <span key={value.id} className={styles.appliedValue}>{value.text}</span>)}<span className={styles.removeIcon}><Icon name="i-x" size={12}/></span>
  </button>;
}
export function AppliedFilterChips({items, onRemove, onClear, className}: AppliedFilterChipsProps) {
  if (!items.length) return null;
  return <div className={[styles.applied, className].filter(Boolean).join(' ')} role="group" aria-label={t('next.browse.applied')}>
    {items.map(chip => <AppliedChipButton key={chip.id} chip={chip} onRemove={onRemove}/>)}
    {onClear && <Button variant="text" size="xs" onClick={onClear}>{t('next.browse.clearAll')}</Button>}
  </div>;
}
export type BrowseToolbarProps = Readonly<{
  model: BrowseToolbarModel; labels: BrowseLabels; resultCount: ReactNode;
  /** The number behind `resultCount`: at phone width it shows in the Filters control ("Filters · 12") while a filter applies. */
  resultTotal?: number; platform?: BrowsePlatform; sticky?: boolean; topInset?: number;
  onQuickChange: (id: string, checked: boolean) => void; onFilters: () => void; filtersOpen?: boolean;
  onSortChange: (value: BrowseSortSelection) => void; onReshuffle?: () => void; view?: BrowseView; cardSize?: CardSizeControl;
  save?: SaveViewControl; applied?: readonly AppliedChip[]; onRemoveFilter?: (id: string) => void; onClearFilters?: () => void;
  onJump?: () => void; selection?: ReactNode; actions?: ReactNode; className?: string;
  /** Actual selection mode; a mounted host may render no pixels while retaining keyboard/dialog ownership. */
  selectionActive?: boolean;
  /** The name a surface gives the row's own order (`groupOrder`; See all reads "Best match"). The other sorts keep theirs. */
  sortLabel?: string;
  /** The quick filters this surface draws, in the model's order; absent draws all offered. */
  quickIds?: readonly string[];
  /** Presentation only: the collection's own accepted-answer witness and the collection it belongs to. */
  accepted?: AcceptedAnswer; acceptedSource?: unknown;
}>;
/** The phone toolbar's sideways chip rail. A chip is never shown cut (owner): while chips lie past the end, the rail fades out
 * from the end of the last chip that fits whole, so a partly visible chip is never drawn (it read as a stray "(" beside grid /
 * list, SMALL-FAULTS 29). With every chip in view there is no fade. With no room for even its first chip whole, the rail is not
 * drawn at all (lead, 19 Nov); its choices stay in Filters. */
export function ChipRail({children, className}: {children: ReactNode; className?: string}) {
  const ref = useRef<HTMLDivElement>(null), [cut, setCut] = useState<number>(), [room, setRoom] = useState(true);
  useLayoutEffect(() => {
    const rail = ref.current;
    if (!rail) return;
    const read = () => {
      // The chips are the rail's controls (a group, such as See all's kinds, holds several; separators are not chips).
      const view = rail.clientWidth, start = rail.getBoundingClientRect().left, items = [...rail.querySelectorAll<HTMLElement>('button, a, [role=radio], [role=checkbox]')];
      // Each chip's end in the rail's own visible coordinates (rects: offsetLeft would count from the toolbar).
      const ends = items.map(item => item.getBoundingClientRect().right - start);
      const first = items[0] ? ends[0] + rail.scrollLeft : 0;
      // The rail is drawn only with room for its first chip whole; its choices are all in Filters too, so nothing is lost.
      setRoom(!items[0] || first <= view + .5);
      if (rail.scrollWidth <= view + 1 || rail.scrollLeft + view >= rail.scrollWidth - 1) {setCut(undefined); return;}
      const whole = ends.filter(end => end <= view + .5).pop();
      setCut(whole === undefined ? 0 : Math.max(0, whole));
    };
    read();
    const observer = new ResizeObserver(read); observer.observe(rail);
    rail.addEventListener('scroll', read, {passive: true});
    return () => {observer.disconnect(); rail.removeEventListener('scroll', read);};
  }, [children]);
  const style = cut === undefined ? undefined : {'--rail-cut': `${cut}px`} as CSSProperties;
  // Without room the rail stays laid out (grid / list keeps its place, the rail keeps measuring) but is not drawn: hidden, not
  // scrollable and out of the accessibility tree, so there is no invisible swipe area.
  return <div ref={ref} className={[styles.chipRail, className].filter(Boolean).join(' ')} data-cut={cut === undefined ? undefined : ''} data-no-room={room ? undefined : ''}
    aria-hidden={room ? undefined : true} style={style}>{children}</div>;
}
/** The drawn count; motion 3.8 cross-fades it when an accepted answer lands, and it stays a plain span otherwise. */
function ResultCount({children, accepted, source, className}: {children: ReactNode; accepted?: AcceptedAnswer; source?: unknown; className?: string}) {
  const ref = useRef<HTMLSpanElement>(null);
  useAcceptedArrival(ref, accepted, source);
  return <span ref={ref} className={className}>{children}</span>;
}
/** Whether a sticky toolbar is held at its top inset: the glass behind it is drawn only then, so at rest it sits on the
 * backdrop with no band and no edge (desktop-browse see all). Any scroll in the document is heard. */
function useStuck(sticky: boolean, topInset: number) {
  const ref = useRef<HTMLDivElement>(null), [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!sticky) {setStuck(false); return;}
    let frame = 0;
    const measure = () => {frame = 0; const node = ref.current; if (node) setStuck(node.getBoundingClientRect().top <= topInset + 0.5);};
    const queue = () => {if (!frame) frame = requestAnimationFrame(measure);};
    measure();
    document.addEventListener('scroll', queue, {capture: true, passive: true}); window.addEventListener('resize', queue);
    return () => {document.removeEventListener('scroll', queue, {capture: true}); window.removeEventListener('resize', queue); if (frame) cancelAnimationFrame(frame);};
  }, [sticky, topInset]);
  return {ref, stuck};
}
export function BrowseToolbar({model, labels, resultCount, resultTotal, platform = 'desktop', sticky = false, topInset = 76, onQuickChange, onFilters, filtersOpen,
  onSortChange, onReshuffle, view, cardSize, save, applied = [], onRemoveFilter, onClearFilters, onJump, selection, actions, className, sortLabel, quickIds, accepted, acceptedSource, selectionActive}: BrowseToolbarProps) {
  const sortLabels = surfaceSortLabels(labels, sortLabel);
  const quick = quickIds === undefined ? model.quick : model.quick.filter(item => quickIds.includes(item.id));
  const sort = model.sorts.length > 0 && <SortMenu sorts={model.sorts} value={model.sort} onValueChange={onSortChange} label={sortLabels.sort} onReshuffle={onReshuffle} showOrder={sortLabel === undefined}/>;
  const phone = platform === 'phone';
  const stuck = useStuck(sticky, topInset);
  const filters = (model.groups.length > 0 || model.filterQuick.length > 0) && <FiltersButton count={applied.length} matches={phone && applied.length > 0 ? resultTotal : undefined} open={filtersOpen} onClick={onFilters}/>;
  const quickChips = quick.map(item => <QuickToggle key={item.id} selected={item.active} onCheckedChange={checked => onQuickChange(item.id, checked)}>{item.label?.text ?? labels.quick(item)}</QuickToggle>);
  // Phone width (owner, 18 Nov): ONE row under the tabs: Filters, sort, the applied filters and quick chips in a sideways rail
  // that fades at its end, grid / list pinned at the right. No count line; Filters says how many match while a filter applies.
  if (phone) return <div ref={stuck.ref} className={[styles.toolbar, className].filter(Boolean).join(' ')} data-platform={platform} data-sticky={sticky || undefined} data-stuck={stuck.stuck || undefined} style={{top: topInset}}>
    {selection}{!(selectionActive ?? selection != null) && <div className={styles.toolbarMain}>{filters}{sort}
      <ChipRail>{applied.length > 0 && onRemoveFilter && <AppliedFilterChips items={applied} onRemove={onRemoveFilter}/>}{actions}{quickChips}</ChipRail>
      {view && <ViewToggle {...view}/>}</div>}
  </div>;
  return <div ref={stuck.ref} className={[styles.toolbar, className].filter(Boolean).join(' ')} data-platform={platform} data-sticky={sticky || undefined} data-stuck={stuck.stuck || undefined} style={{top: topInset}}>
    {selection}{!(selectionActive ?? selection != null) && <><div className={styles.toolbarMain}>
      {/* Sort sits directly after Filters on every form (owner, 18 Nov); the count and grid / list end the row. */}
      {filters}{sort}{platform === 'tv' && onJump && <Chip onClick={onJump}>{t('next.browse.jump')}<Icon name="i-down" size={16}/></Chip>}
      {/* The divider separates Filters and Sort from what follows them; with nothing after them (Comics' Volumes and issues) it is not drawn. */}
      {(filters || sort || platform === 'tv' && onJump) && (actions != null && actions !== false || quick.length > 0) && <span className={styles.separator} aria-hidden="true"/>}
      {actions}{quickChips}
      {<div className={styles.toolbarEnd}>{platform === 'desktop' && <ResultCount className={styles.resultCount} accepted={accepted} source={acceptedSource}>{resultCount}</ResultCount>}
        {view && <ViewToggle {...view}/>} {cardSize && <CardSizeButton {...cardSize}/>} {save && <SaveViewButton {...save}/>}</div>}
    </div>
    {applied.length > 0 && onRemoveFilter && onClearFilters && <div className={platform === 'tv' ? styles.tvAppliedRow : undefined}><AppliedFilterChips items={applied} onRemove={onRemoveFilter} onClear={onClearFilters}/>{platform === 'tv' && <ResultCount className={styles.resultCount} accepted={accepted} source={acceptedSource}>{resultCount}</ResultCount>}</div>}</>}
  </div>;
}
