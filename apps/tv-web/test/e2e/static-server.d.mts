// Types for `static-server.mjs`, so the TypeScript setup that starts it is checked.

export interface StaticServerOptions {
  /** The built app (`dist/`). */
  dist: string;
  /** The Portico server whose `/v1` is served at the same address. */
  api: string;
  /** The port to listen on (default: any free port). */
  port?: number;
}

export function startStaticServer(options: StaticServerOptions): Promise<{origin: string; stop(): Promise<void>}>;
