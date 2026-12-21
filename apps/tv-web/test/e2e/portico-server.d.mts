// Types for `portico-server.mjs`, so the TypeScript setup that starts it is checked.

export interface PorticoServerOptions {
  serverBin: string;
  seedBin: string;
  /** Where the data folder, the media folder and the log go. */
  scratch: string;
  /** How many seeded titles (default 400). */
  seedItems?: number;
  log?: (line: string) => void;
}

export interface PorticoServer {
  origin: string;
  username: string;
  password: string;
  /** The playable film, Continue Watching's first card. */
  filmId: string;
  libraries: Array<{id: string; name: string; kind: string}>;
  call: (method: string, path: string, body?: unknown, token?: string) => Promise<any>;
  /** A profile token for the owner's primary profile. */
  token: string;
  stop(): Promise<void>;
}

export function freePort(): Promise<number>;
export function makeFilm(file: string, seconds?: number): void;
export function startPorticoServer(options: PorticoServerOptions): Promise<PorticoServer>;
