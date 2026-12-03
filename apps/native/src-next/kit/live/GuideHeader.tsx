import React from 'react';
import {Text, View} from 'react-native';
import {Chip} from '../controls/Chip';
import {Focusable} from '../controls/Focusable';
import {Icon, type IconName} from '../Icon';
import {useTheme} from '../theme';

/** The guide's inline pickers (phone-guide g1, final3-phone-07): a chip-like tappable button with a glyph, strong label, optional value and chevron. */
export function GuidePicker({icon, label, value, onPress, testID}: Readonly<{icon?: IconName; label: string; value?: string; onPress: () => void; testID?: string}>) {
  const theme = useTheme();
  const height = theme.spec.chip.height[theme.column];
  const radius = theme.spec.chip.radius[theme.column];
  const slop = Math.max(0, (theme.targets.touch - height) / 2);
  return <Focusable testID={testID} accessibilityRole="button" accessibilityLabel={value ? `${label}, ${value}` : label} onPress={onPress} focusRadius={radius}
    hitSlop={{top: slop, bottom: slop, left: slop, right: slop}}
    style={{flexDirection: 'row', alignItems: 'center', gap: theme.spec.chip.gap[theme.column], minHeight: height, paddingHorizontal: theme.spec.chip.paddingX[theme.column],
      borderRadius: radius, borderWidth: theme.space.hairline, borderColor: theme.colors.lineStrong, backgroundColor: theme.colors.raisedHigh, flexShrink: 0}}>
    {icon && <Icon name={icon} size={theme.spec.chip.icon[theme.column]} color={theme.colors.textSecondary}/>}
    <Text style={[theme.type.chip, {color: theme.colors.text}]}>{label}</Text>
    {value !== undefined && <Text style={[theme.type.rowHelp, {color: theme.colors.textSecondary}]}>{value}</Text>}
    <Icon name="i-chdown" size={15} color={theme.colors.textTertiary}/>
  </Focusable>;
}

export type GuideGroup = Readonly<{id: string; label: string; count?: number; icon?: IconName}>;
/** The channel groups as chips: All, Favorites, News … A phone draws their names only (phone-guide g1); from tablet width each
 * says its count, Favorites with its star (tablet-play 6, desktop-live live-guide). */
export function GuideGroups({groups, value, onValueChange}: Readonly<{groups: readonly GuideGroup[]; value: string; onValueChange: (id: string) => void}>) {
  const phone = useTheme().form === 'phone';
  return <>{groups.map(group => <Chip key={group.id} selected={group.id === value} count={phone ? undefined : group.count} icon={phone ? undefined : group.icon} onPress={() => onValueChange(group.id)}>{group.label}</Chip>)}</>;
}
