/**
 * How an animated component keeps its element on its animated styles (`components.tsx`) without
 * re-rendering React: each style's CSS is written straight to the element's inline style.
 *
 * React knows nothing of those writes. It sets an inline property only when the value it renders
 * differs from the value it rendered last time, so after a commit the element can still show a value
 * written since (a fade that ran, then a render whose style is the same as React's previous one).
 * The follower therefore writes every animated style again after each commit. When an animated
 * style leaves the style prop, the properties it wrote are put back to what react-native-web renders
 * inline for the rest of the style, or cleared, so nothing it wrote outlives it. A property the rest
 * of the style sets through `StyleSheet.create` is a class rule, never an inline value: it is
 * cleared, so the class applies, and goes on applying when the component changes class.
 */
type Style = Readonly<Record<string, unknown>>;
type Css = Readonly<Record<string, string | number>>;

/** react-native-web's `StyleSheet` called on a style prop: its class names and its inline style. A
 * `StyleSheet.create` style is a class rule; only plain style objects are inline. */
export type StyleSheetResolver = (style: unknown) => readonly [unknown, Css | null | undefined];

/** An animated style (`hooks.ts`): its present value, and a way to hear it change. */
export type AnimatedState = Readonly<{current: Style; listen(listener: () => void): () => void}>;

type Styled = HTMLElement | SVGElement;
const isStyled = (value: unknown): value is Styled =>
  typeof HTMLElement !== 'undefined' && (value instanceof HTMLElement || value instanceof SVGElement);

const sameStates = (a: readonly AnimatedState[], b: readonly AnimatedState[]) => a.length === b.length && a.every((state, index) => state === b[index]);

export class AnimatedStyleFollower {
  private states: readonly AnimatedState[] = [];
  private offs: (() => void)[] = [];
  /** The CSS properties each animated style last wrote, per element. */
  private readonly written = new WeakMap<Styled, Map<AnimatedState, ReadonlySet<string>>>();

  /**
   * `element` is the component's host now; `toCss` turns a React Native style into inline CSS;
   * `rerender` redraws a component whose host is not an element, which can only follow by rendering;
   * `sheet` is react-native-web's `StyleSheet`, which says what of a style prop is drawn inline.
   */
  constructor(private readonly element: () => unknown, private readonly toCss: (style: Style) => Css, private readonly rerender: () => void,
    private readonly sheet: StyleSheetResolver) {}

  /**
   * After a commit: follows `states`, the animated styles now in the style prop, in order. `style` is
   * the style prop as rendered, each animated style at its present value.
   */
  commit(states: readonly AnimatedState[], style: () => unknown): void {
    const element = this.styled();
    if (!sameStates(states, this.states)) {
      for (const off of this.offs) off();
      const dropped = this.states.filter(state => !states.includes(state));
      if (element && dropped.length) this.drop(element, dropped, this.sheet(style())[1] ?? {});
      this.states = states;
      this.offs = states.map(state => state.listen(() => {
        const now = this.styled();
        if (now) this.write(now, state);
        else this.rerender();
      }));
    }
    if (element) for (const state of states) this.write(element, state);
  }

  /** Stops following (the component unmounted). */
  stop(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.states = [];
  }

  private styled(): Styled | undefined {
    const element = this.element();
    return isStyled(element) ? element : undefined;
  }

  private byState(element: Styled): Map<AnimatedState, ReadonlySet<string>> {
    let found = this.written.get(element);
    if (!found) this.written.set(element, found = new Map());
    return found;
  }

  /** Writes `state`'s CSS to `element`, clearing what it wrote before and no longer sets. */
  private write(element: Styled, state: AnimatedState): void {
    const css = this.toCss(state.current);
    const byState = this.byState(element), before = byState.get(state) ?? new Set<string>(), now = new Set(Object.keys(css));
    const inline = element.style as unknown as Record<string, string>;
    for (const name of before) if (!now.has(name)) inline[name] = '';
    for (const name of now) inline[name] = String(css[name]);
    byState.set(state, now);
  }

  /** Takes back what `dropped` wrote: each property as the rendered inline style (`intended`) sets it, else unset. */
  private drop(element: Styled, dropped: readonly AnimatedState[], intended: Css): void {
    const byState = this.byState(element);
    const inline = element.style as unknown as Record<string, string>;
    for (const state of dropped) {
      for (const name of byState.get(state) ?? []) inline[name] = name in intended ? String(intended[name]) : '';
      byState.delete(state);
    }
  }
}
