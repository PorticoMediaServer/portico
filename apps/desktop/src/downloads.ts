import type {HttpLocalApi} from '../../../packages/client-core/src/index.ts';
import {downloadCopyId, downloadCopyReference, downloadedBundle} from '../../../packages/client-core/src/downloads-service.ts';
import {keepDownloadsInStep, readDownloadedItem, removeDownloadedTitle, reportDownloadPlay, type DownloadHoldings} from '../../../packages/client-core/src/device-downloads.ts';
import {callServer} from '../../../packages/client-core/src/query/server-api.ts';
import type {DownloadTitle} from '../../../packages/client-core/src/downloads.ts';
import {repeat} from '../../../packages/client-core/src/timer.ts';
import type {SavedDownloadsBinder} from '../../../web/src/screens/saved/native-binding.ts';
import type {SavedDownloadRules, SavedDownloadsPort, SavedDownloadsSnapshot, SavedLocalDownload, SavedLocalDownloadGroup, SavedLocalGroupSelector} from '../../../web/src/screens/saved/downloads-port.ts';
import type {Invoke} from './mpv-player.ts';
import type {OfflineDownloadsPort} from '../../../web/src/shell/offline-downloads.ts';
import {downloadShape} from '../../../web/src/screens/saved/downloads-model.ts';

type FileEntry = Readonly<{name: string; bytes: number; done: number; sha256?: string}>;
type Entry = Readonly<{serverId: string; profileId: string; downloadId: string; itemId: string; quality: string; title: DownloadTitle;
  files: readonly FileEntry[]; state: 'queued' | 'downloading' | 'paused' | 'failed' | 'ready'; received: boolean; addedMs: number; positionMs?: number; artwork?: boolean}>;
type Listing = Readonly<{entries: readonly Entry[]; playableUntilMs: number; rules?: SavedDownloadRules; rulesRevision?: number; folder?: string}>;
type Play = Readonly<{itemId: string; playId: string; positionMs: number; playedMs: number; madeAtMs: number}>;

export type OfflineMediaKind = 'video' | 'audio' | 'book';

const BOOK_EXTENSIONS = new Set(['epub', 'pdf', 'cbz', 'cbr', 'cb7', 'cbt', 'mobi', 'azw', 'azw3', 'txt', 'html', 'xhtml']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'flac', 'm4a', 'm4b', 'ogg', 'opus', 'wav', 'aac', 'wma', 'aiff', 'alac', 'weba']);
const VIDEO_EXTENSIONS = new Set(['mkv', 'mp4', 'm4v', 'mov', 'webm', 'avi', 'ts', 'm2ts', 'wmv', 'flv', 'ogv', 'mpg', 'mpeg']);

/** Mirrors Rust `downloads::classify_media` so only video routes to mpv; books & audio use web paths. */
export function classifyDownloadMedia(entry: Pick<Entry, 'title' | 'files'>): OfflineMediaKind {
  const firstName = entry.files[0]?.name ?? '';
  const dot = firstName.lastIndexOf('.');
  const ext = dot >= 0 ? firstName.slice(dot + 1).toLowerCase() : '';
  if (BOOK_EXTENSIONS.has(ext)) return 'book';
  const kind = (entry.title?.kind ?? '').toLowerCase();
  if (['book', 'ebook', 'comic', 'comic_issue', 'magazine', 'newspaper', 'periodical', 'issue'].includes(kind)) {
    return AUDIO_EXTENSIONS.has(ext) ? 'audio' : 'book';
  }
  if (kind === 'book_part') {
    return AUDIO_EXTENSIONS.has(ext) ? 'audio' : VIDEO_EXTENSIONS.has(ext) ? 'video' : 'book';
  }
  if (['song', 'track', 'album', 'audiobook', 'audiobook_file', 'chapter'].includes(kind)) return 'audio';
  if (['movie', 'episode', 'clip', 'trailer', 'extra', 'video', 'music_video'].includes(kind)) return 'video';
  return AUDIO_EXTENSIONS.has(ext) ? 'audio' : 'video';
}

export function mimeTypeForDownloadFile(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'mp3': return 'audio/mpeg';
    case 'm4a': case 'm4b': case 'aac': return 'audio/mp4';
    case 'flac': return 'audio/flac';
    case 'ogg': case 'opus': return 'audio/ogg';
    case 'wav': return 'audio/wav';
    case 'weba': return 'audio/webm';
    case 'pdf': return 'application/pdf';
    case 'epub': return 'application/epub+zip';
    case 'html': case 'xhtml': return 'text/html';
    case 'txt': return 'text/plain';
    default: return 'application/octet-stream';
  }
}

export type OfflinePlaybackState = Readonly<{phase: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error'; itemId?: string}>;

export type AudioElementLike = {
  src: string;
  currentTime: number;
  play(): Promise<void> | void;
  pause(): void;
  load?: () => void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type DesktopDownloadsOptions = Readonly<{
  /** Called when a downloaded book is opened while the web shell is active (routes to the web reader). */
  openBook?: (itemId: string) => void | Promise<void>;
  /** Factory for an in-webview audio player element (defaults to `new Audio()`). */
  createAudio?: () => AudioElementLike;
  /** Called whenever a viewer binds so the offline-launch port stays in step with sign-in / profile switches. */
  onViewerBound?: (scope: Readonly<{serverId: string; profileId: string}>) => void;
}>;

/** Lightweight in-webview audio player for downloaded music & audiobooks (never routed to mpv). */
export class OfflineAudioController {
  private element?: AudioElementLike;
  private ownedElement = false;
  private blobUrl?: string;
  private state: OfflinePlaybackState = Object.freeze({phase: 'idle'});
  private active?: Readonly<{serverId: string; profileId: string; itemId: string; playId: string; startedAt: number; flushed: boolean}>;
  private cleanups: (() => void)[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly invoke: Invoke, private readonly createAudio?: () => AudioElementLike) {
    if (typeof window !== 'undefined') {
      const onHide = () => { void this.flush(false); };
      window.addEventListener('pagehide', onHide);
      this.cleanups.push(() => window.removeEventListener('pagehide', onHide));
    }
  }

  private publish(next: OfflinePlaybackState) {
    this.state = Object.freeze(next);
    for (const listener of [...this.listeners]) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  snapshot(): OfflinePlaybackState { return this.state; }

  attachSurface(element: AudioElementLike | null): void {
    if (!element) {
      if (!this.ownedElement) this.stop();
      if (!this.ownedElement) this.element = undefined;
      return;
    }
    if (this.element && this.element !== element) this.stop();
    this.element = element;
    this.ownedElement = false;
  }

  private ensureElement(): AudioElementLike {
    if (this.element) return this.element;
    const factory = this.createAudio ?? (() => new Audio() as unknown as AudioElementLike);
    this.element = factory();
    this.ownedElement = true;
    return this.element;
  }

  private releaseMediaListeners: (() => void)[] = [];
  private detachMediaListeners() {
    for (const off of this.releaseMediaListeners.splice(0)) off();
  }

  private revokeBlob() {
    if (this.blobUrl) {
      try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ }
      this.blobUrl = undefined;
    }
  }

  async flush(ended: boolean): Promise<void> {
    const current = this.active;
    if (!current || current.flushed) return;
    this.active = {...current, flushed: true};
    const posMs = Math.max(0, Math.floor((this.element?.currentTime ?? 0) * 1000));
    const playedMs = Math.max(0, Date.now() - current.startedAt);
    await this.invoke('downloads_record_play', {
      play: {
        serverId: current.serverId,
        profileId: current.profileId,
        itemId: current.itemId,
        playId: current.playId,
        positionMs: posMs,
        playedMs,
        madeAtMs: Date.now(),
      },
      ended,
    }).catch(() => {});
  }

  async play(entry: Entry): Promise<void> {
    await this.flush(false);
    this.detachMediaListeners();
    this.revokeBlob();
    const key = {serverId: entry.serverId, profileId: entry.profileId, downloadId: entry.downloadId, itemId: entry.itemId};
    this.publish({phase: 'loading', itemId: entry.itemId});
    const bytes = await this.invoke<ArrayBuffer>('downloads_file', {key, index: 0});
    const mime = mimeTypeForDownloadFile(entry.files[0]?.name ?? '');
    const url = URL.createObjectURL(new Blob([bytes], {type: mime}));
    this.blobUrl = url;
    const el = this.ensureElement();
    const playId = crypto.randomUUID();
    this.active = {serverId: entry.serverId, profileId: entry.profileId, itemId: entry.itemId, playId, startedAt: Date.now(), flushed: false};
    const onPlay = () => this.publish({phase: 'playing', itemId: entry.itemId});
    const onPause = () => {
      if (this.state.phase === 'ended') return;
      this.publish({phase: 'paused', itemId: entry.itemId});
      void this.flush(false);
    };
    const onEnded = () => {
      this.publish({phase: 'ended', itemId: entry.itemId});
      void this.flush(true);
    };
    const onError = () => this.publish({phase: 'error', itemId: entry.itemId});
    el.addEventListener('playing', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    this.releaseMediaListeners.push(
      () => el.removeEventListener('playing', onPlay),
      () => el.removeEventListener('pause', onPause),
      () => el.removeEventListener('ended', onEnded),
      () => el.removeEventListener('error', onError),
    );
    el.src = url;
    if (entry.positionMs && entry.positionMs > 0) {
      try { el.currentTime = entry.positionMs / 1000; } catch { /* wait for metadata if needed */ }
    }
    await Promise.resolve(el.play());
    if (this.state.phase === 'loading') this.publish({phase: 'playing', itemId: entry.itemId});
  }

  stop(): void {
    void this.flush(false);
    this.detachMediaListeners();
    try { this.element?.pause(); } catch { /* ignore */ }
    if (this.element) {
      try { this.element.src = ''; } catch { /* ignore */ }
    }
    this.revokeBlob();
    this.active = undefined;
    this.publish({phase: 'idle'});
  }

  dispose(): void {
    this.stop();
    for (const off of this.cleanups.splice(0)) off();
    this.listeners.clear();
  }
}

/** The picture the Downloads tile shows for the title's shape (wide for an episode, square for
 * music and books, else a poster), at the server's small size. */
export function downloadArtwork(title: DownloadTitle, images: Readonly<Record<string, string>>): string | undefined {
  const roles = {wide: ['thumb', 'backdrop', 'poster'], square: ['cover', 'poster', 'thumb'], poster: ['poster', 'cover', 'thumb']}[downloadShape(title)];
  const url = roles.map(role => images[role]).find(Boolean);
  return url && `${url}${url.includes('?') ? '&' : '?'}w=480&h=480`;
}
/** The bound viewers' syncs, woken when the title page has a download ready. */
const wakers = new Set<() => void>();
export const downloadReady = () => { for (const wake of wakers) wake(); };

function uniform<T>(values: readonly (T | undefined)[]): T | undefined {
  if (!values.length || values[0] === undefined) return undefined;
  return values.every(v => v === values[0]) ? values[0] : undefined;
}

/** Native aggregate groups for albums (songs) and shows (episodes), matching `SavedLocalDownloadGroup`. */
export function buildDownloadGroups(rows: readonly SavedLocalDownload[]): readonly SavedLocalDownloadGroup[] {
  const buckets = new Map<string, {kind: 'songs' | 'episodes'; parentId: string; groupId: string; members: SavedLocalDownload[]}>();
  for (const row of rows) {
    if (!row.onServer || !row.title.parentId) continue;
    const kind = row.title.kind === 'song' ? 'songs' : row.title.kind === 'episode' ? 'episodes' : undefined;
    if (!kind) continue;
    const groupId = row.title.groupId ?? '';
    const key = `${kind}:${row.title.parentId}:${groupId}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {kind, parentId: row.title.parentId, groupId, members: []};
      buckets.set(key, bucket);
    }
    bucket.members.push(row);
  }
  const result: SavedLocalDownloadGroup[] = [];
  for (const {kind, parentId, groupId, members} of buckets.values()) {
    const bytes = members.reduce((sum, m) => sum + m.bytes, 0);
    const bytesDone = members.reduce((sum, m) => sum + m.bytesDone, 0);
    const parentTitle = uniform(members.map(m => m.title.parentTitle || undefined));
    const artist = uniform(members.map(m => m.title.artist || undefined));
    const quality = uniform(members.map(m => m.quality || undefined));
    const state = uniform(members.map(m => m.state));
    const held = uniform(members.map(m => m.held));
    const offlineAccess = uniform(members.map(m => m.offlineAccess));
    const artworkId = members.find(m => m.revision > 0)?.id;
    const revision = members.map(m => `${m.id}:${m.revision}:${m.state}`).join('|');
    result.push(Object.freeze({
      kind, parentId, groupId, count: members.length, bytes, bytesDone,
      ...(parentTitle ? {parentTitle} : {}),
      ...(artist ? {artist} : {}),
      ...(quality ? {quality} : {}),
      ...(state ? {state} : {}),
      ...(held !== undefined ? {held} : {}),
      ...(offlineAccess ? {offlineAccess} : {}),
      ...(artworkId ? {artworkId} : {}),
      revision,
    }));
  }
  return Object.freeze(result);
}

/**
 * This computer's downloads for the profile signed in now (downloads rule 3): kept in the app's
 * data folder (src-tauri/src/downloads.rs), fetched and removed as the server's sync says
 * (`keepDownloadsInStep`), with video played in mpv and audio/books handled via web paths.
 */
export function desktopDownloads(invoke: Invoke, options: DesktopDownloadsOptions = {}): SavedDownloadsBinder {
  return async ({runtime, api, isCurrent, signal}) => {
    const {serverId, accountId, profileId} = runtime.scope, key = (e: Pick<Entry, 'downloadId' | 'itemId'>) => ({serverId, profileId, downloadId: e.downloadId, itemId: e.itemId});
    options.onViewerBound?.({serverId, profileId});
    const listeners = new Set<() => void>(), life = new AbortController(), all = AbortSignal.any([signal, life.signal]);
    const audioPlayer = new OfflineAudioController(invoke, options.createAudio);
    let snapshot: SavedDownloadsSnapshot = {available: true, phase: 'loading', items: []}, listing: Listing = {entries: [], playableUntilMs: 0};
    let currentRows: readonly SavedLocalDownload[] = [];
    let currentGroups: readonly SavedLocalDownloadGroup[] = [];
    const publish = () => { for (const listener of [...listeners]) listener(); };
    const media = api as HttpLocalApi & {mediaUrl(path: string): string};

    const fetchTitle = async (downloadId: string, itemId: string) => {
      const downloaded = await readDownloadedItem(media, downloadId, itemId, all);
      const title = downloadedBundle(downloadCopyId(downloadId, itemId), downloaded).title;
      // Play starts where the person was when it was downloaded (then where the last play here left it).
      await invoke('downloads_fetch', {ask: {serverId, accountId, profileId, downloadId, itemId, quality: downloaded.quality, title,
        positionMs: Math.max(0, Math.floor(downloaded.item.state?.positionMs ?? 0)), artwork: downloadArtwork(title, downloaded.item.images ?? {}),
        // Subtitles that are files of their own; the ones inside the file come with it.
        subtitles: downloaded.subtitles.flatMap(sub => sub.url ? [{url: sub.url, format: sub.format, language: sub.language ?? ''}] : []),
        files: downloaded.files.map(file => ({url: file.url, bytes: file.sizeBytes, container: file.container ?? '', sha256: file.sha256 ?? ''}))}});
    };
    const holdings: DownloadHoldings = {
      held: async () => listing.entries.map(e => ({downloadId: e.downloadId, itemId: e.itemId})),
      remove: title => invoke('downloads_change', {key: key(title), action: 'remove'}),
      fetch: title => fetchTitle(title.downloadId, title.itemId),
      renew: permission => invoke('downloads_permission', {serverId, profileId, untilMs: permission.receivedAt + permission.playableForMs}),
    };
    const row = (e: Entry): SavedLocalDownload => {
      const bytes = e.files.reduce((sum, f) => sum + f.bytes, 0), bytesDone = e.files.reduce((sum, f) => sum + f.done, 0), id = downloadCopyId(e.downloadId, e.itemId);
      // The tile reads its picture again when the revision moves: once, when the picture is kept.
      // `held` indicates policy hold, NEVER user-paused: paused/interrupted downloads must stay resumable.
      return Object.freeze({id, revision: e.artwork ? 1 : 0, preparationId: id, itemId: e.itemId, quality: e.quality, title: e.title,
        state: e.state, held: false, bytes, bytesDone, percent: bytes ? 100 * bytesDone / bytes : null,
        offlineAccess: listing.playableUntilMs > Date.now() ? 'valid' : 'needsCheckIn', onServer: e.title.onServer});
    };
    const read = async () => {
      listing = await invoke<Listing>('downloads_list', {serverId, profileId});
      // The server is told once each title's whole file is here, so a copy it made can go.
      for (const e of listing.entries.filter(e => e.state === 'ready' && !e.received)) {
        await callServer(api, 'POST /v1/downloads/{id}/items/{itemId}/received', {id: e.downloadId, ids: {itemId: e.itemId}, signal: all})
          .then(() => invoke('downloads_change', {key: key(e), action: 'received'})).catch(() => {});
      }
      // The disk and what downloads take of it, other profiles' included (downloads rule 27).
      const storage = await invoke<NonNullable<SavedDownloadsSnapshot['storage']>>('downloads_storage', {serverId, accountId, profileId}).catch(() => undefined);
      currentRows = Object.freeze(listing.entries.map(row));
      currentGroups = buildDownloadGroups(currentRows);
      const rules = listing.rules && listing.rulesRevision !== undefined
        ? Object.freeze({revision: listing.rulesRevision, value: Object.freeze({...listing.rules})}) : undefined;
      const folder = listing.folder ? Object.freeze({displayPath: listing.folder}) : undefined;
      snapshot = Object.freeze({
        available: true, phase: 'ready', items: currentRows, groups: currentGroups,
        ...(storage?.totalBytes ? {storage} : {}),
        ...(rules ? {rules} : {}),
        ...(folder ? {folder} : {}),
      });
      publish();
    };
    const step = async () => {
      await read();
      await keepDownloadsInStep(api, holdings, Date.now, all);
      // Titles waiting for room are asked for again, with fresh addresses, each time.
      for (const e of listing.entries.filter(e => e.state === 'queued')) await fetchTitle(e.downloadId, e.itemId).catch(() => {});
      // Plays of downloads, made with or without the server, each sent once by its play id.
      const plays = await invoke<readonly Play[]>('downloads_plays', {serverId, profileId}), sent: string[] = [];
      for (const play of plays) {
        await reportDownloadPlay(api, {itemId: play.itemId, playId: play.playId, positionMs: play.positionMs, playedMs: play.playedMs,
          madeAgoMs: Math.max(0, Date.now() - play.madeAtMs)}, all).then(() => sent.push(play.playId), () => {});
      }
      if (sent.length) await invoke('downloads_sent', {playIds: sent});
      await read();
    };
    // In step at once and every minute while bound (the server says what to fetch, remove and
    // keep playable); progress read once a second while Downloads is shown.
    const stepping = repeat(() => step().catch(() => { snapshot = Object.freeze({...snapshot, phase: 'error', error: 'read'}); publish(); }),
      {everyMs: 60_000, backoff: {baseMs: 60_000, maxMs: 60_000, jitter: 'none'}, signal: all});
    const wake = () => stepping.runNow();
    wakers.add(wake);
    const following = repeat(() => listeners.size ? read() : Promise.resolve(), {everyMs: 1000, immediate: false, backoff: {baseMs: 1000, maxMs: 10000, jitter: 'none'}, signal: all});

    /** Routes downloaded media by kind: video -> mpv, audio -> web audio player, books -> web reader / file opener. */
    const play = async (id: string) => {
      const {downloadId, itemId} = downloadCopyReference(id);
      const entry = listing.entries.find(e => e.downloadId === downloadId && e.itemId === itemId);
      const kind = entry ? classifyDownloadMedia(entry) : 'video';
      if (kind === 'book') {
        if (options.openBook && entry?.title.onServer !== false) {
          await options.openBook(itemId);
          return;
        }
        await invoke('downloads_open_file', {key: {serverId, profileId, downloadId, itemId}, index: 0});
        return;
      }
      if (kind === 'audio' && entry) {
        await audioPlayer.play(entry);
        return;
      }
      await invoke('downloads_play', {key: {serverId, profileId, downloadId, itemId}, playId: crypto.randomUUID()});
    };
    const changeOne = async (id: string, action: 'pause' | 'resume' | 'retry' | 'remove') => {
      const {downloadId, itemId} = downloadCopyReference(id);
      if (action === 'pause') await invoke('downloads_change', {key: {serverId, profileId, downloadId, itemId}, action: 'pause'});
      else if (action === 'remove') {
        // Taken out on the server too, so its next sync doesn't bring it back.
        await removeDownloadedTitle(api, downloadId, itemId, all).catch(() => {});
        await invoke('downloads_change', {key: {serverId, profileId, downloadId, itemId}, action: 'remove'});
      } else await fetchTitle(downloadId, itemId);
    };
    const change = async (id: string, action: 'pause' | 'resume' | 'retry' | 'remove') => {
      await changeOne(id, action);
      await read();
    };
    const actionGroup = async (selector: SavedLocalGroupSelector, expectedRevision: string, action: 'remove' | 'pause' | 'resume' | 'retry') => {
      const groupId = selector.groupId ?? '';
      const group = currentGroups.find(g => g.kind === selector.kind && g.parentId === selector.parentId && g.groupId === groupId);
      if (!group || group.revision !== expectedRevision) throw new Error('conflict');
      const members = currentRows.filter(item => {
        const expectedKind = selector.kind === 'songs' ? 'song' : 'episode';
        return item.onServer && item.title.kind === expectedKind && item.title.parentId === selector.parentId && (item.title.groupId ?? '') === groupId;
      });
      for (const member of members) {
        await changeOne(member.id, action);
      }
      await read();
    };
    const port: SavedDownloadsPort = {
      scope: runtime.scope,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      getSnapshot: () => isCurrent() ? snapshot : {available: false, phase: 'loading', items: []},
      refresh: () => read(),
      loadMore: () => Promise.resolve(),
      action: (id, _revision, action) => change(id, action),
      play: id => play(id),
      getArtwork: async id => {
        const {downloadId, itemId} = downloadCopyReference(id);
        const bytes = await invoke<ArrayBuffer>('downloads_artwork', {key: {serverId, profileId, downloadId, itemId}}).catch(() => null);
        return bytes ? new Blob([bytes]) : null;
      },
      actionGroup: (selector, expectedRevision, action) => actionGroup(selector, expectedRevision, action),
      setRules: async (expectedRevision, value) => {
        const revision = await invoke<number>('downloads_set_rules', {expectedRevision, rules: value});
        await read();
        return Object.freeze({revision});
      },
      chooseFolder: async () => {
        await invoke<boolean>('downloads_choose_folder');
        await read();
      },
      openFolder: () => invoke<void>('downloads_open_folder'),
      previewOtherProfiles: async () => {
        const others = await invoke<{snapshotToken: string; bytes: number}>('downloads_others', {serverId, accountId, profileId});
        return Object.freeze({scope: runtime.scope, snapshotToken: others.snapshotToken, bytes: others.bytes});
      },
      removeOtherProfiles: async confirmation => {
        // Only what the person was shown; if any of it changed, nothing goes (the store says conflict).
        await invoke('downloads_remove_others', {serverId, accountId, profileId, snapshotToken: confirmation.snapshotToken});
        await read();
      },
      dispose: () => { wakers.delete(wake); following.stop(); stepping.stop(); life.abort(); audioPlayer.dispose(); listeners.clear(); },
    };
    return Object.freeze({localDownloads: port, saveReadyPreparation: () => step(), dispose: port.dispose});
  };
}

/**
 * The launch page's list when the server can't be reached (`shell/offline-downloads.ts`): the
 * downloads of the profile last signed in on this computer, the ones still playable offline.
 * Video plays in mpv; audio plays through the web audio/surface path; books open cleanly without mpv.
 */
export function offlineDownloads(
  invoke: Invoke,
  serverId: string,
  profileId: string,
  options: Readonly<{createAudio?: () => AudioElementLike; onRetire?: () => void}> = {},
): OfflineDownloadsPort {
  const listeners = new Set<() => void>();
  const publish = () => { for (const listener of [...listeners]) listener(); };
  let snapshot: ReturnType<OfflineDownloadsPort['snapshot']> = {phase: 'loading', items: []};
  let retired = false;
  const rows = new Map<string, Entry>();
  const audio = new OfflineAudioController(invoke, options.createAudio);
  const offAudio = audio.subscribe(publish);

  void invoke<Listing>('downloads_list', {serverId, profileId}).then(listing => {
    if (retired) return;
    const playable = listing.playableUntilMs > Date.now();
    for (const e of listing.entries.filter(e => playable && e.state === 'ready')) rows.set(downloadCopyId(e.downloadId, e.itemId), e);
    snapshot = {phase: rows.size ? 'ready' : 'unavailable', items: [...rows].map(([id, e]) => Object.freeze({id, itemId: e.itemId, revision: 0, quality: e.quality,
      bytes: e.files.reduce((sum, f) => sum + f.bytes, 0), title: e.title.title, artist: e.title.artist, kind: e.title.kind, onServer: e.title.onServer}))};
    publish();
  }, () => { if (!retired) { snapshot = {phase: 'unavailable', items: []}; publish(); } });

  return Object.freeze({
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => snapshot,
    openFolder: () => invoke<void>('downloads_open_folder'),
    attachSurface: element => audio.attachSurface(element),
    playback: () => audio.snapshot(),
    retire: () => {
      if (retired) return;
      retired = true;
      offAudio();
      audio.dispose();
      rows.clear();
      snapshot = {phase: 'unavailable', items: []};
      listeners.clear();
      options.onRetire?.();
    },
    play: async (id: string) => {
      const e = rows.get(id);
      if (!e) throw new Error('download_not_ready');
      const kind = classifyDownloadMedia(e);
      if (kind === 'book') {
        await invoke('downloads_open_file', {key: {serverId, profileId, downloadId: e.downloadId, itemId: e.itemId}, index: 0});
        return;
      }
      if (kind === 'audio') {
        await audio.play(e);
        return;
      }
      await invoke('downloads_play', {key: {serverId, profileId, downloadId: e.downloadId, itemId: e.itemId}, playId: crypto.randomUUID()});
    },
  });
}

export type ViewerScopeRef = Readonly<{serverId: string; profileId: string}>;

/**
 * Keeps the unreachable-launch `OfflineDownloadsPort` bound across sign-in, profile switch,
 * server switch, and sign-out instead of only reading once at boot.
 */
export function bindOfflineDownloadsLifecycle(deps: Readonly<{
  invoke: Invoke;
  readViewer: () => Promise<ViewerScopeRef | null>;
  observeChanges: (listener: () => void) => () => void;
  install: (port: OfflineDownloadsPort | undefined) => () => void;
  clear: () => void;
  createAudio?: () => AudioElementLike;
}>): Readonly<{sync: (override?: ViewerScopeRef | null) => Promise<void>; dispose: () => void}> {
  let activeKey: string | undefined;
  let activeRetired = true;
  let disposed = false;
  let serial = 0;

  const apply = (viewer: ViewerScopeRef | null) => {
    if (disposed) return;
    if (!viewer) {
      activeKey = undefined;
      activeRetired = true;
      deps.clear();
      return;
    }
    const nextKey = `${viewer.serverId}/${viewer.profileId}`;
    if (!activeRetired && activeKey === nextKey) return;
    activeKey = nextKey;
    activeRetired = false;
    const port = offlineDownloads(deps.invoke, viewer.serverId, viewer.profileId, {
      createAudio: deps.createAudio,
      onRetire: () => {
        if (activeKey === nextKey) activeRetired = true;
      },
    });
    deps.install(port);
  };

  const sync = async (override?: ViewerScopeRef | null) => {
    const run = ++serial;
    if (override !== undefined) {
      apply(override);
      return;
    }
    const viewer = await deps.readViewer().catch(() => null);
    if (disposed || run !== serial) return;
    apply(viewer);
  };

  const unobserve = deps.observeChanges(() => { void sync(); });

  return Object.freeze({
    sync,
    dispose: () => {
      disposed = true;
      unobserve();
      deps.clear();
    },
  });
}
