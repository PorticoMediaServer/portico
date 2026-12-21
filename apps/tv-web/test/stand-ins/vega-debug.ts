// The Fire TV app's debug overlay (`apps/vega/src/debug.tsx`) for unit tests: off, as in a release build.
export const debugConsole = false;
export function trace(_text: string, _problem = false): void {}
export function traced<T extends object>(_name: string, module: T): T { return module; }
