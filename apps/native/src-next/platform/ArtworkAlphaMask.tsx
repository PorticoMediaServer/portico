import React, {useState} from 'react';
import {StyleSheet} from 'react-native';
import MaskedView from '@react-native-masked-view/masked-view';
import Svg, {Defs, LinearGradient, Mask, Rect, Stop} from 'react-native-svg';

/** C2-continuous smootherstep samples from transparent (0) to opaque (1) over `[0, opaqueAt]`.
 * Zero slope at both endpoints avoids Mach bands and dissolves artwork seamlessly before the edge. */
const EASE_SAMPLES = [0, 0.14, 0.28, 0.44, 0.62, 0.8, 1] as const;
const round = (value: number) => Math.round(value * 1000) / 1000;
const smootherstep = (t: number) => t * t * t * (t * (6 * t - 15) + 10);

export function easedAlphaStops(opaqueAt: number): readonly Readonly<{offset: number; opacity: number}>[] {
  const clamped = Math.max(0, Math.min(1, opaqueAt));
  if (clamped <= 0) return [{offset: 0, opacity: 1}];
  return EASE_SAMPLES.map(t => ({offset: round(t * clamped), opacity: round(smootherstep(t))}));
}

/** A stationary alpha mask; the authenticated Image and its drift stay inside.
 * Re-measures on layout changes (tablet rotation, growing title heads) so the mask never pins to an old size. */
export function ArtworkAlphaMask({leftOpaqueAt, bottomOpaqueAt, children}: {
  leftOpaqueAt: number; bottomOpaqueAt: number; children: React.ReactNode;
}) {
  const [size, setSize] = useState<Readonly<{width: number; height: number}>>();
  const leftStops = leftOpaqueAt > 0 ? easedAlphaStops(leftOpaqueAt) : undefined;
  const bottomStops = bottomOpaqueAt > 0 ? easedAlphaStops(bottomOpaqueAt) : undefined;
  const svgKey = size ? `${Math.round(size.width)}x${Math.round(size.height)}` : undefined;
  return <MaskedView style={StyleSheet.absoluteFillObject} androidRenderingMode="hardware"
    onLayout={event => {
      const {width, height} = event.nativeEvent.layout;
      if (width <= 0 || height <= 0) return;
      setSize(current => current && Math.round(current.width) === Math.round(width) && Math.round(current.height) === Math.round(height) ? current : {width, height});
    }}
    maskElement={
      <Svg key={svgKey} accessible={false} pointerEvents="none" width={size?.width ?? '100%'} height={size?.height ?? '100%'} viewBox="0 0 1000 1000" preserveAspectRatio="none">
        <Defs>
          {leftStops && <LinearGradient id="alpha-left" x1="0%" y1="0%" x2="100%" y2="0%">
            {leftStops.map(stop => <Stop key={stop.offset} offset={stop.offset} stopColor="#fff" stopOpacity={stop.opacity}/>)}
          </LinearGradient>}
          {bottomStops && <LinearGradient id="alpha-bottom" x1="0%" y1="100%" x2="0%" y2="0%">
            {bottomStops.map(stop => <Stop key={stop.offset} offset={stop.offset} stopColor="#fff" stopOpacity={stop.opacity}/>)}
          </LinearGradient>}
          {leftStops && bottomStops && <Mask id="alpha-intersection" x="0" y="0" width="1000" height="1000" maskUnits="userSpaceOnUse" maskType="alpha">
            <Rect width="1000" height="1000" fill="url(#alpha-left)"/>
          </Mask>}
        </Defs>
        {leftStops && bottomStops
          ? <Rect width="1000" height="1000" fill="url(#alpha-bottom)" mask="url(#alpha-intersection)"/>
          : bottomStops ? <Rect width="1000" height="1000" fill="url(#alpha-bottom)"/>
          : leftStops ? <Rect width="1000" height="1000" fill="url(#alpha-left)"/>
          : <Rect width="1000" height="1000" fill="#fff"/>}
      </Svg>
    }>{children}</MaskedView>;
}
