import React from 'react';
import {View} from 'react-native';
import {BrandBar} from '../states/BrandBar';

/** The page under a sheet that opened with nothing else to stand on: the wordmark's bar alone. */
export function AccountBackdrop({avatar}: {avatar?: React.ReactNode}) {
  return <View style={{flex: 1}}><BrandBar avatar={avatar}/></View>;
}
