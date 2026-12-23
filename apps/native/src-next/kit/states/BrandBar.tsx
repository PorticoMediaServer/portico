import React from 'react';
import {Image, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {frameSpec} from '@portico/design';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {headerWordmark} from '../shell/brand';
import {useTheme} from '../theme';

/** The top of a full-page touch screen that has no app around it (signing in, loading or opening a server, a failure
 * before the app opens): the Portico wordmark, with the signed-in person's picture at the end when one is known. The
 * bar keeps one height, so moving between these screens never shifts it. `centered` centres a wordmark that stands
 * alone over a tablet's centred form. */
export function BrandBar({avatar, centered = false}: {avatar?: React.ReactNode; centered?: boolean}) {
  const theme = useTheme(), insets = useSafeAreaInsets();
  return <View style={{paddingTop: insets.top, height: insets.top + frameSpec.header.backRow, paddingHorizontal: theme.gutter,
    flexDirection: 'row', alignItems: 'center', justifyContent: avatar ? 'space-between' : centered ? 'center' : 'flex-start'}}>
    <Image source={require('../../../assets/wordmark.png')} accessibilityLabel={defaultI18n.t('accounts.brand')} resizeMode="contain" style={headerWordmark.phone}/>
    {avatar}
  </View>;
}
