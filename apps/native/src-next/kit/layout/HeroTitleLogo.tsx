import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {View, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';
import {Artwork, type ArtworkSource} from '../artwork';
import {useTheme} from '../theme';
import {Lockup, type LockupProps} from './Lockup';
import {fittedLogoSize, heroTitleLogoBounds, smallArtworkUrl} from './cinematic';
import type {LayoutVariant} from './types';

export const HERO_LOGO_FALLBACK_TIMEOUT_MS = 4500;
export const HERO_LOGO_ARRIVAL_MS = 160;

export type HeroTitleLogoProps = Readonly<{
  title: string;
  logo?: ArtworkSource | null;
  logoDimensions?: Readonly<{width: number; height: number}>;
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
}>;

/**
 * Renders a transparent title clearlogo (`images.logo` / `logoUrl`) inside a
 * stable, immutable bottom-anchored box with zero Lockup flash while loading.
 * Falls back to tightened `Lockup` display typography only when the clearlogo
 * is absent, fails to load, or exceeds the 2500 ms safety timeout.
 */
export function HeroTitleLogo({
  title,
  logo,
  logoDimensions,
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
  const sizedLogo = useMemo<ArtworkSource | null | undefined>(() => {
    if (!logo) return logo;
    const uri = smallArtworkUrl(logo.uri);
    if (uri === logo.uri) return logo;
    return {...logo, uri, cacheKey: `${logo.cacheKey}|size=small`};
  }, [logo]);
  const cacheKey = sizedLogo?.cacheKey ?? '';
  const [loadState, setLoadState] = useState<LogoLoadState | undefined>();
  const activeState = cacheKey && loadState?.key === cacheKey ? loadState : undefined;
  const ready = activeState?.status === 'ready';
  const failed = activeState?.status === 'error';

  useEffect(() => {
    if (!cacheKey || !visible || ready || failed) return;
    const timer = setTimeout(() => {
      setLoadState(prev => prev?.key === cacheKey && prev.status === 'ready' ? prev : {key: cacheKey, status: 'error'});
    }, HERO_LOGO_FALLBACK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [cacheKey, failed, ready, visible]);

  const handleReady = useCallback(() => {
    if (!cacheKey) return;
    setLoadState({key: cacheKey, status: 'ready'});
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

  const alignmentStyle: ViewStyle = {alignItems: resolvedAlign === 'center' ? 'center' : 'flex-start'};

  if (!sizedLogo || failed) {
    return <View testID={testID} style={[alignmentStyle, style]}>
      <Lockup {...lockupProps} />
    </View>;
  }

  const box = logoDimensions && Number.isFinite(logoDimensions.width) && logoDimensions.width > 0 && Number.isFinite(logoDimensions.height) && logoDimensions.height > 0
    ? fittedLogoSize(logoDimensions.width, logoDimensions.height, bounds)
    : {width: bounds.maxWidth, height: bounds.maxHeight};

  return <View testID={testID} style={[alignmentStyle, style]}>
    <View
      accessible={!theme.isTV}
      focusable={theme.isTV ? false : undefined}
      importantForAccessibility={theme.isTV ? 'no-hide-descendants' : undefined}
      accessibilityRole={theme.isTV ? undefined : 'header'}
      accessibilityLabel={theme.isTV ? undefined : title}
      style={{width: box.width, height: box.height, maxWidth: '100%', justifyContent: 'flex-end'}}>
      <Artwork
        source={sizedLogo}
        alt={theme.isTV ? undefined : title}
        width={box.width}
        height={box.height}
        fit="contain"
        resizeMode="contain"
        position={{x: resolvedAlign === 'center' ? 0.5 : 0, y: 1}}
        priority
        arrivalDurationMs={HERO_LOGO_ARRIVAL_MS}
        shimmer={false}
        visible={visible}
        onSize={handleReady}
        onLoad={handleReady}
        onReady={handleReady}
        onError={handleError}
      />
    </View>
  </View>;
}
