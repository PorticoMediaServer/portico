import {DetailService, readCreditPage, type DetailApi, type DetailScope, type PersonalIntent} from '../../../../../packages/client-core/src/detail';
import {ShowWorkspaceService, type ShowWorkspaceData} from '../../../../../packages/client-core/src/show-workspace';
import {getContainerState, setContainerFlag, setContainerState, type ContainerState} from '../../../../../packages/client-core/src/container-state';
import type {ContentEntry} from '../../../../../packages/client-core/src/library-content';
import {sameFence, type PlaybackFence} from '../../../../../packages/player-core/src';
import type {NativeShellPlaybackAdapter} from '../../shell/playback';
import type {NativeStartArtworkOffer} from '../../platform/playback/start-presentation';
import {sameAuthority, type ShellAuthority} from '../../shell/model';
import {NativeTitleMemory, type NativeTitleAnchor, type NativeTitleTab} from './title-memory';
import {NativeTitlePages} from './title-pages';
import {NativeTitleEpisodeDetails} from './title-episode';
import {NativeTitleCredits, type NativeTitleCreditsSnapshot} from './title-credits';
import {nativeRecommendationRow, nativeRelatedRow, nativeTitleRelatedRow, readNativeRecommendationRows, type NativeRelatedRow, type NativeRelatedRowSnapshot, type NativeTitleRelatedRow} from './title-related';
import {viewerQueriesFor} from '../../shell/freshness';

export type NativeTitleControllerOptions = Readonly<{
  entry: ContentEntry;
  api: DetailApi;
  scope: DetailScope;
  authority: ShellAuthority;
  current: () => ShellAuthority;
  subscribeCurrent: (listener: () => void) => () => void;
  requestId: () => Promise<string>;
  playback: Pick<NativeShellPlaybackAdapter, 'start'>;
  /** The exact host this page was rendered under: the layout's route revision, or
   * the playing session's fence. A retained page whose host has moved refuses its
   * settings, season and filter writes. */
  host?: () => NativeTitlePageHost | undefined;
  /** Whether this page is uncovered and visible on screen (not covered by the
   * full-screen player or another route). Returning from covered refreshes
   * watch progress and personal state in place. */
  active?: () => boolean;
  /** Whether a playback session teardown is still committing final watch progress
   * on the server; return refresh waits until teardown settles so Title Detail
   * reads the persisted resume point instead of racing ahead of DELETE /sessions/{id}. */
  settling?: () => boolean;
  /** Fires when the route or the playback source changes, so a write in flight
   * from a page that has left is aborted on the wire. */
  subscribeHost?: (listener: () => void) => () => void;
}>;

/** Immutable identity of the page on screen, from the layout's own facts. */
export type NativeTitlePageHost = Readonly<{revision?: number; fence?: PlaybackFence}>;
/** One sheet's or control's page: the rendered workspace plus its exact host. */
export type NativeTitlePageLease = Readonly<{page: ShowWorkspaceData; host: NativeTitlePageHost}>;

type WorkspaceShowWithState = Readonly<{
  id: string;
  libraryId?: string;
  state?: Readonly<{inList?: boolean; watched?: boolean; favorite?: boolean}>;
}>;

function workspaceShowContainerState(show: WorkspaceShowWithState | undefined): ContainerState | undefined {
  if (!show?.state || typeof show.state.inList !== 'boolean') return undefined;
  return Object.freeze({
    watched: Boolean(show.state.watched),
    watchlisted: show.state.inList,
    favorite: Boolean(show.state.favorite),
    ...(show.libraryId ? {libraryId: show.libraryId} : {}),
  });
}

/** Real lazy title/show services, retained independently of full-window/docked presentation. */
export class NativeTitleController {
  readonly detail: DetailService;
  readonly workspace: ShowWorkspaceService;
  readonly memory: NativeTitleMemory;
  readonly episode: NativeTitleEpisodeDetails;
  readonly entry: ContentEntry;
  private readonly pages = new NativeTitlePages();
  private ingested: unknown;
  private creditData?: object;
  private credits?: NativeTitleCredits;
  private related = new Map<string, NativeRelatedRow>();
  /** A page's More like this read from its recommendations: a show's (show and season pages, N4-8) or a film's,
   *  per owner and revision. */
  private recommendationRows: readonly NativeTitleRelatedRow[] = [];
  private recommended = new Map<string, NativeRelatedRow>();
  private recommendationKey?: string;
  private recommendationRead?: AbortController;
  /** A film reads Detail without its embedded rows, then its recommendations; a failed read falls back once to the
   *  embedded rows (web's rule). Everything else keeps Detail's own related rows. */
  private filmRelated: 'none' | 'all' = 'none';
  private creditReadHost?: NativeTitlePageHost;
  private creditRefresh = false;
  private readonly options: NativeTitleControllerOptions;
  private listeners = new Set<() => void>();
  private off: (() => void)[] = [];
  /** Owner-settings writes still on the wire, each with the lease it belongs to. */
  private readonly offHost: () => void;
  private retired = false;
  /** W-8: the show's own My List (and favourite) state, read for the show a show, season or
   * episode page belongs to. The hero's My List is the show's, as on every other platform. */
  private showState?: Readonly<{showId: string; state: ContainerState}>;
  private showStateBusy = false;
  private snapshot: ReturnType<NativeTitleController['read']>;
  private opened = false;
  private wasActive: boolean;
  private wasSettling: boolean;
  private pendingReturnRefresh = false;

  constructor(options: NativeTitleControllerOptions) {
    this.options = options; this.entry = options.entry;
    this.detail = new DetailService({queries: viewerQueriesFor(options.api, options.scope), api: options.api, scope: options.scope, requestId: options.requestId});
    this.workspace = new ShowWorkspaceService({queries: viewerQueriesFor(options.api, options.scope), scope: options.scope});
    this.memory = new NativeTitleMemory(['show', 'season', 'episode'].includes(this.entry.kind));
    this.episode = new NativeTitleEpisodeDetails({api: options.api, scope: options.scope, requestId: options.requestId,
      current: () => this.current() && !this.retired, play: (entry, target, startIntent) => this.options.playback.start({entry, target, startIntent})});
    this.snapshot = this.read();
    this.wasActive = options.active?.() ?? true;
    this.wasSettling = options.settling?.() ?? false;
    this.off = [this.detail.subscribe(this.changed), this.workspace.subscribe(this.changed), options.subscribeCurrent(() => {if (!this.current()) this.dispose();})];
    this.offHost = options.subscribeHost?.(() => {
      if (this.creditReadHost && !this.sameHost(this.creditReadHost)) this.credits?.cancel();
      if (this.options.active) {
        const nowActive = this.options.active();
        const settling = this.options.settling?.() ?? false;
        const returned = nowActive && !this.wasActive;
        const settled = nowActive && this.wasSettling && !settling;
        this.wasActive = nowActive;
        this.wasSettling = settling;
        if (returned) {
          if (settling) this.pendingReturnRefresh = true;
          else {this.pendingReturnRefresh = false; this.refreshOnReturn();}
        } else if (settled || (nowActive && !settling && this.pendingReturnRefresh)) {
          this.pendingReturnRefresh = false;
          this.refreshOnReturn();
        }
      }
    }) ?? (() => {});
  }
  private refreshOnReturn = (): void => {
    if (!this.opened || !this.current()) return;
    const detail = this.detail.getSnapshot();
    if (detail.target && detail.data) void this.detail.refresh().catch(() => {});
    const workspace = this.workspace.getSnapshot();
    if (workspace.route && workspace.data) {
      void this.workspace.refresh().then(() => {
        if (!this.current()) return;
        const refreshed = this.workspace.getSnapshot().data?.show as WorkspaceShowWithState | undefined;
        const embedded = workspaceShowContainerState(refreshed);
        if (refreshed && embedded) {
          this.showState = Object.freeze({showId: refreshed.id, state: embedded});
          this.changed();
        } else if (refreshed?.id) {
          void this.readShowState().catch(() => {});
        }
      }).catch(() => {});
    } else if (workspace.data?.show.id) {
      void this.readShowState().catch(() => {});
    }
  };
  private current(): boolean {return !this.retired && sameAuthority(this.options.authority, this.options.current());}
  /** The exact page and host a control was drawn under, captured once. */
  pageLease = (): NativeTitlePageLease | undefined => {
    const page = this.workspace.getSnapshot().data, host = this.options.host?.();
    return page && host ? Object.freeze({page, host}) : undefined;
  };
  private sameHost(expected: NativeTitlePageHost): boolean {
    const host = this.options.host?.();
    if (!host || host.revision !== expected.revision) return false;
    return host.fence === undefined ? expected.fence === undefined : !!expected.fence && sameFence(host.fence, expected.fence);
  }
  private hostOf(lease: NativeTitlePageLease): boolean {return this.sameHost(lease.host);}
  private onLease(lease: NativeTitlePageLease): boolean {
    return this.current() && this.hostOf(lease) && this.workspace.getSnapshot().data === lease.page;
  }
  private read() {
    const detail = this.retired ? undefined : this.detail.getSnapshot(), creditData = detail?.data ?? undefined;
    if (creditData !== this.creditData) {
      this.credits?.dispose(); this.credits = undefined; this.creditData = creditData ?? undefined;
      if (creditData) this.credits = new NativeTitleCredits({id: creditData.item.id,
        credits: creditData.metadata.credits, totals: creditData.metadata.creditTotals,
        current: () => this.current() && this.detail.getSnapshot().data === creditData,
        read: (group, cursor, signal) => readCreditPage(this.options.api, creditData.item.id, group, {cursor, limit: 37}, signal), changed: this.changed});
      for (const row of this.related.values()) row.dispose();
      this.related = new Map();
      if (creditData) for (const row of creditData.related?.rows ?? []) {
        const source = {libraryId: creditData.item.libraryId, itemId: creditData.item.id, kind: creditData.item.kind};
        const api = {request: <T,>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => {
          if (!this.current() || this.detail.getSnapshot().data !== creditData) return Promise.reject(new DOMException('Title changed', 'AbortError'));
          return this.options.api.request<T>(path, method, body, signal);
        }};
        this.related.set(row.id, nativeRelatedRow(api, source, row, this.changed));
      }
    }
    const workspace = this.retired ? undefined : this.workspace.getSnapshot(), data = workspace?.data;
    if (workspace?.phase === 'ready' && data && data !== this.ingested) {
      this.ingested = data;
      this.pages.ingest({key: JSON.stringify([data.show.id, data.selected.seasonId, data.selected.group, workspace.route?.playState ?? 'all']),
        fence: JSON.stringify([data.scope.serverId, data.scope.libraryId]),
        episodeCursor: workspace.pagination.cursor, seasonCursor: workspace.seasonPagination.cursor, episodes: data.episodes.sections[0]?.entries ?? [], seasons: data.seasons});
    }
    if (data && (this.entry.kind === 'show' || this.entry.kind === 'season')) this.readRecommendations({kind: 'show', id: data.show.id}, {catalog: 0, viewer: 0});
    else if (creditData && this.entry.kind === 'movie' && creditData.item.kind === 'movie' && this.filmRelated === 'none') this.readRecommendations({kind: 'item', id: creditData.item.id}, {catalog: 0, viewer: 0});
    const related: Record<string, NativeRelatedRowSnapshot> = {};
    for (const [id, row] of this.related) related[id] = row.getSnapshot();
    for (const [id, row] of this.recommended) related[id] = row.getSnapshot();
    const showId = data?.show.id;
    const embeddedShowState = workspaceShowContainerState(data?.show as WorkspaceShowWithState | undefined);
    const show = showId && this.showState?.showId === showId ? this.showState.state : showId ? embeddedShowState : undefined;
    return Object.freeze({entry: this.entry, detail, credits: this.credits?.getSnapshot(), related: Object.freeze(related), recommendationRows: this.retired ? [] : this.recommendationRows, workspace, ...this.pages.getSnapshot(), place: this.memory.getSnapshot(), retired: this.retired,
      showState: show, showStateBusy: this.showStateBusy});
  }
  /** Once per owner and revision (a season change keeps a show's). A show page that can't read them shows none; a
   *  film falls back once to Detail's embedded rows. */
  private readRecommendations(owner: Readonly<{kind: 'show' | 'item'; id: string}>, revision: Readonly<{catalog: number; viewer: number}>): void {
    const key = JSON.stringify([owner.kind, owner.id, revision.catalog, revision.viewer]);
    if (this.recommendationKey === key) return;
    this.endRecommendations(); this.recommendationKey = key;
    const controller = new AbortController(); this.recommendationRead = controller;
    const live = () => !controller.signal.aborted && this.current() && this.recommendationKey === key;
    const api = {request: <T,>(path: string, method?: string, body?: unknown, signal?: AbortSignal) =>
      live() ? this.options.api.request<T>(path, method, body, signal) : Promise.reject(new DOMException('Title changed', 'AbortError'))};
    const fallBack = () => {
      if (!live() || owner.kind !== 'item' || !this.entry.libraryId) return;
      this.endRecommendations(); this.filmRelated = 'all';
      void this.detail.select({libraryId: this.entry.libraryId, itemId: owner.id}, {related: 'all'}).catch(() => { /* Detail shows its own failure */ });
    };
    void readNativeRecommendationRows(api, owner, revision, controller.signal).then(rows => {
      if (!live()) return;
      if (!rows) {fallBack(); return;}
      for (const row of rows) this.recommended.set(row.id, nativeRecommendationRow(api, owner, revision, row, this.changed));
      this.recommendationRows = Object.freeze(rows.map(nativeTitleRelatedRow));
      this.changed();
    }).catch(() => {fallBack();});
  }
  private endRecommendations(): void {
    this.recommendationRead?.abort(); this.recommendationRead = undefined; this.recommendationKey = undefined;
    for (const row of this.recommended.values()) row.dispose();
    this.recommended = new Map(); this.recommendationRows = [];
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {this.listeners.add(listener); return () => {this.listeners.delete(listener);};};
  private changed = (): void => {
    if (!this.current()) {this.dispose(); return;}
    this.snapshot = this.read(); for (const listener of [...this.listeners]) listener();
  };
  open = async (): Promise<void> => {
    if (!this.current() || this.opened || !this.entry.libraryId) return;
    this.opened = true;
    const {kind, libraryId, id} = this.entry;
    const jobs: Promise<void>[] = [];
    if (kind === 'show' || kind === 'season' || kind === 'episode') {
      jobs.push(this.workspace.select({libraryId, ...(kind === 'show' ? {showId: id} : kind === 'season' ? {seasonId: id} : {episodeId: id})}).then(() => {
        if (!this.current()) return;
        const data = this.workspace.getSnapshot().data;
        const selected = data?.selected;
        if (selected) this.memory.select({seasonId: selected.seasonId, group: selected.group ?? null});
        const embedded = workspaceShowContainerState(data?.show as WorkspaceShowWithState | undefined);
        if (data?.show.id && embedded) {
          this.showState = Object.freeze({showId: data.show.id, state: embedded});
          this.changed();
        } else {
          this.changed();
          void this.readShowState().catch(() => { /* No My List until the show's state reads; the rest of the page is unaffected. */ });
        }
      }));
    }
    if (kind === 'movie') jobs.push(this.detail.select({libraryId, itemId: id}, {related: 'none'}).then(async () => {
      // The kind was a hint: a title that is not a film keeps Detail's own related rows.
      const actual = this.detail.getSnapshot().data?.item;
      if (this.current() && actual && actual.kind !== 'movie') {this.filmRelated = 'all'; await this.detail.select({libraryId, itemId: id}, {related: 'all'});}
    }));
    if (kind === 'episode' || kind === 'extra') jobs.push(this.detail.select({libraryId, itemId: id}));
    await Promise.all(jobs);
  };
  private readShowState = async (): Promise<void> => {
    const showId = this.workspace.getSnapshot().data?.show.id;
    if (!showId || !this.current()) return;
    const state = await getContainerState(this.options.api, 'show', showId);
    if (!this.current() || this.workspace.getSnapshot().data?.show.id !== showId) return;
    this.showState = Object.freeze({showId, state}); this.changed();
  };
  /** Add the show to My List or take it off. Only the show this page still shows. */
  setShowMyList = async (value: boolean): Promise<void> => {
    const show = this.workspace.getSnapshot().data?.show as WorkspaceShowWithState | undefined;
    const showId = show?.id;
    if (showId && this.showState?.showId !== showId) {
      const embedded = workspaceShowContainerState(show);
      if (embedded) this.showState = Object.freeze({showId, state: embedded});
    }
    const held = this.showState;
    if (!held || held.showId !== showId || this.showStateBusy || !this.current()) return;
    this.showStateBusy = true; this.changed();
    try {
      const state = await setContainerFlag(this.options.api, 'show', held.showId, 'watchlisted', value);
      if (this.current() && this.showState === held) this.showState = Object.freeze({showId: held.showId, state});
    } finally {this.showStateBusy = false; if (this.current()) this.changed();}
  };
  tab = (tab: NativeTitleTab): void => {if (this.current()) {this.memory.select({tab}); this.changed();}};
  remember = (anchor: NativeTitleAnchor): void => {
    if (!this.current()) return;
    this.memory.remember(anchor);
    const nextPlace = this.memory.getSnapshot();
    if (this.snapshot.place !== nextPlace) this.snapshot = Object.freeze({...this.snapshot, place: nextPlace});
  };
  /** A season pick belongs to the page it was drawn on: a replaced page refuses. */
  season = async (id: string, lease?: NativeTitlePageLease): Promise<void> => {
    const data = this.workspace.getSnapshot().data;
    if (!this.current() || !data || lease && !this.onLease(lease) || !this.snapshot.seasons.some(season => season.id === id)) return;
    await this.workspace.select({libraryId: data.scope.libraryId, showId: data.show.id, selectedSeasonId: id, playState: this.memory.getSnapshot().hideWatched ? 'unplayed' : 'all'});
    if (!this.current() || this.workspace.getSnapshot().data?.selected.seasonId !== id) return;
    this.memory.select({seasonId: id}); this.changed();
  };
  /** An episode group (an owner's Ranges, hidden seasons, specials or unassigned episodes), like a season pick. */
  group = async (id: string, lease?: NativeTitlePageLease): Promise<void> => {
    const data = this.workspace.getSnapshot().data;
    if (!this.current() || !data?.groups.some(group => group.id === id) || lease && !this.onLease(lease)) return;
    await this.workspace.select({libraryId: data.scope.libraryId, showId: data.show.id, group: id, playState: this.memory.getSnapshot().hideWatched ? 'unplayed' : 'all'});
    if (!this.current() || this.workspace.getSnapshot().data?.selected.group !== id) return;
    this.memory.select({group: id}); this.changed();
  };
  /** The whole-season filter, asked for by the page the switch was drawn on. */
  hideWatched = async (value: boolean, lease?: NativeTitlePageLease): Promise<void> => {
    const data = this.workspace.getSnapshot().data;
    if (!this.current() || !data || lease && !this.onLease(lease)) return;
    await this.workspace.select({libraryId: data.scope.libraryId, showId: data.show.id,
      ...(data.selected.seasonId ? {selectedSeasonId: data.selected.seasonId} : data.selected.group ? {group: data.selected.group} : {}), playState: value ? 'unplayed' : 'all'});
    if (!this.current() || this.workspace.getSnapshot().phase !== 'ready' || this.workspace.getSnapshot().route?.playState !== (value ? 'unplayed' : 'all')) return;
    this.memory.select({hideWatched: value}); this.changed();
  };
  /** The drawn season actions: play the season's real continuation, or mark it watched. */
  playSeason = async (seasonId: string): Promise<void> => {
    if (!this.current()) return;
    await this.season(seasonId);
    if (!this.current()) return;
    const workspace = this.workspace.getSnapshot(), data = workspace.data;
    if (workspace.phase !== 'ready' || data?.selected.seasonId !== seasonId) return;
    const target = data?.nextUp ?? data?.episodes.sections[0]?.entries[0];
    if (target) await this.play(target);
  };
  markSeason = async (seasonId: string, watched: boolean): Promise<void> => {
    if (!this.current()) return;
    await setContainerState(this.options.api, 'season', seasonId, {watched});
    if (!this.current()) return;
    await this.workspace.refresh();
    if (!this.current()) return;
    this.changed();
  };
  /** A page boundary uses the exact credit snapshot it rendered and the current route/session host. */
  moreCredits = async (expected: NativeTitleCreditsSnapshot): Promise<void> => {
    const host = this.options.host?.(), owner = this.credits;
    if (!this.current() || this.creditRefresh || this.options.host && !host || !owner || owner.getSnapshot() !== expected) return;
    this.creditReadHost = host;
    const code = (expected.error as {code?: string} | undefined)?.code;
    if (['stale_continuation', 'cursor_expired', 'invalid_cursor', 'permission_changed'].includes(code ?? '')) {
      // A page from a new revision cannot be spliced into this row. Refresh the
      // actual Detail producer first, then use only its replacement cursor owner.
      this.creditRefresh = true;
      try {
        await this.detail.refresh();
        if (!this.current() || host && !this.sameHost(host) || this.credits === owner) return;
        if (this.credits) await this.credits.next(this.credits.getSnapshot());
      } finally {this.creditRefresh = false;}
      return;
    }
    await owner.next(expected);
  };
  /** A related row's page boundary, for the exact row snapshot it rendered. */
  moreRelated = (id: string, expected: NativeRelatedRowSnapshot): void => {if (this.current()) (this.related.get(id) ?? this.recommended.get(id))?.next(expected);};
  moreEpisodes = async (): Promise<void> => {if (this.current() && this.workspace.getSnapshot().phase === 'ready') await this.workspace.nextEpisodes();};
  moreSeasons = async (): Promise<void> => {if (this.current() && this.workspace.getSnapshot().phase === 'ready') await this.workspace.nextSeasons();};
  play = async (entry = this.entry, fromStart = false, presentation?: NativeStartArtworkOffer): Promise<void> => {
    if (!this.current()) return;
    const data = this.detail.getSnapshot().data;
    const primary = data?.actions.find(action => action.enabled && action.playback && (fromStart ? ['start_over', 'play_from_start'].includes(action.id) : ['resume', 'play'].includes(action.id)));
    const target = entry.id === data?.item.id ? primary?.playback : entry.playback;
    if (fromStart && (!primary?.playback || entry.id !== data?.item.id)) return;
    // Shows play only the actual server-projected continuation. No guessed first episode.
    const actual = fromStart ? primary?.playback : target ?? (entry.id === this.entry.id ? this.workspace.getSnapshot().data?.nextUp?.playback ?? entry.playback : entry.playback);
    if (!actual || fromStart && entry.id !== data?.item.id) return;
    const workspaceShow = this.workspace.getSnapshot().data?.show;
    const showSeed = entry.kind === 'episode' && !entry.show?.title && (workspaceShow?.title || this.entry.show?.title)
      ? (entry.show?.id ? {...entry.show, title: workspaceShow?.title ?? this.entry.show?.title}
        : workspaceShow ? {id: workspaceShow.id, title: workspaceShow.title} : this.entry.show)
      : undefined;
    const seededEntry = showSeed ? {...entry, show: showSeed} : entry;
    await this.options.playback.start({entry: seededEntry, target: actual, startIntent: fromStart ? 'start-over' : 'resume', ...(presentation ? {presentation} : {})});
  };
  personal = async (intent: PersonalIntent): Promise<void> => {if (this.current()) await this.detail.mutate(intent);};
  dispose = (): void => {
    if (this.retired) return;
    this.retired = true;
    this.offHost();
    for (const off of this.off) off(); this.off = [];
    this.credits?.dispose(); this.credits = undefined;
    for (const row of this.related.values()) row.dispose();
    this.related = new Map(); this.endRecommendations();
    this.detail.dispose(); this.workspace.dispose(); this.pages.dispose(); this.episode.dispose(); this.snapshot = this.read();
    for (const listener of [...this.listeners]) listener(); this.listeners.clear();
  };
}
