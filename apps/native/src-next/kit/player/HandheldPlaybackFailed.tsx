import React from 'react';
import {Text, View} from 'react-native';
import {clockText} from '../../../../../packages/client-core/src/presentation/kit-model/text';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {Button} from '../controls';
import {textLines, useTheme} from '../theme';
import {shellType} from '../shell/visual';
import type {NativePlaybackFailure} from './PlaybackFailed';
import {failureBody, failureTitle} from '../../screens/watch/failure-words';

/** A compact state inside the picture, leaving the player's own exit controls usable. */
export function NativeHandheldPlaybackFailed({failure, retry, differentVersion}: {failure: NativePlaybackFailure; retry?: () => void; differentVersion?: () => void}) {
  const t = defaultI18n.t, theme = useTheme();
  return <View testID="watch-handheld-failed" pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, justifyContent: 'center', alignItems: 'center'}}>
    <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: '#03080ce6'}}/>
    <View testID="watch-handheld-failure" pointerEvents="box-none" style={{maxWidth: '80%', alignItems: 'center', gap: 4}}>
      <Text accessibilityRole="header" {...textLines(1)} style={[shellType(16, 700), {color: theme.colors.text, textAlign: 'center'}]}>{failureTitle(failure.ended)}</Text>
      <Text {...textLines(2)} style={[shellType(13, 400), {color: theme.colors.textSecondary, textAlign: 'center'}]}>{failureBody(failure.reason, clockText(failure.positionSeconds) ?? '', failure.ended)}</Text>
      {retry && <Button testID="watch-handheld-retry" size="compact" style={{alignSelf: 'center'}} onPress={retry}>{t('next.states.tryAgain')}</Button>}
      {differentVersion && <Button testID="watch-handheld-version" size="compact" variant="glass" style={{alignSelf: 'center'}} onPress={differentVersion}>{t('next.overlays.differentVersion')}</Button>}
    </View>
  </View>;
}
