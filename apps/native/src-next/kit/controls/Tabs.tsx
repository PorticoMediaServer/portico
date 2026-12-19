import React, {useId} from 'react';
import {ScrollView, StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';
import {tabsSpec, typeScale} from '@portico/design';
import {focusTestID} from '../focus';
import {nativeType, useTheme} from '../theme';
import {Focusable, type FocusableProps} from './Focusable';
import {colorAlpha, enabledChoice, minimumHitSlop} from './control-model';
import {useControlValue} from './useControlValue';
import {TVRow} from '../layout/TVRow';
import {Icon, type IconName} from '../Icon';
import {BlurView, glassRecipe} from '../../platform/native-blur';

export type TabItem = {value: string; label: React.ReactNode; count?: string | number; disabled?: boolean; panel?: React.ReactNode;
  /** Segmented only: a glyph before the label (List | Guide, final3-phone-07), as the web's. */
  icon?: IconName};
export type TabsProps = {
  items: readonly TabItem[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
  /** Section position markers retain typography but offer no focus or action. */
  passive?: boolean;
  /** TV: the tabs sit beside a title, on its line (tabsSpec.pivot); elsewhere ignored. */
  pivots?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  itemProps?: (item: TabItem) => Omit<FocusableProps, 'children'>;
  testID?: string;
};
export type SegmentedProps = Omit<TabsProps, 'contentContainerStyle'> & {variant?: 'glass' | 'browse' | 'phone';
  /** Stretch across the row, each segment growing from its own label's width (never equal widths that cut a longer label);
   *  segments that cannot fit at a large text size move to a second line whole, never breaking a word. */
  fill?: boolean};

/** Native icon/custom labels live in a View; plain text receives the kit typography. */
function ChoiceLabel({children, style, wrap = false, count, countStyle}: {children: React.ReactNode; style: StyleProp<TextStyle>; wrap?: boolean; count?: string | number; countStyle?: StyleProp<TextStyle>}) {
  const label = typeof children === 'string' || typeof children === 'number'
    ? <Text numberOfLines={wrap ? undefined : 1} style={[style, wrap && {flexShrink: 1}]}>{children}</Text>
    : <View style={{flexDirection: 'row', alignItems: 'center', flexShrink: 1}}>{children}</View>;
  return count === undefined ? label : <View style={{flexDirection: 'row', alignItems: 'center'}}>{label}<Text style={countStyle}>{count}</Text></View>;
}

export function Tabs({items, value, defaultValue, onValueChange, disabled, passive = false, pivots = false, accessibilityLabel, style, contentContainerStyle, itemProps, testID}: TabsProps) {
  const theme = useTheme();
  const id = useId();
  const [current, setCurrent] = useControlValue(value, defaultValue ?? enabledChoice(items) ?? '', onValueChange);
  const active = items.find(item => item.value === current);
  const countStyle: TextStyle = {marginLeft: 6, paddingVertical: 1, paddingHorizontal: 7, borderRadius: 9, overflow: 'hidden',
    fontFamily: 'Manrope-Bold', fontSize: 12 * theme.textScale, fontWeight: '700', backgroundColor: theme.colors.raisedBright, color: theme.colors.textSecondary};
  // W-17: on TV the strip is a plain row. A horizontal ScrollView is focusable on Android, so with
  // passive (unfocusable) tabs it took D-pad focus itself: no visible focus, and Right went nowhere.
  // A TV strip has a few tabs and never needs to scroll.
  // The rule under the tabs is the strip's box's, not the tabs' own row's: it runs the page's full width however few tabs there are.
  const pivot = pivots && theme.isTV, inset = pivot ? tabsSpec.pivot.insetX : tabsSpec.insetX[theme.column];
  const padTop = pivot ? tabsSpec.pivot.paddingY : tabsSpec.paddingTop[theme.column], padBottom = pivot ? tabsSpec.pivot.paddingY : tabsSpec.paddingBottom[theme.column];
  const pivotPadX = pivot ? Math.max(inset, 20) : inset;
  const labelType = pivot ? nativeType({...typeScale.tenFoot.tab, size: tabsSpec.pivot.size}, theme.textScale) : theme.type.tab;
  const stripStyle = pivot
    ? [styles.tabs, {gap: 6}, contentContainerStyle]
    : [styles.tabs, {gap: tabsSpec.gap[theme.column] - 2 * inset, paddingHorizontal: theme.gutter}, contentContainerStyle, inset ? {marginHorizontal: -inset} : null];
  const strip = (children: React.ReactNode) => pivot
    ? <View testID={testID ? `${testID}-capsule` : undefined} style={styles.pivotCapsule}>
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.pivotBackdrop]}>
          {glassRecipe().nativeBlur
            ? <>
                <BlurView pointerEvents="none" style={StyleSheet.absoluteFill} blurType="dark" blurAmount={18} reducedTransparencyFallbackColor="rgba(7,16,24,0.72)"/>
                <View pointerEvents="none" style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(7,16,24,0.42)'}]}/>
              </>
            : <View pointerEvents="none" style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(7,16,24,0.72)'}]}/>}
        </View>
        <View focusable={false} style={stripStyle} accessibilityRole={passive ? undefined : 'tablist'} accessibilityLabel={accessibilityLabel}>{children}</View>
      </View>
    : theme.isTV
      ? <View focusable={false} style={[stripStyle, {alignSelf: 'flex-start'}]} accessibilityRole={passive ? undefined : 'tablist'} accessibilityLabel={accessibilityLabel}>{children}</View>
      : <TVRow><ScrollView horizontal showsHorizontalScrollIndicator={false} style={{overflow: 'visible'}} contentContainerStyle={stripStyle}
        accessibilityRole={passive ? undefined : 'tablist'} accessibilityLabel={accessibilityLabel}>{children}</ScrollView></TVRow>;
  return <View style={style} testID={testID}>
    {/* TV draws its tabs over the page with no rule under the strip; pivot tabs use a frosted glass capsule with a luminous selected pill, non-pivot TV tabs keep the underline. */}
    <View style={{borderBottomWidth: theme.isTV ? 0 : 1, borderBottomColor: theme.colors.line}}>{strip(items.map(item => {
        const childProps = itemProps?.(item);
        const blocked = disabled || item.disabled;
        const selected = item.value === current;
        const inactiveColor = pivot ? theme.colors.textSecondary : theme.colors.textTertiary;
        if (passive) return <View key={item.value} testID={testID ? `${testID}-item-${item.value}` : undefined} focusable={false}
          accessibilityState={{selected}} style={{paddingTop: padTop, paddingBottom: padBottom, paddingHorizontal: pivotPadX, ...(pivot ? {borderRadius: 999, backgroundColor: selected ? 'rgba(255,255,255,0.18)' : 'transparent'} : null)}}>
          <ChoiceLabel wrap={theme.fontScale > 1} count={item.count} countStyle={countStyle} style={[labelType, {color: selected ? theme.colors.text : inactiveColor}]}>{item.label}</ChoiceLabel>
          {selected && !pivot ? <View pointerEvents="none" style={[styles.underline, {left: inset, right: inset, height: tabsSpec.underline[theme.column], backgroundColor: theme.colors.accent}]} /> : null}
        </View>;
        return <Focusable {...childProps} testID={childProps?.testID ?? (testID ? `${testID}-item-${item.value}` : undefined)} focusId={childProps?.focusId ?? (testID ? focusTestID(testID, item.value) : childProps?.testID)} key={item.value} nativeID={`${id}-${item.value}`} accessibilityRole="tab"
          accessibilityLabel={childProps?.accessibilityLabel ?? (item.count !== undefined && (typeof item.label === 'string' || typeof item.label === 'number') ? `${item.label}, ${item.count}` : undefined)}
          disabled={blocked} accessibilityState={{...childProps?.accessibilityState, selected}}
          // R1: on TV a tab takes the one focus look, the ring with its gap and glow outside it (a TV strip is a plain row that
          // never clips); the tight inset ring touched the label and the underline (r7 controls-tabs-1).
          focusRadius={pivot ? 999 : theme.isTV ? 12 : 4} focusInset={!theme.isTV} focusKind={theme.isTV ? 'button' : 'row'} onPress={event => {if (!blocked) {setCurrent(item.value); childProps?.onPress?.(event);}}}
          style={state => [{paddingTop: padTop, paddingBottom: padBottom, paddingHorizontal: pivotPadX, opacity: blocked ? .45 : 1,
            ...(pivot ? {borderRadius: 999, backgroundColor: selected ? 'rgba(255,255,255,0.18)' : 'transparent'} : null)},
            typeof childProps?.style === 'function' ? childProps.style(state) : childProps?.style]}>
          {pivot
            ? state => <ChoiceLabel wrap={theme.fontScale > 1} count={item.count} countStyle={countStyle} style={[labelType, {color: selected || state.focused ? theme.colors.text : inactiveColor}]}>{item.label}</ChoiceLabel>
            : <>
                <ChoiceLabel wrap={theme.fontScale > 1} count={item.count} countStyle={countStyle} style={[labelType, {color: selected ? theme.colors.text : inactiveColor}]}>{item.label}</ChoiceLabel>
                {selected ? <View pointerEvents="none" style={[styles.underline, {left: inset, right: inset, height: tabsSpec.underline[theme.column], backgroundColor: theme.colors.accent}]} /> : null}
              </>}
        </Focusable>;
    }))}</View>
    {active?.panel !== undefined ? <View role="tabpanel" accessibilityLabelledBy={`${id}-${active.value}`}>{active.panel}</View> : null}
  </View>;
}

export function Segmented({items, value, defaultValue, onValueChange, variant = 'glass', fill = false, disabled, accessibilityLabel, style, itemProps, testID}: SegmentedProps) {
  const theme = useTheme();
  const [current, setCurrent] = useControlValue(value, defaultValue ?? enabledChoice(items) ?? '', onValueChange);
  const phone = variant === 'phone';
  const height = theme.isTV ? 64 : phone ? 28 : 34;
  const slop = minimumHitSlop(height + 6, theme.isTV);
  return <View accessibilityRole="radiogroup" accessibilityLabel={accessibilityLabel} testID={testID}
    style={[styles.segmented, fill && {flexWrap: 'wrap'}, {alignSelf: theme.isTV || fill ? 'stretch' : 'flex-start', borderRadius: theme.isTV ? 18 : phone ? 9 : 11, padding: theme.isTV ? 8 : 3, gap: theme.isTV ? 8 : 0,
      backgroundColor: theme.isTV ? colorAlpha(theme.colors.text, .06) : variant === 'glass' ? theme.colors.ink : phone ? theme.colors.raisedBright : theme.colors.raisedHigh,
      borderColor: variant === 'glass' ? theme.colors.line : 'transparent', borderWidth: !theme.isTV && variant === 'glass' ? 1 : 0}, style]}>
    {items.map(item => {
      const childProps = itemProps?.(item);
      const blocked = disabled || item.disabled;
      const selected = item.value === current;
      return <Focusable {...childProps} testID={childProps?.testID ?? (testID ? `${testID}-item-${item.value}` : undefined)} focusId={childProps?.focusId ?? (testID ? focusTestID(testID, item.value) : childProps?.testID)} key={item.value} accessibilityRole="radio" accessibilityState={{...childProps?.accessibilityState, checked: selected}}
        disabled={blocked} focusKind="row" focusRadius={theme.isTV ? 12 : phone ? 7 : 8} focusInset
        hitSlop={childProps?.hitSlop ?? {top: slop, bottom: slop}}
        onPress={event => {if (!blocked) {setCurrent(item.value); childProps?.onPress?.(event);}}}
        style={state => [styles.segment, {minHeight: height, borderRadius: theme.isTV ? 12 : phone ? 7 : 8, paddingHorizontal: theme.isTV ? 20 : fill ? 6 : phone ? 11 : 14,
          // A TV segment grows from its own label's width (not from zero): a group placed at its own width (a Filters toggle at
          // a row's end) keeps its labels, and a full-width group still shares the row and shrinks as before.
          ...(theme.isTV ? {flexGrow: 1, flexShrink: 1, flexBasis: 'auto' as const} : fill ? {flexGrow: 1, flexShrink: 0, flexBasis: 'auto' as const} : {}), borderWidth: theme.isTV ? 1.5 : 0, borderColor: theme.isTV && selected ? colorAlpha(theme.colors.accentStrong, .7) : 'transparent',
          backgroundColor: !theme.isTV && selected ? variant === 'browse' ? theme.colors.raisedBright : colorAlpha(theme.colors.text, .16) : 'transparent', opacity: blocked ? .45 : 1},
          typeof childProps?.style === 'function' ? childProps.style(state) : childProps?.style]}>
        {state => <>
          {theme.isTV ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, {borderRadius: 12, backgroundColor: selected ? colorAlpha(theme.colors.accent, state.focused ? .4 : .26) : state.focused ? colorAlpha(theme.colors.text, .2) : 'transparent'}]} /> : null}
          {item.icon ? <View style={{flexDirection: 'row', alignItems: 'center', gap: theme.isTV ? 10 : 6}}>
            <Icon name={item.icon} size={theme.isTV ? 24 : 16} color={selected || state.focused ? theme.colors.text : theme.isTV ? theme.colors.textSecondary : theme.colors.textTertiary}/>
            <ChoiceLabel wrap={!theme.isTV || theme.fontScale > 1} style={[theme.type.button, {textAlign: 'center'}, {color: selected || state.focused ? theme.colors.text : theme.isTV ? theme.colors.textSecondary : theme.colors.textTertiary, fontSize: (theme.isTV ? 24 : phone ? 13 : 14) * theme.textScale}]}>{item.label}</ChoiceLabel>
          </View>
          : <ChoiceLabel wrap={!theme.isTV || theme.fontScale > 1} style={[theme.type.button, {textAlign: 'center'}, {color: selected || state.focused ? theme.colors.text : theme.isTV ? theme.colors.textSecondary : theme.colors.textTertiary, fontSize: (theme.isTV ? 24 : phone ? 13 : 14) * theme.textScale}]}>{item.label}</ChoiceLabel>}
        </>}
      </Focusable>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  tabs: {flexDirection: 'row', alignItems: 'stretch'},
  pivotCapsule: {alignSelf: 'flex-start', position: 'relative', borderRadius: 999, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', padding: 6},
  pivotBackdrop: {borderRadius: 999, overflow: 'hidden'},
  underline: {position: 'absolute', left: 0, right: 0, bottom: -1, borderRadius: 3},
  segmented: {flexDirection: 'row', alignSelf: 'flex-start'},
  segment: {alignItems: 'center', justifyContent: 'center', flexShrink: 1, minWidth: 38},
});
