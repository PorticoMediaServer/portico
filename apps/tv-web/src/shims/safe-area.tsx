import React from 'react';
import {View, type ViewProps} from 'react-native';

/**
 * `react-native-safe-area-context`. A TV web app owns the whole 1920×1080 canvas: the shared TV
 * screens keep their own overscan margins, so every inset is zero.
 */
export type EdgeInsets = Readonly<{top: number; right: number; bottom: number; left: number}>;
const NONE: EdgeInsets = Object.freeze({top: 0, right: 0, bottom: 0, left: 0});

export const initialWindowMetrics = Object.freeze({insets: NONE, frame: {x: 0, y: 0, width: 1920, height: 1080}});

export function useSafeAreaInsets(): EdgeInsets {
  return NONE;
}

export function SafeAreaProvider({children}: {children?: React.ReactNode; initialMetrics?: unknown; style?: unknown}): React.ReactElement {
  return <>{children}</>;
}

export function SafeAreaView({edges: _edges, mode: _mode, ...props}: ViewProps & {edges?: unknown; mode?: unknown}): React.ReactElement {
  return <View {...props}/>;
}
