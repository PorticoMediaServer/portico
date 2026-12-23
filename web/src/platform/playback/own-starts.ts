import type {V1Http, V1Request} from '@core/playback-v1/index.ts';

/** Everything that makes the server start a session on this device, which ends the one before it. */
const START = /^\/v1\/(?:playback\/sessions|queues\/[^/]+[/:](?:advance|commit-next))$/;
const starts = (request: V1Request) => request.method === 'POST' && START.test(request.path.split('?', 1)[0]!);

/**
 * Whose start replaced a session. Every tab of one browser is the same device to the server, and the server ends a
 * device's session when that device starts another. So `replaced` alone doesn't say who did it: this tab's own queue
 * move, whose notice may arrive before the answer that carries the next session, or another tab, which this one must tell
 * its viewer about. Only this tab's own start commands tell the two apart, so they are watched here.
 */
export class OwnStarts {
  /** The transport to send every command through. */
  readonly http: V1Http;
  private active = 0;
  /** Sessions held when a start of this tab's was accepted: that start ends them. */
  private replaced = new Set<string>();
  /** Notices set aside while a start was on its way, to be told after all if this tab's start didn't happen. */
  private readonly waiting = new Map<string, () => void>();
  private readonly held: () => readonly (string | undefined)[];

  constructor(http: V1Http, held: () => readonly (string | undefined)[]) {
    this.held = held;
    this.http = {send: request => starts(request) ? this.watch(http, request) : http.send(request)};
  }

  /** Whether this tab's own start ended the session. While one is on its way `tell` waits for its outcome. */
  replacing(sessionId: string, tell: () => void): boolean {
    if (this.replaced.has(sessionId)) return true;
    if (!this.active) return false;
    this.waiting.set(sessionId, tell);
    return true;
  }

  private async watch(http: V1Http, request: V1Request) {
    const before = this.held();
    let accepted = false;
    this.active++;
    try {
      const response = await http.send(request);
      accepted = response.status >= 200 && response.status < 300;
      return response;
    } finally {
      this.active--;
      const sessions = [...before, ...this.held()].filter((id): id is string => !!id);
      if (accepted) this.replaced = new Set(sessions); else for (const id of sessions) this.replaced.delete(id);
      if (!this.active) this.settle();
    }
  }

  private settle(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const [id, tell] of waiting) if (!this.replaced.has(id)) tell();
  }
}
