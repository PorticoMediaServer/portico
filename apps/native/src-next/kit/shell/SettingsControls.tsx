import React, {useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import {StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {Focusable} from '../controls/Focusable';
import {Select, type SelectOption} from '../controls/Select';
import {RowControlContext} from '../controls/row-control';
import {Menu} from '../overlays/Menu';
import {Artwork} from '../artwork/Artwork';
import type {ArtworkSource} from '../artwork/types';
import {Icon, type IconName} from '../Icon';
import {useTheme} from '../theme';
import {focusTestID} from '../focus/registry';
import {HighlightedText} from './HighlightedText';
import {alpha, shellType} from './visual';
import {SettingsRowFlash, SettingsRowTargetContext} from './SettingsRowTarget';

export type SettingsRowProps = {
  testID?: string;
  label: string;
  highlightQuery?: string;
  /** One line of help, or several short facts that wrap side by side. */
  description?: string | readonly string[];
  scope?: string;
  /** A leading icon in its own small tile (Libraries' rows). */
  icon?: IconName;
  /** The row opens a page: a right chevron instead of the select's up/down mark. */
  navigates?: boolean;
  accessibilityLabel?: string;
  control?: ReactNode;
  value?: string;
  onPress?: () => void;
  readable?: boolean;
  /** TV switch row: the row itself is the focus stop and OK toggles; `visual` is drawn only. */
  toggle?: Readonly<{checked: boolean; visual: ReactNode}>;
  dependent?: boolean;
  continuesBranch?: boolean;
  highlighted?: boolean;
  /** A consequential action's row (sign out): its label reads in the record colour. */
  destructive?: boolean;
  first?: boolean;
  /** The control goes under the label at the row's full width, as a touch form draws an ordered list (settings `.r.stack`). */
  stack?: boolean;
  style?: StyleProp<ViewStyle>;
  nextFocusLeft?: number;
  /** Native host ref for explicit TV overlay focus restoration (`returnFocusRef`). */
  focusRef?: React.Ref<View>;
};
/** A settings group: one raised card of rows, one per meaning (settings.html, owner-libraries). */
export function SettingsGroup({children, style, testID}: {children: ReactNode; style?: StyleProp<ViewStyle>; testID?: string}) {
  const theme = useTheme();
  // Not clipped on TV: a focused row's ring and glow spread past the card, and Android cuts any drawing at a clipping parent.
  // Elsewhere the card clips its rows' fills (a tinted or pressed first or last row) to its corners.
  return <View testID={testID} style={[{backgroundColor: theme.colors.raised, borderRadius: 14, overflow: theme.isTV ? undefined : 'hidden'}, style]}>{children}</View>;
}
/** A slotted control keeps its sole focus target. A TV readable row intentionally has no OK action. */
export function SettingsRow({label, highlightQuery, description, scope, icon, navigates = false, accessibilityLabel, control, value, onPress, readable = false, toggle, dependent = false, continuesBranch = false, highlighted = false, destructive = false, first = false, stack: stacked = false, style, nextFocusLeft, focusRef, testID}: SettingsRowProps) {
  const theme = useTheme();
  const tv = theme.isTV, stack = stacked && !tv;
  // Settings search (SettingsRowTarget): a TV match opens its page on OK; the row a match opened is highlighted (TV) or flashes (touch).
  const targeting = useContext(SettingsRowTargetContext), open = targeting.open;
  const opens = open !== undefined && testID !== undefined && !control;
  const press = opens ? () => open(testID) : onPress;
  const lit = highlighted || (testID !== undefined && targeting.highlight === testID);
  const flash = testID !== undefined && targeting.flash?.rowId === testID ? targeting.flash : undefined;
  const indicatorInset = theme.spec?.focus.rowIndicatorInset ?? 12;
  const content = <>
    {flash && <SettingsRowFlash serial={flash.serial} reveal={flash.reveal} quiet={flash.quiet}/>}
    {dependent && <View pointerEvents="none" style={{position: 'absolute', left: tv ? 38 : 31, top: -1, height: '50%', width: 14, borderLeftWidth: 2, borderBottomWidth: 2, borderBottomLeftRadius: 9, borderColor: theme.colors.line}}/>}
    {dependent && continuesBranch && <View pointerEvents="none" style={{position: 'absolute', left: tv ? 38 : 31, top: 0, bottom: 0, width: 2, backgroundColor: theme.colors.line}}/>}
    {lit && <View pointerEvents="none" style={{position: 'absolute', left: tv ? indicatorInset : 0, top: tv ? indicatorInset : 14, bottom: tv ? indicatorInset : 14, width: 3, borderRadius: 3, backgroundColor: theme.colors.accent}}/>}
    {icon && <View style={{width: tv ? 40 : 30, height: tv ? 40 : 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: alpha(destructive ? theme.colors.record : theme.colors.text, .1)}}><Icon name={icon} size={tv ? 22 : 17} color={destructive ? theme.colors.record : theme.colors.textSecondary}/></View>}
    <View style={stack ? {alignSelf: 'stretch'} : {flex: 1, minWidth: 0}}><HighlightedText text={label} query={highlightQuery} style={[shellType(tv ? 24 : 15.5), {color: destructive ? theme.colors.record : theme.colors.text}]}/>
      {typeof description === 'string' && <Text style={[shellType(tv ? 20 : 12.5, tv ? 400 : 500, tv ? 29 : 17.5), {color: theme.colors.textTertiary, marginTop: 3}]}>{description}</Text>}
      {Array.isArray(description) && description.length > 0 && <Text style={[shellType(tv ? 20 : 12.5, tv ? 400 : 500, tv ? 29 : 17.5), {color: theme.colors.textTertiary, marginTop: 3}]}>{description.join('   ')}</Text>}
      {/* TV (tv-more 21-29 `small.scope`): 20 regular, as the row's help line. */}
      {scope && <Text style={[tv ? shellType(20, 400) : shellType(12, 600), {color: theme.colors.textTertiary, marginTop: 3}]}>{scope}</Text>}
    </View>
    {/* On a touch screen a select in the row draws as its value and takes at most half the row, so the label keeps its
        room; any other control keeps its own width (RowControlContext). */}
    {control !== undefined && !tv ? <RowControlContext.Provider value>{control}</RowControlContext.Provider> : control ?? (toggle ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants">{toggle.visual}</View> : value && <Text style={[shellType(tv ? 22 : 14.5), {color: destructive ? theme.colors.record : theme.colors.textSecondary, maxWidth: tv ? 340 : 170}]}>{value}</Text>)}
    {/* The arrow says what a press does: a page opens (›) or a value is picked (up-down, beside the value). An action
        that only asks to confirm (Reset recommendations, Sign out) draws none. */}
    {onPress && !control && !toggle && (navigates || value !== undefined) && <Icon name={navigates ? 'i-right' : 'i-updown'} size={tv ? 26 : 18} color={destructive ? theme.colors.record : navigates ? theme.colors.lineStrong : theme.colors.textTertiary}/>}
  </>;
  const layout: StyleProp<ViewStyle> = [{flexDirection: stack ? 'column' : 'row', alignItems: stack ? 'stretch' : 'center', gap: tv ? 20 : 12, paddingHorizontal: tv ? 24 : 14, paddingVertical: tv ? 12 : 8, paddingLeft: dependent ? tv ? 64 : 58 : tv ? lit ? 28 : 24 : 14, minHeight: tv ? 80 : 48, borderTopWidth: first ? 0 : 1, borderTopColor: theme.colors.lineSoft, borderRadius: tv ? 18 : 0, backgroundColor: lit ? alpha(theme.colors.accent, .16) : 'transparent'}, style];
  // TV: a value-only row is a readable stop (OK does nothing) so every line can be reached and read.
  const readableStop = tv && !press && (readable || toggle !== undefined || value !== undefined);
  return (press || readableStop) && !control ? <Focusable ref={focusRef} testID={testID} accessibilityRole={toggle && !opens ? 'switch' : press ? 'button' : 'text'} accessibilityLabel={accessibilityLabel ?? label} accessibilityHint={typeof description === 'string' ? description : description?.join(', ')} accessibilityValue={value ? {text: value} : undefined} accessibilityState={toggle && !opens ? {checked: toggle.checked} : undefined} onPress={press} focusKind="row" focusRadius={tv ? 18 : 10} nextFocusLeft={nextFocusLeft} style={layout}>{content}</Focusable> : <View ref={focusRef} style={layout}>{content}</View>;
}
export function DefaultHint({value, onReset, changed, testID, inset}: {testID?: string; value: string; onReset: () => void; changed: boolean; inset?: boolean}) {
  const theme = useTheme();
  if (!changed) return null;
  return <View style={{flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingHorizontal: inset ? theme.space.md : undefined}}><Text style={[shellType(13, 400), {color: theme.colors.textTertiary}]}>{defaultI18n.t('next.shell.defaultHint', {value})}</Text><Focusable testID={controlID(testID, 'reset')} accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.shell.reset')} onPress={onReset} hitSlop={12}><Text style={[shellType(13, 700), {color: theme.colors.accentStrong}]}>{defaultI18n.t('next.shell.reset')}</Text></Focusable></View>;
}
export type ChoiceMatrixRow = Readonly<{id: string; label: string; value: string; defaultHint?: ReactNode}>;
export function ChoiceMatrix({rows, options, onChange, testID}: {testID?: string; rows: readonly ChoiceMatrixRow[]; options: readonly SelectOption[]; onChange: (id: string, value: string) => void}) {
  const theme = useTheme(), [width, setWidth] = useState(0), window = useWindowDimensions();
  // A turned tablet: the width measured in the old shape no longer holds, so the matrix measures again (it drew the table at
  // the sideways width in the upright pane and wrapped its row names a letter a line).
  useEffect(() => {setWidth(0);}, [window.width, window.height]);
  // The radio table draws only where its label column keeps 200 points beside the 104-point option columns (an iPad mini's
  // Settings pane is too narrow for it); otherwise each row is a settings row with its choice as the value.
  const table = !theme.isTV && theme.platform !== 'phone' && width >= 200 + options.length * 104;
  if (!table) return <View onLayout={event => setWidth(event.nativeEvent.layout.width)}>{rows.map((row, index) => <SettingsRow key={row.id} label={row.label} first={index === 0} control={<Select testID={controlID(testID, 'row', row.id)} accessibilityLabel={row.label} value={row.value} options={options} onValueChange={value => onChange(row.id, value)} style={{backgroundColor: 'transparent', paddingHorizontal: 0}}/>}/>)}</View>;
  return <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{backgroundColor: theme.colors.raised, borderRadius: 14, overflow: theme.isTV ? undefined : 'hidden'}}>
    <View style={{flexDirection: 'row', paddingTop: 18, paddingBottom: 8}}><View style={{flex: 1}}/>{options.map(option => <Text key={option.value} style={[shellType(14, 700), {color: theme.colors.textSecondary, width: 104, textAlign: 'center'}]}>{option.label}</Text>)}</View>
    {rows.map(row => <View key={row.id} accessibilityRole="radiogroup" accessibilityLabel={row.label} style={{flexDirection: 'row', minHeight: 52, borderTopWidth: 1, borderTopColor: theme.colors.lineSoft}}>
      <View style={{flex: 1, paddingVertical: 16, paddingHorizontal: 22}}><Text style={[shellType(16), {color: theme.colors.text}]}>{row.label}</Text>{row.defaultHint}</View>
      {options.map(option => <Focusable key={option.value} testID={controlID(testID, 'row', row.id, 'option', option.value)} accessibilityRole="radio" accessibilityLabel={typeof option.label === 'string' ? option.label : undefined} accessibilityState={{checked: option.value === row.value}} disabled={option.disabled} onPress={() => onChange(row.id, option.value)} focusRadius={0} style={{width: 104, alignItems: 'center', justifyContent: 'center'}}><View style={{width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: option.value === row.value ? theme.colors.accentStrong : theme.colors.lineStrong, alignItems: 'center', justifyContent: 'center'}}>{option.value === row.value && <View style={{width: 9.2, height: 9.2, borderRadius: 5, backgroundColor: theme.colors.text}}/>}</View></Focusable>)}
    </View>)}
  </View>;
}
export function ChoiceCards({label, value, options, onChange, testID}: {testID?: string; label: string; value: string; options: readonly SelectOption[]; onChange: (value: string) => void}) {
  const theme = useTheme(), indicatorInset = theme.spec?.focus.rowIndicatorInset ?? 12;
  return <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{borderRadius: 14, overflow: theme.isTV ? undefined : 'hidden', backgroundColor: theme.colors.raised}}>{options.map((option, index) => <Focusable key={option.value} testID={controlID(testID, 'option', option.value)} accessibilityRole="radio" accessibilityLabel={typeof option.label === 'string' ? option.label : undefined} accessibilityHint={typeof option.description === 'string' ? option.description : undefined} accessibilityState={{checked: option.value === value}} disabled={option.disabled} onPress={() => onChange(option.value)} focusKind={theme.isTV ? 'row' : 'button'} focusRadius={theme.isTV ? 14 : 0} style={{flexDirection: 'row', gap: 16, paddingVertical: 17, paddingLeft: theme.isTV ? 28 : 22, paddingRight: 22, borderRadius: theme.isTV ? 14 : 0, borderTopWidth: index ? 1 : 0, borderTopColor: theme.colors.lineSoft, backgroundColor: option.value === value ? alpha(theme.colors.accent, .13) : 'transparent'}}>
    {option.value === value && <View pointerEvents="none" style={{position: 'absolute', left: theme.isTV ? indicatorInset : 0, top: theme.isTV ? indicatorInset : 14, bottom: theme.isTV ? indicatorInset : 14, width: theme.isTV ? 4 : 3, borderRadius: theme.isTV ? 2 : 3, backgroundColor: theme.colors.accent}}/>}
    <View style={{width: 22, height: 22, marginTop: 1, borderRadius: 11, borderWidth: 2, borderColor: option.value === value ? theme.colors.accentStrong : theme.colors.lineStrong, alignItems: 'center', justifyContent: 'center'}}>{option.value === value && <View style={{width: 9.2, height: 9.2, borderRadius: 5, backgroundColor: theme.colors.text}}/>}</View>
    <View style={{flex: 1}}><Text style={[shellType(16), {color: theme.colors.text}]}>{option.label}</Text>{option.description && <Text style={[shellType(14, 400, 20.3), {marginTop: 4, color: theme.colors.textTertiary}]}>{option.description}</Text>}</View>
  </Focusable>)}</View>;
}

export type LanguageOption = Readonly<{id: string; label: string}>;
export function LanguageList({label, value, available, limit, onChange, testID, initialFocusRef}: {testID?: string; /** Receives the first language row (or Add language when the list is empty) so a sheet can open on it. */ initialFocusRef?: {current: View | null}; label: string; value: readonly LanguageOption[]; available: readonly LanguageOption[]; limit: number; onChange: (value: readonly LanguageOption[]) => void}) {
  const theme = useTheme();
  const [menu, setMenu] = useState<LanguageOption | null>(null);
  const [adding, setAdding] = useState(false);
  const languageRefs = useRef(new Map<string, View>()), languageReturn = useRef<View | null>(null), addRef = useRef<View>(null);
  const lastLanguage = useRef<string | undefined>(undefined);
  const move = (id: string, offset: number) => {
    const current = value.findIndex(language => language.id === id), next = current + offset;
    if (current < 0 || next < 0 || next >= value.length) return;
    const changed = [...value]; [changed[current], changed[next]] = [changed[next], changed[current]]; onChange(changed);
  };
  const remaining = available.filter(option => !value.some(item => item.id === option.id));
  return <View accessibilityLabel={label} style={{gap: 8}}>
    {!value.length && <Text style={[theme.type.caption, {color: theme.colors.textTertiary}]}>{defaultI18n.t('next.shell.native.noLanguages')}</Text>}
    {/* The name keeps its own width and breaks only between words; when it and the reorder arrows do not fit on one line, the
        arrows move under it together, never squeezing the name into pieces ("Portico / 's / langua / ge", W4 F15). */}
    {value.map((language, index) => <View key={language.id} style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 4, backgroundColor: theme.colors.raisedBright, borderRadius: 10, paddingHorizontal: 8, paddingVertical: theme.isTV ? 0 : 4, minHeight: theme.isTV ? 64 : 40}}>
      <Text style={[shellType(theme.isTV ? 20 : 12, 700), {color: theme.colors.textSecondary, backgroundColor: alpha(theme.colors.ink, .55), padding: 4, borderRadius: 6}]}>{defaultI18n.number(index + 1)}</Text>
      <Focusable testID={controlID(testID, 'language', language.id)} ref={node => {if (node) languageRefs.current.set(language.id, node); else languageRefs.current.delete(language.id); if (index === 0 && initialFocusRef) initialFocusRef.current = node;}} accessibilityRole="button" accessibilityLabel={language.label} onPress={() => {languageReturn.current = languageRefs.current.get(language.id) ?? null; lastLanguage.current = language.id; setMenu(language);}} focusKind="row" style={{flexGrow: 1, flexShrink: 1, flexBasis: 'auto'}}><Text style={[shellType(theme.isTV ? 22 : 15, 700), {color: theme.colors.text}]}>{language.label}</Text></Focusable>
      {!theme.isTV && <View style={{flexDirection: 'row', alignItems: 'center', gap: 10, marginLeft: 'auto'}}>
        {index > 0 && <Focusable testID={controlID(testID, 'language', language.id, 'move-up')} accessibilityRole="button" accessibilityLabel={defaultI18n.t('settings.languages.moveUp', {language: language.label})} onPress={() => move(language.id, -1)} hitSlop={8}><Icon name="i-up" size={18} color={theme.colors.textTertiary}/></Focusable>}
        {index + 1 < value.length && <Focusable testID={controlID(testID, 'language', language.id, 'move-down')} accessibilityRole="button" accessibilityLabel={defaultI18n.t('settings.languages.moveDown', {language: language.label})} onPress={() => move(language.id, 1)} hitSlop={8}><Icon name="i-down" size={18} color={theme.colors.textTertiary}/></Focusable>}
        <Focusable testID={controlID(testID, 'language', language.id, 'remove')} accessibilityRole="button" accessibilityLabel={defaultI18n.t('settings.languages.remove', {language: language.label})} onPress={() => onChange(value.filter(item => item.id !== language.id))} hitSlop={8}><Icon name="i-x" size={18} color={theme.colors.textTertiary}/></Focusable>
      </View>}
    </View>)}
    {value.length < limit && remaining.length > 0 && <Focusable testID={controlID(testID, 'add')} ref={node => {addRef.current = node; if (!value.length && initialFocusRef) initialFocusRef.current = node;}} accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.shell.addLanguage')} onPress={() => setAdding(true)} style={{flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: theme.isTV ? 64 : 40, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.lineStrong}}><Icon name="i-plus" size={20}/><Text style={[shellType(theme.isTV ? 22 : 14, 700), {color: theme.colors.textSecondary}]}>{defaultI18n.t('next.shell.addLanguage')}</Text></Focusable>}
    <Menu testID={controlID(testID, 'language-menu', menu?.id ?? lastLanguage.current ?? '')} returnFocusRef={languageReturn} open={Boolean(menu)} onOpenChange={open => {if (!open) setMenu(null);}} title={menu?.label ?? label} presentation={theme.isTV ? 'sideSheet' : 'sheet'} items={menu ? [
      ...(value[0]?.id !== menu.id ? [{id: 'up', label: defaultI18n.t('settings.languages.moveUp', {language: menu.label}), onSelect: () => move(menu.id, -1)}] : []),
      ...(value[value.length - 1]?.id !== menu.id ? [{id: 'down', label: defaultI18n.t('settings.languages.moveDown', {language: menu.label}), onSelect: () => move(menu.id, 1)}] : []),
      {id: 'remove', label: defaultI18n.t('settings.languages.remove', {language: menu.label}), onSelect: () => onChange(value.filter(item => item.id !== menu.id))},
    ] : []}/>
    <Menu testID={controlID(testID, 'add-menu')} returnFocusRef={addRef} open={adding} onOpenChange={setAdding} title={defaultI18n.t('next.shell.addLanguage')} presentation={theme.isTV ? 'sideSheet' : 'sheet'} items={remaining.map(option => ({id: option.id, label: option.label, onSelect: () => {if (value.length < limit) onChange([...value, option]);}}))}/>
  </View>;
}

/** What the subtitle preview paints: the player's own caption palette (platform/playback/caption-style captionPaint). */
export type SubtitlePreviewPaint = Readonly<{scale: number; color: string; backgroundColor: string; edge: 'none' | 'outline' | 'shadow'; position: 'bottom' | 'raised' | 'top'}>;

/** Audio & subtitles' preview: a 16:9 stage (an optional still behind it) with one caption line drawn in the chosen size,
 * colour, background and position. The line is 5.2% of the stage's height at Medium, the proportion web draws. On TV the
 * stage is tv-more 25's strip above the rows (190 high, the page's width, 20 above the rows) with the line at the player's own 30 at Medium,
 * since a 16:9 stage at the page's width would fill the screen. */
export function SubtitlePreview({paint, source, visible = true, testID}: {paint: SubtitlePreviewPaint; source?: ArtworkSource; visible?: boolean; testID?: string}) {
  const theme = useTheme(), [height, setHeight] = useState(0), line = defaultI18n.t('settings.subtitlePreview.line');
  const cue = (theme.isTV ? 30 : height * .052) * paint.scale;
  const place = paint.position === 'top' ? {top: '8%' as const} : {bottom: paint.position === 'raised' ? '17%' as const : '6.5%' as const};
  const edge = paint.edge === 'none' ? {} : {textShadowColor: theme.colors.shadow, textShadowOffset: {width: 0, height: paint.edge === 'shadow' ? 2 : 0}, textShadowRadius: paint.edge === 'shadow' ? 3 : 1.5};
  return <View testID={testID} accessibilityRole="image" accessibilityLabel={line} onLayout={event => setHeight(event.nativeEvent.layout.height)}
    style={{width: '100%', maxWidth: theme.isTV ? undefined : 480, ...(theme.isTV ? {height: 190, marginBottom: 20} : {aspectRatio: 16 / 9}), borderRadius: 12, overflow: 'hidden', backgroundColor: theme.colors.ink, borderWidth: 1, borderColor: theme.colors.line}}>
    {source && <Artwork source={source} visible={visible} position={{x: .5, y: .3}}/>}
    {height > 0 && <View pointerEvents="none" style={{position: 'absolute', left: '5%', right: '5%', alignItems: 'center', ...place}}>
      <Text allowFontScaling={false} style={[shellType(cue, 600, cue * 1.3), {color: paint.color, backgroundColor: paint.backgroundColor,
        paddingHorizontal: cue * .38, paddingVertical: cue * .08, borderRadius: cue * .22, textAlign: 'center', ...edge}]}>{line}</Text>
    </View>}
  </View>;
}

const controlID = (prefix: string | undefined, ...parts: readonly string[]) => prefix ? focusTestID(prefix, JSON.stringify(parts)) : undefined;
