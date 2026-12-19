import React, {useCallback, useState} from 'react';
import {StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';
import {Artwork, type ArtworkSource} from '../artwork';
import {useTheme} from '../theme';
import {Lockup, type LockupProps} from './Lockup';
import {fittedLogoSize, heroTitleLogoBounds} from './cinematic';
import type {LayoutVariant} from './types';

export type HeroTitleLogoProps = Readonly<{
  title: string;
  logo?: ArtworkSource | null;
  align?: 'left' | 'center';
  variant?: LayoutVariant;
  long?: boolean;
  lines?: number;
  size?: number;
  lineRatio?: number;
  tracking?: number;
  lockupStyle?: StyleProp<TextStyle>;
  style?: StyleProp<ViewStyle>;
  maxWidth?: number;
  maxHeight?: number;
  visible?: boolean;
  testID?: string;
}>;

type LogoLoadState = Readonly<{
  key: string;
  status: 'loading' | 'ready' | 'error';
  size?: Readonly<{width: number; height: number}>;
}>;

/**
 * Renders a transparent title clearlogo (`images.logo` / `logoUrl`) at bounded
 * theatrical dimensions with automatic, zero-flash fallback to tightened `Lockup`
 * display typography whenever the clearlogo is absent, still decoding, or fails.
 */
export function HeroTitleLogo({
  title,
  logo,
  align,
  variant,
  long,
  lines,
  size,
  lineRatio,
  tracking,
  lockupStyle,
  style,
  maxWidth,
  maxHeight,
  visible = true,
  testID,
}: HeroTitleLogoProps) {
  const theme = useTheme();
  const resolvedAlign = align ?? (variant === 'phone-app' || variant === 'phone-web' || (!variant && theme.form === 'phone') ? 'center' : 'left');
  const defaultBounds = heroTitleLogoBounds(theme.form, variant);
  const bounds = {
    maxWidth: maxWidth ?? defaultBounds.maxWidth,
    maxHeight: maxHeight ?? defaultBounds.maxHeight,
  };
  const cacheKey = logo?.cacheKey ?? '';
  const [loadState, setLoadState] = useState<LogoLoadState | undefined>();
  const activeState = cacheKey && loadState?.key === cacheKey ? loadState : undefined;
  const ready = activeState?.status === 'ready';
  const failed = activeState?.status === 'error';

  const handleSize = useCallback((natural: Readonly<{width: number; height: number}>) => {
    if (!cacheKey) return;
    setLoadState(prev => ({
      key: cacheKey,
      status: prev?.key === cacheKey ? prev.status : 'loading',
      size: natural,
    }));
  }, [cacheKey]);

  const handleReady = useCallback(() => {
    if (!cacheKey) return;
    setLoadState(prev => ({
      key: cacheKey,
      status: 'ready',
      size: prev?.key === cacheKey ? prev.size : undefined,
    }));
  }, [cacheKey]);

  const handleError = useCallback(() => {
    if (!cacheKey) return;
    setLoadState({key: cacheKey, status: 'error'});
  }, [cacheKey]);

  const lockupProps: LockupProps = {
    title,
    long,
    lines,
    size,
    lineRatio,
    tracking,
    variant,
    style: [{
      flexShrink: 0,
      textAlign: resolvedAlign,
      textShadowColor: `${theme.colors.ink}B8`,
      textShadowOffset: {width: 0, height: 2},
      textShadowRadius: 22,
    }, lockupStyle],
  };

  if (!logo || failed) {
    return <View testID={testID} style={[{alignItems: resolvedAlign === 'center' ? 'center' : 'flex-start'}, style]}>
      <Lockup {...lockupProps} />
    </View>;
  }

  const fitted = activeState?.size
    ? fittedLogoSize(activeState.size.width, activeState.size.height, bounds)
    : {width: bounds.maxWidth, height: bounds.maxHeight};
  const alignmentStyle: ViewStyle = {alignItems: resolvedAlign === 'center' ? 'center' : 'flex-start'};

  return <View testID={testID} style={[alignmentStyle, style]}>
    {!ready && <Lockup {...lockupProps} />}
    <View
      accessible={ready}
      accessibilityRole={ready ? 'header' : undefined}
      accessibilityLabel={ready ? title : undefined}
      style={ready
        ? {width: fitted.width, height: fitted.height, maxWidth: '100%'}
        : [styles.decodingOverlay, {width: bounds.maxWidth, height: bounds.maxHeight}]}>
      <Artwork
        source={logo}
        alt={ready ? title : ''}
        width={ready ? fitted.width : bounds.maxWidth}
        height={ready ? fitted.height : bounds.maxHeight}
        fit="contain"
        resizeMode="contain"
        position={{x: resolvedAlign === 'center' ? 0.5 : 0, y: 1}}
        sized
        priority
        shimmer={false}
        visible={visible}
        onSize={handleSize}
        onReady={handleReady}
        onError={handleError}
      />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  decodingOverlay: {
    position: 'absolute',
    opacity: 0,
    pointerEvents: 'none',
  },
});
