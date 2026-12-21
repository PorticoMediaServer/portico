/**
 * What OK does on a control: the press handlers of the `Pressable` drawn there (`shims/components.tsx`).
 * The remote (`input/remote.ts`) presses the focused control through these, so a held OK is the
 * control's long press, as on every other TV, rather than a click.
 */
export type PressHandlers = Readonly<{
  press(): void;
  pressIn(): void;
  pressOut(): void;
  /** Answers whether the control has a long press (and so took this one). */
  longPress(): boolean;
}>;

const registry = new WeakMap<Element, PressHandlers>();

export function setPressHandlers(element: Element, handlers: PressHandlers | undefined): void {
  if (handlers) registry.set(element, handlers);
  else registry.delete(element);
}

export function pressHandlers(element: Element): PressHandlers | undefined {
  return registry.get(element);
}
