import {dependsOn, FreshnessHub, titlesWithPersonalState, type FreshDocument, type FreshnessHubOptions, type RevalidateContext} from '../../../../packages/client-core/src/freshness-hub';
import type {EventsClient} from '../../../../packages/client-core/src/playback-v1/events';
import {createViewerQueries, type ViewerQueries, type ViewerQueryScope, type ViewerRequester, type ViewerQueriesOptions} from '../../../../packages/client-core/src/query/viewer-queries';

type Read = (context: RevalidateContext) => Promise<void>;
export type NativeShellFreshnessReads = Readonly<{
  home: Read;
  hasHome: () => boolean;
  libraries: Read;
  preferences: Read;
  unread: Read;
  guide: Read;
  identity: Read;
}>;

/** The shell's cache of server documents, found from the API a screen reads with. Native runs one
 * shell per signed-in viewer and builds a new one for another viewer, PIN, privacy fence or
 * sign-out; the shell registers its own API, so every screen reading with it shares that viewer's
 * cache, and a screen that outlives its shell finds that shell's ended cache (which refuses every
 * read), never the next viewer's. An API the shell did not register (a caller's own guarded
 * wrapper, or a test's fake) reads through a cache of its own, so its guards still apply. */
const byApi = new WeakMap<object, ViewerQueries>();
export function viewerQueriesFor(api: ViewerRequester, scope: Readonly<{serverId: string; viewerId?: string}>): ViewerQueries {
  const held = byApi.get(api);
  if (held) {
    if (held.isDisposed() || held.scope.serverId !== scope.serverId) throw Object.assign(new Error('This screen\'s viewer is no longer signed in here.'), {name: 'AbortError'});
    return held;
  }
  const own = createViewerQueries({scope: {serverId: scope.serverId, viewerId: scope.viewerId || 'viewer'}, hub: new FreshnessHub(), api});
  byApi.set(api, own);
  return own;
}

/** The canonical hub maps event types to resources and retains invalidations
 * received during a read. Scan progress has no dependency on Home or shell facts;
 * scan presenters may observe it on the same hub without another event feed. */
export class NativeShellFreshness {
  readonly hub: FreshnessHub;
  /** This viewer's cache of server documents. A new shell (another viewer, PIN, privacy fence or
   * sign-out) builds a new one; `dispose` empties this one at once and aborts what it started. */
  readonly queries: ViewerQueries;
  private readonly home: FreshDocument;
  private readonly unread: FreshDocument;
  private readonly guide: FreshDocument;
  private readonly libraries: FreshDocument;
  constructor(reads: NativeShellFreshnessReads, viewer: Readonly<{scope: ViewerQueryScope; api: ViewerRequester; screensApi?: object; writes?: ViewerQueriesOptions['writes']}>, options: FreshnessHubOptions = {}) {
    this.hub = new FreshnessHub(options);
    // Every write the shell's API confirms moves what it changed, whoever made it.
    this.queries = createViewerQueries({scope: viewer.scope, hub: this.hub, api: viewer.api, writes: viewer.writes});
    // Screens read with the shell's own API: they find this cache through it.
    if (viewer.screensApi) byApi.set(viewer.screensApi, this.queries);
    const document = (dependencies: readonly string[], revalidate: Read) => {
      const value = this.hub.document({dependencies, revalidate}); value.setOpen(true); return value;
    };
    this.home = this.hub.document({dependencies: [dependsOn.libraries, ...titlesWithPersonalState(), dependsOn.list('recommendations'), dependsOn.list('guide')],
      hasContent: reads.hasHome, revalidate: reads.home});
    this.libraries = document([dependsOn.libraries], reads.libraries);
    document([dependsOn.settings('preferences')], reads.preferences);
    this.unread = document([dependsOn.event('notification.changed')], reads.unread);
    this.guide = document([dependsOn.list('guide'), dependsOn.list('liveSources')], reads.guide);
    // A feed resync checks identity too, without a second whole-shell refresh.
    document([], reads.identity);
  }
  attach(events: EventsClient): void {this.hub.attach(events);}
  setActive(active: boolean): void {this.hub.setActive(active);}
  setHomeOpen(open: boolean): void {this.home.setOpen(open);}
  setQueriesPaused(paused: boolean): void {this.queries.setPaused(paused);}
  invalidateHome(): void {this.home.invalidate();}
  loadAuxiliary(): void {this.unread.invalidate(); this.guide.invalidate();}
  /** Read the library directory again now; a failure takes the hub's own backoff. */
  invalidateLibraries(): void {this.libraries.invalidate();}
  dispose(): void {this.queries.dispose(); this.hub.dispose();}
}

/** Independent resource reads can finish while a full refresh is still waiting
 * on another fact. An older round may not replace a newer published answer.
 * A newer read that failed or was cancelled does not discard an older success. */
export class NativeReadOrder {
  private started = 0;
  private published = 0;
  begin(): number {return ++this.started;}
  apply(ticket: number, publish: () => void): boolean {
    if (ticket <= this.published) return false;
    this.published = ticket; publish(); return true;
  }
}

/** One in-flight explicit/foreground refresh, with a trailing read whenever an
 * overlapping request arrived. A failed older read cannot erase that request. */
export function nativeQueuedRefresh(read: () => Promise<void>, current: () => boolean): () => Promise<void> {
  let pending: Promise<void> | undefined, dirty = false;
  return () => {
    dirty = true;
    if (!pending) {
      let complete!: () => void, fail!: (error: unknown) => void;
      const flight = new Promise<void>((resolve, reject) => {complete = resolve; fail = reject;});
      // Own the slot before invoking read(), including a synchronous throw or
      // reentrant refresh. Retire it in the same turn that finishes the loop:
      // a later microtask must start a new read, not join an already-done one.
      pending = flight;
      void (async () => {
        try {
          do {
            dirty = false;
            try {await read();}
            catch (error) {if (!dirty || !current()) throw error;}
          } while (dirty && current());
          pending = undefined; complete();
        } catch (error) {pending = undefined; fail(error);}
      })();
      return flight;
    }
    return pending;
  };
}
