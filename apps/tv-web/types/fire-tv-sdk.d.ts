// The Fire TV bridge files this core reuses (`apps/vega/src/bridge`, `apps/vega/src/debug.tsx`) import
// Amazon's SDK, which the build replaces with this app's browser stand-ins (`src/sdk`, see
// `vite/config.ts`). The Fire TV app type-checks those files against the SDK itself; here the SDK is
// untyped, so the type check follows them without the Fire TV app's install.
declare module '@amazon-devices/react-native-w3cmedia';
declare module '@amazon-devices/react-native-kepler';
