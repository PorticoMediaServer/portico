/**
 * `@amazon-devices/react-native-kepler`, as the Fire TV bridge (`apps/vega/src/bridge`) uses it in
 * this build: react-native-web with the platform's `AppState`, plus the app-state hook the player view reads its component from.
 * (The bridge's views need no TV focus: they are pictures and captions, never controls.)
 */
export * from 'react-native-web';
export {AppState} from '../shims/app-state';

const component = Object.freeze({name: 'portico-tv-web'});

/** The app's component, which the system addresses transport keys to: one per page here. */
export function useKeplerAppStateManager(): {getComponentInstance(): object} {
  return {getComponentInstance: () => component};
}
