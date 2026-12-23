import React from 'react';
import {View, type ViewProps} from 'react-native';

/**
 * `react-native-gesture-handler`. The shared screens' gestures (pans, swipes, the guide's drag) are
 * touch input, which a TV has none of: every gesture is a builder that accepts any configuration
 * and never fires, and a detector draws its child unchanged.
 */
type Builder = {[method: string]: (...args: unknown[]) => Builder};

function builder(): Builder {
  const self: Builder = new Proxy({} as Builder, {get: (_target, name) => (name === 'then' ? undefined : () => self)});
  return self;
}

export const Gesture = new Proxy({} as Record<string, (...args: unknown[]) => Builder>, {get: () => () => builder()});
export type PanGesture = Builder;
export type GestureType = Builder;

export function GestureDetector({children}: {gesture?: unknown; children?: React.ReactNode}): React.ReactElement {
  return <>{children}</>;
}

export function GestureHandlerRootView(props: ViewProps): React.ReactElement {
  return <View {...props}/>;
}
