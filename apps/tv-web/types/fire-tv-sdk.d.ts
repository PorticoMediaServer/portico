// The Fire TV bridge files this core reuses (`apps/vega/src/bridge`, `apps/vega/src/debug.tsx`) import
// Amazon's SDK, which the build replaces with this app's browser stand-ins (`src/sdk`, see
// `vite/config.ts`). The Fire TV app type-checks those files against the SDK itself; here the SDK is
// untyped, so the type check follows them without the Fire TV app's install.
declare module '@amazon-devices/react-native-kepler';

// Named, rather than declared shorthand, because the bridge uses some of these as types as well as
// values, and a shorthand module's names are values only.
declare module '@amazon-devices/react-native-w3cmedia' {
  export const MediaSource: any;
  export type MediaSource = any;
  export type SourceBuffer = any;
  export const VideoPlayer: any;
  export type VideoPlayer = any;
  export const KeplerVideoSurfaceView: any;
  export const KeplerMediaControlHandler: any;
  export type KeplerMediaControlHandler = any;
  export const decodingInfo: any;
}
