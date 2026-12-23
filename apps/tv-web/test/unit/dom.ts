/**
 * A browser document for the unit tests (happy-dom), installed as the globals the core reads
 * (`document`, `HTMLElement`, `getComputedStyle`…). happy-dom lays nothing out, so a test gives each
 * element the box a television would draw it at with `place`.
 */
import {Window} from 'happy-dom';

export type Box = Readonly<{left: number; top: number; width: number; height: number}>;

const GLOBALS = [
  'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLVideoElement',
  'ShadowRoot', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'MutationObserver', 'getComputedStyle',
] as const;

/** Installs a fresh document. Answers the window, whose `close` ends it. */
export function installDom(): Window {
  const window = new Window({url: 'http://localhost/', width: 1920, height: 1080});
  const target = globalThis as Record<string, unknown>;
  for (const name of GLOBALS) {
    const value = (window as unknown as Record<string, unknown>)[name];
    target[name] = typeof value === 'function' && name === 'getComputedStyle' ? value.bind(window) : value;
  }
  target.window = window;
  target.requestAnimationFrame ??= (run: (time: number) => void) => setTimeout(() => run(Date.now()), 0);
  return window;
}

/** Gives `element` the box it is drawn at. */
export function place<T extends Element>(element: T, box: Box): T {
  const rect = {x: box.left, y: box.top, left: box.left, top: box.top, width: box.width, height: box.height,
    right: box.left + box.width, bottom: box.top + box.height, toJSON: () => ({})};
  element.getBoundingClientRect = () => rect as DOMRect;
  return element;
}

/** A focusable control (as react-native-web draws one: a tab stop), placed and added to `parent`. */
export function control(parent: Element, id: string, box: Box): HTMLElement {
  const element = document.createElement('div');
  element.setAttribute('tabindex', '0');
  element.setAttribute('data-testid', id);
  parent.appendChild(element);
  return place(element, box);
}

/** A plain view (a region's element, a row) that clips nothing, placed and added to `parent`. */
export function view(parent: Element, box: Box = {left: 0, top: 0, width: 1920, height: 1080}): HTMLElement {
  const element = document.createElement('div');
  element.style.overflow = 'visible';
  parent.appendChild(element);
  return place(element, box);
}
