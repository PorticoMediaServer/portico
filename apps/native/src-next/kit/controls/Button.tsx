import React, {forwardRef} from 'react';
import {ActivityIndicator, Platform, StyleSheet, Text, View, type TextStyle, type ViewStyle, type StyleProp} from 'react-native';
import {buttonSpec, emphasis, iconClass as iconClasses, type IconClass} from '@portico/design';
import {BlurView, glassRecipe} from '../../platform/native-blur';
import {Icon, type IconName} from '../Icon';
import {useTheme} from '../theme';
import {Focusable, type FocusableProps} from './Focusable';
import {buttonGeometry, colorAlpha, minimumHitSlop, progressFraction, type ButtonSize, type ButtonVariant} from './control-model';
import {useNativeObservation} from '../dev-observation';

export type ButtonProps = Omit<FocusableProps, 'children'> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  children?: React.ReactNode;
  icon?: IconName;
  trailingIcon?: IconName;
  iconSize?: number;
  /** Optional drawn glyph color; labels continue to use textStyle. */
  iconColor?: string;
  /** R4: the glyph's class. It sets the glyph's size for this form and its level of emphasis (a white primary button
   * keeps its ink). A transport button is `primary` unless it says otherwise; shuffle, repeat and tool glyphs are `secondary`. */
  iconClass?: IconClass;
  /** With `iconClass`: the control is on (repeat on, a panel's button while its panel is open), so its glyph is the accent. */
  active?: boolean;
  iconOnly?: boolean;
  /** The leading slot is drawn only for an icon or a running spinner, so an idle label stays centred on every platform. */
  loading?: boolean;
  textStyle?: StyleProp<TextStyle>;
  /** Lines the label may take: at least 2, so a label that does not fit on one line wraps and is never cut. The face grows to hold them. Larger text always wraps. */
  labelLines?: number;
  /** Where the button sits across its parent. React Native would stretch it, so the kit's own default is 'start' (content width); a centring parent's button says 'center'. */
  align?: 'start' | 'center' | 'end' | 'stretch';
};

export type ResumeButtonProps = ButtonProps & {progress: number; remaining?: React.ReactNode};
type ButtonContentProps = ButtonProps & {progress?: number; remaining?: React.ReactNode};
const paddingKeys = ['padding', 'paddingHorizontal', 'paddingVertical', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'paddingStart', 'paddingEnd', 'paddingBlock', 'paddingBlockStart', 'paddingBlockEnd', 'paddingInline', 'paddingInlineStart', 'paddingInlineEnd'] as const;

const ButtonContent = forwardRef<View, ButtonContentProps>(function ButtonContent({
  variant = 'primary', size = 'hero', children, icon, trailingIcon, iconSize, iconColor, iconClass, active, iconOnly = variant === 'icon', loading,
  disabled, style, textStyle, labelLines = 1, accessibilityState, hitSlop, progress, remaining, align = 'start', ...props
}, ref) {
  const theme = useTheme();
  // A link's label is a sentence: it wraps rather than cutting off, at every text size, unless it is given a height.
  const linkWraps = variant === 'link' && !theme.isTV && typeof StyleSheet.flatten(typeof style === 'function' ? undefined : style)?.height !== 'number';
  const grow = !iconOnly && (linkWraps || theme.fontScale > 1 || theme.textScale > 1);
  // Owner's rule (18 Nov): a label is never shrunk and never cut. A button is as wide as its label; where its place is too narrow for
  // that, the label takes a second line and the face grows to hold it. So a labelled button's height is a minimum, not a limit: the
  // same face every button already has at larger text.
  const lines = Math.max(labelLines, 2), fluid = !iconOnly;
  const geometry = buttonGeometry(size, theme.column, variant);
  const nativeStyle = StyleSheet.flatten(typeof style === 'function' ? undefined : style);
  const height = typeof nativeStyle?.height === 'number' ? nativeStyle.height : geometry.height;
  // A round icon button is the `icon` variant (and the round transport size). An icon-only action beside labelled ones (Add, Download, More) keeps the button's own corners.
  const radius = typeof nativeStyle?.borderRadius === 'number' ? nativeStyle.borderRadius : variant === 'icon' ? height / 2 : geometry.radius;
  const glyphSize = iconSize ?? (iconClass ? theme.scale.icon[iconClass].size : geometry.icon);
  const recipe = glassRecipe();
  const white = variant === 'primary';
  const tvDisabledPrimary = theme.isTV && white && disabled;
  // `danger` is a solid red fill with a dark label, the web's destructive look (select 22: the confirming half of Delete?).
  const danger = variant === 'danger', glass = variant === 'glass', iconButton = variant === 'icon';
  const androidGlass = glass && recipe.nativeBlur && Platform.OS === 'android';
  const foreground = tvDisabledPrimary ? theme.colors[buttonSpec.tvDisabledPrimary.foreground] : white || danger ? theme.colors.ink : variant === 'link' ? theme.colors.accentStrong : variant === 'text' ? theme.platform === 'web' ? theme.colors.textSecondary : theme.colors.accentStrong : theme.colors.text;
  const glyphColor = iconColor ?? (iconClass && !white ? theme.emphasis[active ? emphasis.active : iconClasses[iconClass].level] : foreground);
  const labelStyle = [theme.type.button, styles.label, {fontSize: geometry.fontSize * theme.textScale, color: foreground}, textStyle];
  const labelId = props.testID ?? props.focusId;
  const labelObservation = useNativeObservation<Text>({kind: 'text', semanticId: labelId ? `${labelId}/label` : undefined,
    flattenedStyle: typeof __DEV__ !== 'undefined' && __DEV__ ? StyleSheet.flatten(labelStyle) : undefined, declaredStyleComplete: true}, undefined, children);
  const fillObservation = useNativeObservation<View>({kind: 'view', semanticId: labelId ? `${labelId}/face` : undefined});
  const slop = minimumHitSlop(height, theme.isTV);
  const fraction = progress === undefined ? undefined : progressFraction(progress);
  const inline = theme.isTV && fraction !== undefined;
  const blocked = disabled || loading;

  return <Focusable {...props} ref={ref} disabled={blocked} focusRadius={props.focusRadius ?? radius}
    accessibilityRole={props.accessibilityRole ?? 'button'} accessibilityState={{...accessibilityState, busy: loading}}
    hitSlop={hitSlop ?? {top: slop, bottom: slop, left: slop, right: slop}}
    style={state => {
      const supplied = typeof style === 'function' ? style(state) : style, resolved = StyleSheet.flatten(supplied);
      const minimum = typeof resolved?.height === 'number' ? resolved.height : height;
      return [styles.button, {height, paddingHorizontal: iconOnly ? 0 : geometry.paddingX,
        width: iconOnly ? height : undefined, borderRadius: radius,
        opacity: disabled && !tvDisabledPrimary ? buttonSpec.disabledOpacity : 1},
        theme.isTV && variant === 'link' ? {marginHorizontal: -geometry.paddingX} : undefined,
        align === 'start' ? undefined : {alignSelf: align === 'center' ? 'center' : align === 'end' ? 'flex-end' : 'stretch'}, supplied,
        fluid ? {height: undefined, minHeight: Math.max(minimum, typeof resolved?.minHeight === 'number' ? resolved.minHeight : 0), paddingVertical: resolved?.paddingVertical ?? 4} : undefined,
        androidGlass ? styles.androidHost : undefined];
    }}>
    {state => {
      const suppliedStyle = StyleSheet.flatten(typeof style === 'function' ? style(state) : style);
      const glassAlpha = size === 'hero'
        ? (state.focused && theme.isTV ? 0.24 : state.hovered && !blocked ? 0.16 : 0.10)
        : (state.focused && theme.isTV ? buttonSpec.glass.focusedTvAlpha : state.hovered && !blocked ? buttonSpec.glass.hoverAlpha : buttonSpec.glass.alpha);
      const iconFill = blocked
        ? undefined
        : state.focused && theme.isTV
          ? colorAlpha(theme.colors.text, buttonSpec.glass.focusedTvAlpha)
          : state.hovered || state.pressed
            ? colorAlpha(theme.colors.text, 0.12)
            : undefined;
      const fillStyle = [StyleSheet.absoluteFill, {backgroundColor: tvDisabledPrimary ? colorAlpha(theme.colors[buttonSpec.tvDisabledPrimary.background], buttonSpec.tvDisabledPrimary.backgroundAlpha ?? 1) : white ? state.hovered && !blocked ? theme.colors.white : theme.colors.text : danger ? theme.colors.record : glass ? colorAlpha(theme.colors.text, glassAlpha) : iconButton ? iconFill ?? 'transparent' : 'transparent'}];
      if (typeof __DEV__ !== 'undefined' && __DEV__) fillObservation.recordDeclaredStyle(StyleSheet.flatten(fillStyle));
      const fill = <View ref={fillObservation.ref} style={fillStyle} />;
      const content = <View pointerEvents="none" style={[styles.content, {gap: suppliedStyle?.columnGap ?? suppliedStyle?.gap ?? geometry.gap}]}>
        {icon || loading ? <View style={{width: glyphSize, height: glyphSize, alignItems: 'center', justifyContent: 'center'}}>
          {loading ? <ActivityIndicator size={glyphSize} color={glyphColor} /> : icon ? <Icon name={icon} size={glyphSize} color={glyphColor} /> : null}
        </View> : null}
        {!iconOnly ? <Text {...labelObservation.textProps} numberOfLines={grow ? undefined : lines} style={labelStyle}>{children}</Text> : null}
        {inline && fraction !== undefined && !iconOnly ? <View style={[styles.inlineTrack, {backgroundColor: colorAlpha(white ? theme.colors.ink : theme.colors.text, .16)}]}><View style={[styles.fill, {width: `${fraction * 100}%`, backgroundColor: white ? theme.colors.accent : theme.colors.accentStrong}]} /></View> : null}
        {remaining !== undefined && !iconOnly ? <>
          <Text numberOfLines={grow ? undefined : 1} style={[theme.type.button, {fontSize: (theme.isTV ? 22 : geometry.fontSize) * theme.textScale, color: white ? colorAlpha(theme.colors.ink, .66) : theme.colors.textTertiary, flexShrink: grow ? 1 : undefined}, textStyle]}>{remaining}</Text>
        </> : null}
        {trailingIcon ? <Icon name={trailingIcon} size={glyphSize} color={glyphColor} /> : null}
      </View>;
      const edge = fraction !== undefined && !inline ? <View pointerEvents="none" style={[styles.edgeTrack, {borderBottomLeftRadius: suppliedStyle?.borderRadius ?? radius, borderBottomRightRadius: suppliedStyle?.borderRadius ?? radius, backgroundColor: colorAlpha(white ? theme.colors.ink : theme.colors.text, .14)}]}><View style={[styles.fill, {width: `${fraction * 100}%`, backgroundColor: white ? theme.colors.accent : theme.colors.accentStrong}]} /></View> : null;
      if (androidGlass) {
        const padding: ViewStyle = {paddingHorizontal: iconOnly ? 0 : geometry.paddingX, paddingVertical: fluid ? 4 : undefined};
        for (const key of paddingKeys) if (suppliedStyle?.[key] !== undefined) padding[key] = suppliedStyle[key];
        // A fluid button (no set height: it grows with its text) sizes its faces to their content, never shorter than the button
        // itself (a two-line chip at normal text); growing to fill, the native blur filled the screen (Android, large text).
        const face = fluid ? [styles.androidFace, styles.fluidFace, {minHeight: Math.max(typeof suppliedStyle?.height === 'number' ? suppliedStyle.height : height, typeof suppliedStyle?.minHeight === 'number' ? suppliedStyle.minHeight : 0)}] : styles.androidFace;
        // Android's backdrop capture skips a BlurView and its descendants. Keep the complete
        // face inside that subtree, so its own text, tint and progress cannot feed the blur.
        return <View pointerEvents="none" style={[face, {borderRadius: suppliedStyle?.borderRadius ?? radius, overflow: 'hidden'}]}>
          <BlurView style={face} overlayColor="transparent" blurType="dark" blurAmount={recipe.blurAmount} reducedTransparencyFallbackColor={theme.colors.raisedHigh}>
            {/* BlurView is an Android FrameLayout: keep one real RN child to lay out
                the face, and let the outer RN View clip its rounded corners. */}
            <View collapsable={false} style={[face, padding, {backgroundColor: suppliedStyle?.backgroundColor,
              alignItems: suppliedStyle?.alignItems ?? 'center', justifyContent: suppliedStyle?.justifyContent ?? 'center'}]}>
              {fill}{content}{edge}
            </View>
          </BlurView>
        </View>;
      }
      return <>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, {borderRadius: suppliedStyle?.borderRadius ?? radius, overflow: 'hidden'}]}>
        {glass && recipe.nativeBlur ? <BlurView style={StyleSheet.absoluteFill} blurType="dark" blurAmount={recipe.blurAmount} reducedTransparencyFallbackColor={theme.colors.raisedHigh} /> : null}
        {fill}
      </View>
      {content}{edge}
    </>;}}
  </Focusable>;
});

export const Button = forwardRef<View, ButtonProps>(function Button(props, ref) {return <ButtonContent {...props} ref={ref} />;});
export const ResumeButton = forwardRef<View, ResumeButtonProps>(function ResumeButton({icon = 'i-play', ...props}, ref) {return <ButtonContent {...props} icon={icon} ref={ref} />;});

const styles = StyleSheet.create({
  button: {alignItems: 'center', justifyContent: 'center', alignSelf: 'flex-start', flexShrink: 1},
  androidHost: {...Object.fromEntries(paddingKeys.map(key => [key, 0])), backgroundColor: 'transparent'},
  androidFace: {alignSelf: 'stretch', flexGrow: 1, flexShrink: 1}, fluidFace: {flexGrow: 0},
  content: {flexDirection: 'row', alignItems: 'center', maxWidth: '100%'}, label: {flexShrink: 1},
  inlineTrack: {width: 96, height: 6, borderRadius: 6, overflow: 'hidden', marginLeft: 8},
  edgeTrack: {position: 'absolute', bottom: 0, left: 0, right: 0, height: 4, overflow: 'hidden'},
  fill: {height: '100%', borderRadius: 6},
});
