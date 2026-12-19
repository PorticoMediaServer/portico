import React, {type ReactNode} from 'react';
import {Text, View, type ViewProps} from 'react-native';
import {Button} from '../controls';
import {FocusRegion, type FocusRegionProps} from '../focus';
import {useFrameMetrics} from '../frames/metrics';
import {frameSpec} from '@portico/design';
import {useTheme} from '../theme';

export function TVHomeSpotlight({hero, preview}: {hero: ReactNode; preview?: ReactNode}) {
  const {spec} = useTheme();
  // tv.html 1: the rows start at the preview line (520) with the page unscrolled. The frame puts its rows a row offset under
  // the hero, so the hero block ends that much higher; otherwise Home scrolled by the offset to anchor the row, lifting the
  // hero's words off their line too.
  return <View style={{height: preview ? spec.hero.tvHome.preview - frameSpec.hero.home.rowOffset.tv : spec.hero.tvHome.spotlight}}>
    {/* With a focused card the hero is that card's (owner, 18 Nov); the spotlight is drawn only when Home has no card. */}
    {!preview && <View pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>{hero}</View>}
    {preview && <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, height: spec.hero.tvHome.artwork}}>{preview}</View>}
  </View>;
}

export function TVHomeRow({onLayout, children}: {onLayout: ViewProps['onLayout']; children: ReactNode}) {
  return <View collapsable={false} onLayout={onLayout}>{children}</View>;
}

export function TVHomeCustomize({focus, label, description, onPress, onFocus, onLayout, disabled}: {
  focus: FocusRegionProps; label: string; description?: string; onPress: () => void; onFocus?: () => void; onLayout?: ViewProps['onLayout']; disabled: boolean;
}) {
  const theme = useTheme(), frame = useFrameMetrics();
  return <FocusRegion {...focus} order={['customize']} enabled={!disabled} onLayout={onLayout}
    style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: theme.space.lg, rowGap: theme.space.controlGap,
      paddingLeft: frame.gutter, paddingRight: frame.rightGutter, paddingVertical: theme.space.md}}>
    <Button focusId="customize" disabled={disabled} variant="glass" icon="i-sliders" onPress={onPress} onFocus={onFocus}>{label}</Button>
    {description ? <Text style={[theme.type.intro, {color: theme.colors.textTertiary, flexShrink: 1}]}>{description}</Text> : null}
  </FocusRegion>;
}
