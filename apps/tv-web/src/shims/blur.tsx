import React, {forwardRef} from 'react';
import type {View, ViewProps} from 'react-native';

/**
 * `@react-native-community/blur`. The shared glass rule (`platform/native-blur.tsx`) draws a
 * translucent fill everywhere but on Apple platforms, and a TV browser's backdrop blur is too
 * costly for these sets anyway. A caller that crosses that line fails loudly rather than
 * pretending to draw a blur, as on Fire TV (`apps/vega/src/shims/blur.tsx`).
 */
export type BlurViewProps = ViewProps & {blurType?: string; blurAmount?: number; overlayColor?: string; reducedTransparencyFallbackColor?: string};
export const BlurView = forwardRef<View, BlurViewProps>(function BlurView(_props, _ref): React.ReactElement {
  throw new Error('TV browsers do not draw native backdrop blur');
});
