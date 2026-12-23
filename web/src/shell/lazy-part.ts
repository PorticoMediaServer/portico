import {createElement, lazy as reactLazy, type ComponentProps, type ComponentType, type FunctionComponent, type LazyExoticComponent} from 'react';

/** A piece of the app's code that did not arrive: a dropped connection, or a file the server no
 * longer has because it was upgraded under an open page. */
export class PartLoadError extends Error {
  constructor(cause: unknown) { super('A part of the app could not be loaded.', {cause}); this.name = 'PartLoadError'; }
}

const failedParts = new Set<() => void>();

/**
 * `React.lazy` that can be asked again. React keeps a failed load for good, so "Try again" would
 * only show the same failure. The failure stays in place until it has been shown (`renewFailedParts`,
 * called by whatever caught it), which is what stops a load that keeps failing from repeating by
 * itself; what mounts after that loads afresh.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the constraint React.lazy itself uses
export function lazy<T extends ComponentType<any>>(load: () => Promise<{default: T}>): FunctionComponent<ComponentProps<T>> {
  let part: LazyExoticComponent<T>;
  const renew = () => {
    part = reactLazy(() => load().catch((error: unknown): never => {
      failedParts.add(renew);
      throw new PartLoadError(error);
    }));
  };
  renew();
  return function LazyPart(props: ComponentProps<T>) { return createElement(part, props); };
}

/** A load failure has reached the screen, or was set aside: the next mount asks again. */
export function renewFailedParts(): void {
  const parts = [...failedParts];
  failedParts.clear();
  for (const renew of parts) renew();
}
