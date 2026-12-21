import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {after, test} from 'node:test';
import {installDom} from './dom.ts';

const window = installDom();
after(() => window.close());
const {AnimatedStyleFollower} = await import('../../src/shims/reanimated/style-follower.ts');
/** react-native-web's own StyleSheet (its CommonJS build, the same code the app bundles). */
const StyleSheet = createRequire(import.meta.url)('react-native-web/dist/cjs/exports/StyleSheet') as
  ((style: unknown) => [string, Record<string, string | number> | null]) & {create<T extends Record<string, object>>(styles: T): T};

/** An animated style whose value a test sets, telling its listeners as a shared value would. */
function animated(current: Record<string, unknown>) {
  const listeners = new Set<() => void>();
  return {
    current,
    listen(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set(next: Record<string, unknown>) { this.current = next; for (const listener of [...listeners]) listener(); },
    listening: () => listeners.size,
  };
}
const toCss = (style: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(style).map(([name, value]) => [name, String(value)]));
/** A style sheet with no classes: every style is drawn inline. */
const inlineSheet = (style: unknown) => ['', toCss(Object.assign({}, ...[style].flat(Infinity).filter(Boolean)))] as const;

function follow() {
  const element = document.createElement('div');
  let renders = 0;
  const follower = new AnimatedStyleFollower(() => element, toCss, () => { renders++; }, inlineSheet);
  return {element, follower, renders: () => renders};
}

test('a change to an animated style is written straight to the element', () => {
  const {element, follower, renders} = follow();
  const fade = animated({opacity: 1});
  follower.commit([fade], () => fade.current);
  fade.set({opacity: 0.25});
  assert.equal(element.style.opacity, '0.25');
  assert.equal(renders(), 0, 'no React render for an animation frame');
});

test('after every commit the element shows each animated style\'s present value, whatever React left', () => {
  const {element, follower} = follow();
  const fade = animated({opacity: 0});
  follower.commit([fade], () => fade.current);
  fade.set({opacity: 1});
  // A render whose style equals React's previous one: React writes nothing, and the element is stale.
  fade.current = {opacity: 0};
  follower.commit([fade], () => fade.current);
  assert.equal(element.style.opacity, '0');
});

test('an animated style that leaves the style prop takes back what it wrote', () => {
  const {element, follower} = follow();
  const fade = animated({opacity: 0.4, transform: 'translateX(-8px)'});
  follower.commit([fade], () => fade.current);
  assert.equal(element.style.transform, 'translateX(-8px)');

  follower.commit([], () => ({opacity: 0.5}));
  assert.equal(element.style.opacity, '0.5', 'what the rest of the style sets inline comes back');
  assert.equal(element.style.transform, '', 'what nothing else sets is cleared');
  assert.equal(fade.listening(), 0, 'and it is no longer followed');
  fade.set({opacity: 0.9});
  assert.equal(element.style.opacity, '0.5');
});

test('a property a StyleSheet class sets is left to the class, so a later class applies', () => {
  const styles = StyleSheet.create({card: {opacity: 0.5}, full: {opacity: 1}});
  const element = document.body.appendChild(document.createElement('div'));
  const follower = new AnimatedStyleFollower(() => element, toCss, () => {}, StyleSheet);
  const fade = animated({opacity: 0});
  let fromReact: readonly string[] = [];
  /** A commit as React and react-native-web make it: the class and the inline style, then the follower. */
  const render = (style: readonly unknown[]) => {
    const rendered = style.map(item => item === fade ? fade.current : item);
    const [className, inline] = StyleSheet(rendered);
    element.className = className;
    const css = inline ?? {}, styleOf = element.style as unknown as Record<string, string>;
    for (const name of fromReact) if (!(name in css)) styleOf[name] = '';
    for (const [name, value] of Object.entries(css)) styleOf[name] = String(value);
    fromReact = Object.keys(css);
    follower.commit(style.includes(fade) ? [fade] : [], () => rendered);
  };

  render([styles.card, fade]);
  fade.set({opacity: 0.8});
  assert.equal(getComputedStyle(element).opacity, '0.8');
  render([styles.card]);
  assert.equal(element.style.opacity, '', 'the class\'s value is never copied inline');
  assert.equal(getComputedStyle(element).opacity, '0.5');
  render([styles.full]);
  assert.equal(getComputedStyle(element).opacity, '1', 'a later class is not overridden');
});

test('a property an animated style stops setting is cleared', () => {
  const {element, follower} = follow();
  const slide = animated({opacity: 1, transform: 'translateX(-8px)'});
  follower.commit([slide], () => slide.current);
  slide.set({opacity: 1});
  assert.equal(element.style.transform, '');
});

test('a component whose host is not an element re-renders to follow', () => {
  let renders = 0;
  const follower = new AnimatedStyleFollower(() => ({}), toCss, () => { renders++; }, inlineSheet);
  const fade = animated({opacity: 1});
  follower.commit([fade], () => fade.current);
  fade.set({opacity: 0});
  assert.equal(renders, 1);
  follower.stop();
  fade.set({opacity: 1});
  assert.equal(renders, 1, 'stopped: nothing more');
});
