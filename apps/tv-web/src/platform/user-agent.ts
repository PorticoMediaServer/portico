/**
 * The browser engine's major Chromium version from a user agent, if any: "Chrome/87.0.4280.88"
 * (LG, Xbox, desktop browsers), or Samsung's form, which names the engine's version bare before the
 * Tizen version ("85.0.4183.93/6.5 TV Safari").
 */
export function chromiumVersion(userAgent: string = globalThis.navigator?.userAgent ?? ''): number | undefined {
  const match = /(?:Chrome|Chromium)\/(\d+)\./.exec(userAgent) ?? /\s(\d+)\.\d+\.\d+\.\d+\/[\d.]+ TV Safari\//.exec(userAgent);
  const version = match ? Number(match[1]) : NaN;
  return Number.isFinite(version) && version > 0 ? version : undefined;
}
