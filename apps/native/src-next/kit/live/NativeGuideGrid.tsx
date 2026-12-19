import React, {type ComponentProps, type Ref} from 'react';
import {Text, View, VirtualizedList} from 'react-native';
import {GestureDetector} from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';
import {Focusable} from '../controls';
import {FocusRegion} from '../focus';
import {Icon} from '../Icon';
import {useTheme} from '../theme';
import {guideSpec} from './Guide';
import {GuideRuler} from './GuideRuler';

type Shift = ComponentProps<typeof Animated.View>['style'];

const hexAlpha = (color: string, opacity: number): string =>
  color.startsWith('#') && (color.length === 7 || color.length === 9)
    ? `${color.slice(0, 7)}${Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0')}`
    : color;

export function NativeGuideGrid({gesture, rows, listRef, region, ruler, marker, docked}: {
  gesture: ComponentProps<typeof GestureDetector>['gesture'];
  rows: ComponentProps<typeof VirtualizedList<number>>;
  listRef: Ref<VirtualizedList<number>>;
  region: ComponentProps<typeof FocusRegion>;
  ruler?: ComponentProps<typeof GuideRuler>;
  marker?: Readonly<{channelWidth: number; nowAt: number; clock?: string; shift: Shift; pill: Shift; past?: Shift}>;
  docked?: Readonly<{earlier: Shift; later: Shift; label: string; earlierLabel: string; laterLabel: string; onPress: () => void}>;
}) {
  const theme = useTheme();
  const rulerHeight = guideSpec.ruler + (theme.isTV ? theme.space.sm : 0);
  const pastGradient = `linear-gradient(to right, ${hexAlpha(theme.colors.ink, 0.38)} 0%, ${hexAlpha(theme.colors.ink, 0.12)} 100%)`;
  return <GestureDetector gesture={gesture}><View style={{flex: 1}}>
    {ruler && <GuideRuler {...ruler}/>}
    <FocusRegion {...region} style={{flex: 1}}><VirtualizedList {...rows} ref={listRef}/></FocusRegion>
    {marker && <>
      {marker.past && <Animated.View pointerEvents="none" accessible={false}
        style={[{position: 'absolute', left: marker.channelWidth, top: guideSpec.ruler, bottom: 0, experimental_backgroundImage: pastGradient}, marker.past]}/>}
      <View testID="live-now-ruler-marker" pointerEvents="none" style={{position: 'absolute', left: marker.channelWidth, right: 0, top: 0, height: rulerHeight, overflow: 'hidden'}}>
        {theme.isTV ? (() => {
          const pillWidth = guideSpec.nowPill / 2;
          const paneWidth = ruler?.paneWidth ?? 0;
          const pillLeft = paneWidth > 0
            ? Math.max(0, Math.min(marker.nowAt - pillWidth / 2, paneWidth - pillWidth))
            : Math.max(0, marker.nowAt - pillWidth / 2);
          return <View testID="live-now-pill" style={{position: 'absolute', left: pillLeft, top: 0, width: pillWidth, alignItems: 'center'}}>
            <View style={{width: '100%', minHeight: theme.type.rowHelp.lineHeight, paddingVertical: 2, alignItems: 'center', justifyContent: 'center',
              borderRadius: theme.baseRadii.control, backgroundColor: theme.colors.accentStrong}}>
              <Text style={[theme.type.rowHelp, {color: theme.colors.ink, fontFamily: theme.type.groupLabel.fontFamily}]}>{marker.clock}</Text>
            </View>
            <View testID="live-now-pointer" style={{width: 0, height: 0, borderLeftWidth: 4, borderRightWidth: 4, borderTopWidth: 5,
              borderLeftColor: 'transparent', borderRightColor: 'transparent', borderTopColor: theme.colors.accentStrong}}/>
          </View>;
        })() : <Animated.View style={[{position: 'absolute', left: marker.nowAt, top: 0, height: rulerHeight}, marker.shift]}>
          <Animated.View testID="live-now-pill" style={[{position: 'absolute', top: 0, width: guideSpec.nowPill / 2, alignItems: 'center'}, marker.pill]}>
            <View style={{width: '100%', minHeight: theme.type.rowHelp.lineHeight, paddingVertical: 2, alignItems: 'center', justifyContent: 'center',
              borderRadius: theme.baseRadii.control, backgroundColor: theme.colors.accentStrong}}>
              <Text style={[theme.type.rowHelp, {color: theme.colors.ink, fontFamily: theme.type.groupLabel.fontFamily}]}>{marker.clock}</Text>
            </View>
            <View testID="live-now-pointer" style={{width: 0, height: 0, borderLeftWidth: 4, borderRightWidth: 4, borderTopWidth: 5,
              borderLeftColor: 'transparent', borderRightColor: 'transparent', borderTopColor: theme.colors.accentStrong}}/>
          </Animated.View>
        </Animated.View>}
      </View>
    </>}
    {docked && ruler && (['earlier', 'later'] as const).map(direction => <Animated.View key={direction}
      style={[{position: 'absolute', top: theme.space.hairline * 3,
        ...(direction === 'earlier' ? {left: ruler.channelWidth + theme.space.xs} : {right: theme.space.xs})}, docked[direction]]}>
      <Focusable testID={`live-docked-now-${direction}`} accessibilityRole="button" accessibilityLabel={direction === 'earlier' ? docked.earlierLabel : docked.laterLabel}
        onPress={docked.onPress} style={{minHeight: theme.type.rowLabel.lineHeight, paddingHorizontal: theme.space.sm, borderRadius: theme.baseRadii.control,
          backgroundColor: theme.colors.accentStrong, flexDirection: 'row', alignItems: 'center'}}>
        {direction === 'earlier' && <Icon name="i-left" size={theme.type.rowHelp.fontSize} color={theme.colors.ink}/>}
        <Text style={[theme.type.rowHelp, {color: theme.colors.ink}]}>{docked.label}</Text>
        {direction === 'later' && <Icon name="i-right" size={theme.type.rowHelp.fontSize} color={theme.colors.ink}/>}
      </Focusable>
    </Animated.View>)}
  </View></GestureDetector>;
}
