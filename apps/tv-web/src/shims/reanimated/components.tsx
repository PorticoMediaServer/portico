/**
 * `Animated.View`, `Animated.Text`, `Animated.ScrollView` and `createAnimatedComponent` for the
 * lite Reanimated stand-in.
 *
 * An animated component renders its styles with the current values of any animated styles in its
 * `style` prop, then follows those styles (`style-follower.ts`): when one changes, its CSS is written
 * straight to the component's element (react-native-web's own style compiler turns it into CSS), so
 * an animation never re-renders React. A component whose ref is not an element re-renders instead.
 *
 * Layout animations (`entering`, `exiting`, `layout`) are dropped: a TV-web build always runs the
 * lite effects tier, where the shared screens arrive and leave without them.
 */
import React, {forwardRef, useCallback, useLayoutEffect, useReducer, useRef, useState} from 'react';
import {FlatList, Image, ScrollView, Text, View} from 'react-native';
import StyleSheet from 'react-native-web/dist/exports/StyleSheet';
import createReactDOMStyle from 'react-native-web/dist/exports/StyleSheet/compiler/createReactDOMStyle';
import preprocess from 'react-native-web/dist/exports/StyleSheet/preprocess';
import {animatedStyleState, SCROLL_HANDLER} from './hooks';
import {AnimatedStyleFollower, type StyleSheetResolver} from './style-follower';

type Style = Record<string, unknown>;
type State = NonNullable<ReturnType<typeof animatedStyleState>>;

/** The animated styles in a style prop, in order. */
function collect(style: unknown, found: State[] = []): State[] {
  if (Array.isArray(style)) for (const item of style) collect(item, found);
  else {
    const state = animatedStyleState(style);
    if (state) found.push(state);
  }
  return found;
}

/** The style prop with each animated style replaced by its current value. */
function resolve(style: unknown): unknown {
  if (Array.isArray(style)) return style.map(resolve);
  return animatedStyleState(style)?.current ?? style;
}

function flatten(style: unknown, into: Style = {}): Style {
  if (Array.isArray(style)) for (const item of style) flatten(item, into);
  else if (style && typeof style === 'object') Object.assign(into, style);
  return into;
}

/** A React Native style as inline CSS, by react-native-web's own compiler. */
const toCss = (style: Style) => createReactDOMStyle(preprocess(flatten(style)), true) as Record<string, string | number>;

type AnimatedProps = {style?: unknown; entering?: unknown; exiting?: unknown; layout?: unknown; sharedTransitionTag?: unknown;
  onScroll?: unknown; scrollEventThrottle?: number; [name: string]: unknown};

export function createAnimatedComponent<P extends object>(Component: React.ComponentType<P>): React.ComponentType<P & AnimatedProps> {
  const Animated = forwardRef<unknown, AnimatedProps>(function Animated({style, entering: _entering, exiting: _exiting, layout: _layout,
    sharedTransitionTag: _tag, ...props}, ref) {
    const node = useRef<unknown>(null);
    const [, rerender] = useReducer((count: number) => count + 1, 0);
    const [follower] = useState(() => new AnimatedStyleFollower(() => node.current, toCss, rerender, StyleSheet as unknown as StyleSheetResolver));
    const states = collect(style);
    // Every commit: the animated styles in the prop (not the prop's identity, often a new array each
    // render) are followed, and the element is brought back to their present values.
    useLayoutEffect(() => follower.commit(states, () => resolve(style)));
    useLayoutEffect(() => () => follower.stop(), [follower]);
    const attach = useCallback((value: unknown) => {
      node.current = value;
      if (typeof ref === 'function') ref(value);
      else if (ref) ref.current = value;
    }, [ref]);
    const scroll = props.onScroll as {[SCROLL_HANDLER]?: boolean} | undefined;
    // Reanimated's scroll handlers hear every scroll event.
    const throttle = scroll?.[SCROLL_HANDLER] && props.scrollEventThrottle === undefined ? {scrollEventThrottle: 16} : undefined;
    return <Component {...(props as P)} {...throttle} style={resolve(style)} ref={attach}/>;
  });
  Animated.displayName = `Animated(${Component.displayName ?? Component.name ?? 'Component'})`;
  return Animated as unknown as React.ComponentType<P & AnimatedProps>;
}

export const AnimatedView = createAnimatedComponent(View);
export const AnimatedText = createAnimatedComponent(Text);
export const AnimatedScrollView = createAnimatedComponent(ScrollView);
export const AnimatedImage = createAnimatedComponent(Image);
export const AnimatedFlatList = createAnimatedComponent(FlatList as unknown as React.ComponentType<object>);
