import React, {type ComponentProps, type ReactNode} from 'react';
import {ActivityIndicator, ScrollView, Text, View} from 'react-native';
import {tvAccountSpec} from '@portico/design';
import {FocusRegion} from '../focus';
import {useTheme} from '../theme';

/** A TV's "On this network" card: its heading, with the small spinner while it is looking, over what was found. */
export function TVNearbyServers({title, searching, children, ...region}: Omit<ComponentProps<typeof FocusRegion>, 'style'> & {title: string; searching: boolean}) {
  const theme = useTheme();
  return <FocusRegion {...region} style={{alignSelf: 'stretch', gap: 22}}>
    <View style={{flexDirection: 'row', alignItems: 'center', gap: 14}}>
      <Text accessibilityRole="header" style={[theme.type.bodyStrong, {color: theme.colors.text, flexShrink: 1}]}>{title}</Text>
      {searching && <ActivityIndicator size="small" color={theme.colors.accentStrong}/>}
    </View>
    {children}
  </FocusRegion>;
}

/** The servers in that card. More than fit scroll inside it, so the card and Search again stay on the screen; the list
 * reaches past its rows on every side so a focused row's ring is never clipped. */
export function TVNearbyServerList({children}: {children: ReactNode}) {
  const room = 16;
  return <ScrollView showsVerticalScrollIndicator={false} style={{alignSelf: 'stretch', flexGrow: 0, maxHeight: 460, margin: -room}}
    contentContainerStyle={{gap: tvAccountSpec.wide.list.gap, padding: room}}>{children}</ScrollView>;
}

/** What the card says when there is nothing to list: still looking, nothing found, or the search failed. */
export function TVNearbyServersNote({children, alert = false}: {children: string; alert?: boolean}) {
  const theme = useTheme();
  return <Text accessibilityRole={alert ? 'alert' : undefined} style={[theme.type.accountHint, {color: theme.colors.textSecondary}]}>{children}</Text>;
}
