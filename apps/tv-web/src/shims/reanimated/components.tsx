/**
 * `Animated.View`, `Animated.Text`, `Animated.ScrollView` and `createAnimatedComponent` for the
 * lite Reanimated stand-in.
 *
 * An animated component renders its styles with the current values of any animated styles in its
 * `style` prop, then follows those styles: when one changes, its CSS is written straight to the
 * component's element (react-native-web's own style compiler turns it into CSS), so an animation
 * never re-renders React. A component whose ref is not an element re-renders instead.
 *
 * Layout animations (`entering`, `exiting`, `layout`) are dropped: a TV-web build always runs the
 * lite effects tier, where the shared screens arrive and leave without them.
 */
import React, {forwardRef, useCallback, useLayoutEffect, useReducer, useRef} from 'react';
import {FlatList, Image, ScrollView, Text, View} from 'react-native';
import createReactDOMStyle from 'react-native-web/dist/exports/StyleSheet/compiler/createReactDOMStyle';
import preprocess from 'react-native-web/dist/exports/StyleSheet/preprocess';
import {animatedStyleState, SCROLL_HANDLER} from './hooks';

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

const written = new WeakMap<Element, Map<State, Set<string>>>();

/** Writes an animated style's CSS to `element`, clearing what it wrote before and no longer sets. */
function write(element: HTMLElement | SVGElement, state: State): void {
  const css = createReactDOMStyle(preprocess(flatten(state.current)), true) as Record<string, string | number>;
  let byState = written.get(element);
  if (!byState) written.set(element, byState = new Map());
  const before = byState.get(state) ?? new Set<string>(), now = new Set(Object.keys(css));
  const style = element.style as unknown as Record<string, string>;
  for (const name of before) if (!now.has(name)) style[name] = '';
  for (const name of now) style[name] = String(css[name]);
  byState.set(state, now);
}

const isStyledElement = (value: unknown): value is HTMLElement | SVGElement => value instanceof HTMLElement || value instanceof SVGElement;

type AnimatedProps = {style?: unknown; entering?: unknown; exiting?: unknown; layout?: unknown; sharedTransitionTag?: unknown;
  onScroll?: unknown; scrollEventThrottle?: number; [name: string]: unknown};

export function createAnimatedComponent<P extends object>(Component: React.ComponentType<P>): React.ComponentType<P & AnimatedProps> {
  const Animated = forwardRef<unknown, AnimatedProps>(function Animated({style, entering: _entering, exiting: _exiting, layout: _layout,
    sharedTransitionTag: _tag, ...props}, ref) {
    const node = useRef<unknown>(null);
    const [, rerender] = useReducer((count: number) => count + 1, 0);
    const states = collect(style);
    // The animated styles in the prop, not the prop's identity (often a new array each render).
    const followed = useRef<{states: State[]; offs: (() => void)[]}>({states: [], offs: []});
    useLayoutEffect(() => {
      const current = followed.current;
      if (current.states.length === states.length && current.states.every((state, index) => state === states[index])) return;
      current.offs.forEach(off => off());
      followed.current = {states, offs: states.map(state => state.listen(() => {
        const element = node.current;
        if (isStyledElement(element)) write(element, state);
        else rerender();
      }))};
    });
    useLayoutEffect(() => () => {
      followed.current.offs.forEach(off => off());
      followed.current = {states: [], offs: []};
    }, []);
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
