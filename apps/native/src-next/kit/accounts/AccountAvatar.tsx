import React from 'react';
import {View} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {ProfileFace} from '../artwork';
import {useTheme} from '../theme';

/** The Portico Account signed in on this device, as its initial in a circle: before a server opens there is no profile
 * picture to show. Says who is signed in to a screen reader. */
export function AccountAvatar({name}: {name: string}) {
  const theme = useTheme();
  return <View accessible accessibilityRole="image" accessibilityLabel={defaultI18n.t('web.chooser.signedInAs', {name})}>
    <ProfileFace initial={([...name.trim()][0] ?? '').toUpperCase()} size={theme.isTV ? 56 : 32} scaleOnFocus={false}/>
  </View>;
}
