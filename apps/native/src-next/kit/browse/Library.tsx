import React, {createContext, useContext, useRef, useState, type ReactNode} from 'react';
import {ScrollView, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {Button, Focusable} from '../controls';
import {BarSurface, TopBar, type TopBarBack} from '../layout/TopBar';
import {MenuRow, Popover} from '../overlays';
import type {FocusRef} from '../overlays';
import {Icon, type IconName} from '../Icon';
import {FocusRegion, type FocusRegionProps} from '../focus';
import {useTheme} from '../theme';
import {alpha, browseType} from './presentation';
import type {LibraryChoice, LibraryHeaderProps} from './types';
import type {FactPart} from '../../../../../packages/client-core/src/presentation/kit-model';

const t = defaultI18n.t;

/** The header decides how its switcher is drawn: a wide header already sets the library's name as its title, so its switcher
 * is the round chevron alone (tablet 3-5, desktop-browse); the phone bar's switcher is the centred name with its chevron. A
 * name drawn inside the round slot was cut to "F…" (owner: no cut text). */
const SwitcherSlot = createContext<'name' | 'chevron' | undefined>(undefined);

export function LibraryHeader({name, counts, switcher, menu, ambient, children, testID}: LibraryHeaderProps) {
  const theme = useTheme();
  return <View testID={testID}>
    {ambient && <View pointerEvents="none" style={{position: 'absolute', inset: 0}}>{ambient}</View>}
    <View style={{flexDirection: 'row', alignItems: 'center', gap: theme.isTV ? 40 : 14, paddingTop: theme.isTV ? 56 : 36, paddingBottom: theme.isTV ? 12 : 0, paddingLeft: theme.gutter, paddingRight: theme.isTV ? theme.layout.gutter.tvRight : theme.gutter}}>
      <View style={{flex: theme.isTV ? undefined : 1, minWidth: 0}}>
        <View style={{flexDirection: 'row', alignItems: 'center', gap: 10}}>
          <Text accessibilityRole="header" textBreakStrategy="balanced" style={[browseType(theme, theme.isTV ? 44 : 56, 800, -.045, theme.isTV ? 'normal' : 56), {color: theme.colors.text, flexShrink: 1}]}>{name}</Text>
          {switcher && <SwitcherSlot.Provider value="chevron">{switcher}</SwitcherSlot.Provider>}
        </View>
        <LibraryCounts counts={counts} style={{marginTop: 12}}/>
      </View>
      {theme.isTV && children}
      {menu}
    </View>
    {!theme.isTV && children}
  </View>;
}

/** The phone library header: the shared top bar (kit/layout/TopBar) with "‹ Libraries", the switcher or name, ⋯ and the pivots. */
export function StickyBrowseHeader({name, switcher, menu, children, onLibraries, back, safeArea = true, testID}: Omit<LibraryHeaderProps, 'counts'> & {onLibraries?: () => void; /** A pushed page's own Back in place of "‹ Libraries". */ back?: TopBarBack; safeArea?: boolean}) {
  return <TopBar testID={testID} surface safeArea={safeArea} back={back ?? (onLibraries ? {label: t('next.browse.native.libraries'), onPress: onLibraries} : undefined)} title={switcher ? undefined : name} center={switcher ? <SwitcherSlot.Provider value="name">{switcher}</SwitcherSlot.Provider> : undefined} trailing={menu}>{children}</TopBar>;
}

/** A library's counts under its title (final3-desktop-12, desktop-listen music and books). */
function LibraryCounts({counts, style}: {counts?: readonly FactPart[]; style?: StyleProp<ViewStyle>}) {
  const theme = useTheme();
  return counts?.length ? <View style={[{flexDirection: 'row', flexWrap: 'wrap', gap: 12}, style]}>{counts.map(part => <Text key={part.id} style={[browseType(theme, theme.isTV ? 22 : 15), {color: theme.colors.textTertiary}]}>{part.text}</Text>)}</View> : null;
}

/** tablet4 (moved from screens/library; BrowseFrame draws it): the expanded library header is the desktop one at touch size: the
 * 44 pt title with its switcher beside it, then Select and the library menu at
 * the right, and the pivot strip on the drawn hairline. The sidebar already says
 * where you are, so there is no back control. */
export function LibraryExpandedHeader({name, counts, switcher, menu, ambient, selection, children, testID}: {
  name: string; counts?: readonly FactPart[]; switcher?: ReactNode; menu?: ReactNode; ambient?: ReactNode; selection?: ReactNode; children?: ReactNode; testID?: string;
}) {
  const theme = useTheme(), insets = useSafeAreaInsets();
  return <View testID={testID} style={{paddingTop: insets.top, zIndex: theme.layers.sticky}}>
    {ambient && <View pointerEvents="none" style={StyleSheet.absoluteFill}>{ambient}</View>}
    <BarSurface/>
    <View style={{flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: theme.gutter, paddingTop: 22}}>
      <Text accessibilityRole="header" textBreakStrategy="balanced" style={[browseType(theme, 44, 800, -.045, 44), {color: theme.colors.text, flexShrink: 1}]}>{name}</Text>
      {switcher && <View style={{width: 44, height: 44, borderRadius: 22, marginTop: 4, alignItems: 'center', justifyContent: 'center', backgroundColor: alpha(theme.colors.text, .12)}}><SwitcherSlot.Provider value="chevron">{switcher}</SwitcherSlot.Provider></View>}
      <View style={{marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 8}}>{selection}{menu}</View>
    </View>
    <LibraryCounts counts={counts} style={{paddingHorizontal: theme.gutter, marginTop: 8}}/>
    {children}
  </View>;
}

/** tablet5 (moved from screens/library; BrowseFrame draws it): upright, the rail already says where you are, so the compact header
 * keeps the phone's 24 pt name and switcher but drops its back control; Select
 * and the library menu sit at the right, and the pivots scroll as on a phone. */
export function LibraryMediumHeader({name, counts, switcher, menu, selection, ambient, wash, children, testID}: {
  name: string; counts?: readonly FactPart[]; switcher?: ReactNode; menu?: ReactNode; selection?: ReactNode; ambient?: ReactNode; wash?: boolean; children?: ReactNode; testID?: string;
}) {
  const theme = useTheme(), insets = useSafeAreaInsets();
  return <View testID={testID} style={{paddingTop: insets.top, zIndex: theme.layers.sticky}}>
    {ambient && <View pointerEvents="none" style={StyleSheet.absoluteFill}>{ambient}</View>}
    <BarSurface/>
    <View style={{height: 46, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 28}}>
      <Text accessibilityRole="header" textBreakStrategy="balanced" style={[browseType(theme, 24, 800, -.03), {color: theme.colors.text, flexShrink: 1}]}>{name}</Text>
      {switcher && <View style={{width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: alpha(theme.colors.text, .12)}}><SwitcherSlot.Provider value="chevron">{switcher}</SwitcherSlot.Provider></View>}
      <View style={{marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 8}}>{selection}{menu}</View>
    </View>
    <LibraryCounts counts={counts} style={{paddingHorizontal: 28, marginTop: 4}}/>
    {children}
  </View>;
}

/** Its trigger is the centred phone name, or only the round chevron beside a wide header's title; the header it sits in decides. */
export function LibrarySwitcher({libraries, value, onValueChange, open: suppliedOpen, onOpenChange, trigger: suppliedTrigger, testID, returnFocusRef, focusRegion}: {
  libraries: readonly LibraryChoice[]; value: string; onValueChange: (id: string) => void;
  open?: boolean; onOpenChange?: (open: boolean) => void; trigger?: 'name' | 'chevron'; testID?: string; returnFocusRef?: FocusRef;
  /** TV: the switcher's own stop in the page's focus graph (R1: declared edges), around its button only, not its popover. */
  focusRegion?: Pick<FocusRegionProps, 'id' | 'edges' | 'enabled'>;
}) {
  const theme = useTheme(), anchorRef = useRef<View>(null), [localOpen, setLocalOpen] = useState(false);
  // A server with more libraries than fit scrolls the list: the popover's own height stops at the screen, and the rows
  // past it could not be reached (Pixel, 17 libraries, 21 Nov). 220 leaves the bar it opens from and the menu's title.
  const window = useWindowDimensions(), insets = useSafeAreaInsets(), listHeight = Math.max(200, window.height - insets.top - insets.bottom - 220);
  // The header's slot decides; a switcher outside a header (a chooser) draws what it is given.
  const trigger = useContext(SwitcherSlot) ?? suppliedTrigger ?? 'name';
  const open = suppliedOpen ?? localOpen, current = libraries.find(library => library.id === value);
  const setOpen = (next: boolean) => {if (suppliedOpen === undefined) setLocalOpen(next); onOpenChange?.(next);};
  const wrapSwitcher = (button: ReactNode) => focusRegion ? <FocusRegion {...focusRegion} entry="switcher" order={['switcher']} orientation="horizontal">{button}</FocusRegion> : button;
  const rows = libraries.filter(library => !theme.isTV || library.tv !== false).map(library => <MenuRow focusId={library.id} testID={testID ? `${testID}-library-${encodeURIComponent(library.id)}` : undefined} key={library.id} label={library.name} trailing={theme.isTV ? library.count : undefined} description={theme.isTV ? undefined : library.count} selected={library.id === value} preferredFocus={library.id === value} accessibilityRole="radio" accessibilityState={{checked: library.id === value}} variant={theme.isTV ? 'tv' : 'compact'} onPress={() => {onValueChange(library.id); setOpen(false);}}/>);
  return <>
    {wrapSwitcher(
    <Focusable ref={anchorRef} testID={testID} focusId={focusRegion ? 'switcher' : undefined} accessibilityRole="button" focusKind="row" onPress={() => setOpen(!open)} accessibilityLabel={current ? t('next.browse.native.switchLibraryNamed', {name: current.name}) : t('next.browse.native.switchLibrary')} accessibilityState={{expanded: open}}
      style={{height: theme.isTV ? 64 : 44, maxWidth: '100%', paddingHorizontal: trigger === 'chevron' ? 8 : 0, minWidth: trigger === 'chevron' ? 40 : 0, justifyContent: 'center'}}>
      <View style={{flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%'}}>
        {trigger === 'name' && current && <Text numberOfLines={1} style={[browseType(theme, theme.isTV ? 44 : 17, theme.isTV ? 800 : 700), {color: theme.colors.text, flexShrink: 1}]}>{current.name}</Text>}
        <Icon name="i-down" size={theme.isTV ? 30 : trigger === 'chevron' ? 22 : 16} color={theme.isTV ? theme.colors.textTertiary : theme.colors.text} style={{transform: [{rotate: open ? '180deg' : '0deg'}]}}/>
      </View>
    </Focusable>)}
    <Popover testID={testID ? `${testID}-surface` : undefined} open={open} onOpenChange={setOpen} anchorRef={anchorRef} returnFocusRef={returnFocusRef ?? anchorRef} title={t('next.browse.native.switchLibrary')} accessibilityLabel={t('next.browse.native.switchLibrary')} placement="bottom-center" width={theme.isTV ? 520 : 252} offset={4} modal backdropOpacity={.62}>
      {theme.isTV ? rows : <ScrollView style={{maxHeight: listHeight}} showsVerticalScrollIndicator>{rows}</ScrollView>}
    </Popover>
  </>;
}

type LibraryMenuCommon = {
  read?: boolean; canSaveView?: boolean; onSaveView: () => void; /** Present only where the host has a real count-aware bulk command. */ onMarkAll?: () => void; onEditPins: () => void;
  viewSummary?: ReactNode; count?: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void; testID?: string;
  /** O-162: Share and Copy link for this library (touch). */
  shareActions?: readonly Readonly<{id: string; label: string; icon: IconName; onSelect: () => void}>[];
};
export type LibraryMenuProps = LibraryMenuCommon & (
  | {owner: true; ownerTag: ReactNode; onLibrarySettings: () => void; onScan: () => void}
  | {owner: false; onLibrarySettings?: never; onScan?: never}
);

/** onMarkAll opens the host's count-aware confirmation, then its durable bulk command. */
export function LibraryMenu(props: LibraryMenuProps) {
  const theme = useTheme(), anchorRef = useRef<View>(null), [localOpen, setLocalOpen] = useState(false);
  const open = props.open ?? localOpen;
  const setOpen = (next: boolean) => {if (props.open === undefined) setLocalOpen(next); props.onOpenChange?.(next);};
  const action = (run: () => void) => () => {setOpen(false); run();};
  return <>
    {/* By place: in a phone's top bar the ⋯ is a bare glyph (phone-app 4, 5); in a page header a rounded glass square (tablet 4, 5). */}
    <Button ref={anchorRef} testID={props.testID} variant={theme.platform === 'phone' ? 'text' : 'glass'} iconColor={theme.colors.text} icon="i-more" size="compact" iconOnly onPress={() => setOpen(!open)} accessibilityLabel={t('next.browse.native.libraryOptions')} accessibilityState={{expanded: open}}/>
    <Popover testID={props.testID ? `${props.testID}-surface` : undefined} open={open} onOpenChange={setOpen} anchorRef={anchorRef} returnFocusRef={anchorRef} title={t('next.browse.native.libraryOptions')} accessibilityLabel={t('next.browse.native.libraryOptions')} placement="bottom-end" width={theme.isTV ? 560 : 282} offset={2} modal backdropOpacity={.62}>
      <MenuRow focusId="save-view" preferredFocus testID={props.testID ? `${props.testID}-save-view` : undefined} label={t('next.browse.native.saveThisView')} icon="i-filter" trailing={props.viewSummary} variant="compact" disabled={props.canSaveView === false} onPress={action(props.onSaveView)}/>
      {props.onMarkAll && <MenuRow focusId="mark-all" testID={props.testID ? `${props.testID}-mark-all` : undefined} label={t(props.read ? 'next.browse.native.markAllRead' : 'next.browse.native.markAllWatched')} icon="i-check" trailing={props.count} variant="compact" onPress={action(props.onMarkAll)}/>}
      <MenuRow focusId="edit-pins" testID={props.testID ? `${props.testID}-edit-pins` : undefined} label={t('next.browse.native.editPins')} icon="i-updown" variant="compact" onPress={action(props.onEditPins)}/>
      {props.shareActions?.map(share => <MenuRow key={share.id} focusId={share.id} testID={props.testID ? `${props.testID}-${share.id}` : undefined} label={share.label} icon={share.icon} variant="compact" onPress={action(share.onSelect)}/>)}
      {props.owner && !theme.isTV && <>
        <View style={{height: 34, marginTop: 6, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderTopColor: alpha(theme.colors.accentStrong, .22), backgroundColor: alpha(theme.colors.accent, .16)}}>
          <Text style={[browseType(theme, 12, 700), {color: theme.colors.accentStrong}]}>{t('next.browse.native.server')}</Text>
          <View style={{marginLeft: 'auto'}}>{props.ownerTag}</View>
        </View>
        <MenuRow focusId="settings" testID={props.testID ? `${props.testID}-settings` : undefined} label={t('next.browse.native.librarySettings')} icon="i-cog" tone="owner" variant="compact" onPress={action(props.onLibrarySettings)}/>
        <MenuRow focusId="scan" testID={props.testID ? `${props.testID}-scan` : undefined} label={t('next.browse.native.scan')} icon="i-reload" tone="owner" variant="compact" onPress={action(props.onScan)}/>
      </>}
    </Popover>
  </>;
}
