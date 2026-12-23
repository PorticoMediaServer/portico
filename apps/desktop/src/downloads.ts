import type {HttpLocalApi} from '../../../packages/client-core/src/index.ts';
import {downloadCopyId, downloadCopyReference, downloadedBundle} from '../../../packages/client-core/src/downloads-service.ts';
import {keepDownloadsInStep, readDownloadedItem, removeDownloadedTitle, reportDownloadPlay, type DownloadHoldings} from '../../../packages/client-core/src/device-downloads.ts';
import {maxEditAgeMs} from '../../../packages/client-core/src/outbox-routes.ts';
import {callServer} from '../../../packages/client-core/src/query/server-api.ts';
import type {DownloadTitle} from '../../../packages/client-core/src/downloads.ts';
import {repeat} from '../../../packages/client-core/src/timer.ts';
import type {SavedDownloadsBinder} from '../../../web/src/screens/saved/native-binding.ts';
import type {SavedDownloadRules, SavedDownloadsPort, SavedDownloadsSnapshot, SavedLocalDownload, SavedLocalDownloadGroup, SavedLocalGroupSelector} from '../../../web/src/screens/saved/downloads-port.ts';
import type {Invoke} from './mpv-player.ts';
import {joinPlaybackTurns} from '../../../web/src/platform/playback/turns.ts';
import type {LocalAudioControlsPort, LocalAudioState, OfflineDownloadRow, OfflineDownloadsPort} from '../../../web/src/shell/offline-downloads.ts';
import {downloadShape} from '../../../web/src/screens/saved/downloads-model.ts';

/** `offsetMs` is where this file starts within a title kept in several files. */
type FileEntry = Readonly<{name: string; bytes: number; done: number; sha256?: string; etag?: string; offsetMs?: number}>;
type Entry = Readonly<{
  serverId: string; profileId: string; downloadId: string; itemId: string; quality: string; title: DownloadTitle;
  files: readonly FileEntry[]; state: 'queued' | 'downloading' | 'paused' | 'failed' | 'ready'; received: boolean;
  addedMs: number; positionMs?: number; artwork?: boolean;
  chapters?: readonly unknown[]; markers?: readonly unknown[]; audio?: readonly unknown[]; lyrics?: readonly unknown[];
  retryCount?: number; retryAfterMs?: number;
}>;
type Listing = Readonly<{
  entries: readonly Entry[]; playableUntilMs: number; clockFloorMs?: number;
  rules?: SavedDownloadRules; rulesRevision?: number; folder?: string;
}>;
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

export function offlineBookFormatFromName(name: string): 'epub' | 'pdf' | 'cbz' | 'cbr' | 'cb7' | undefined {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (ext === 'epub' || ext === 'pdf' || ext === 'cbz' || ext === 'cbr' || ext === 'cb7') return ext;
  return undefined;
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
    case 'cbz': return 'application/vnd.comicbook+zip';
    case 'html': case 'xhtml': return 'text/html';
    case 'txt': return 'text/plain';
    default: return 'application/octet-stream';
  }
}

export type OfflinePlaybackState = LocalAudioState;

/** Where each file starts within the title, or undefined while any of them is unknown (a download
 * made before the places were kept). */
function partOffsets(entry: Pick<Entry, 'files'>): readonly number[] | undefined {
  if (entry.files.length <= 1) return [0];
  const offsets = entry.files.map(file => file.offsetMs);
  return offsets.every(offset => typeof offset === 'number') ? offsets as number[] : undefined;
}
/** A place in the title, as the file it is in and the place in that file. */
export function partAt(entry: Pick<Entry, 'files'>, positionMs: number): Readonly<{part: number; seconds: number}> {
  const offsets = partOffsets(entry);
  if (!offsets || !(positionMs > 0)) return {part: 0, seconds: 0};
  let part = 0;
  while (part + 1 < offsets.length && offsets[part + 1]! <= positionMs) part++;
  return {part, seconds: Math.max(0, positionMs - offsets[part]!) / 1000};
}

export type AudioElementLike = {
  src: string;
  currentTime: number;
  duration?: number;
  ended?: boolean;
  playbackRate?: number;
  play(): Promise<void> | void;
  pause(): void;
  load?: () => void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type DesktopOfflineBookHandle = Readonly<{
  id: string;
  itemId: string;
  title: string;
  author?: string;
  format: 'epub' | 'pdf' | 'cbz' | 'cbr' | 'cb7';
  revision: string;
  size: number;
  readRange: (start: number, end: number) => Promise<Uint8Array>;
  recordProgress: (progression: number, ended: boolean) => Promise<void>;
}>;

export type DesktopOfflineDownloadRow = OfflineDownloadRow & Readonly<{
  parentId?: string;
  parentTitle?: string;
  groupId?: string;
  groupNumber?: number | null;
  number?: number | null;
  mediaKind?: OfflineMediaKind;
}>;

export type DesktopOfflineDownloadsPort = Omit<OfflineDownloadsPort, 'snapshot' | 'playback'> & Readonly<{
  snapshot: () => Readonly<{phase: 'loading' | 'ready' | 'unavailable'; items: readonly DesktopOfflineDownloadRow[]}>;
  playback: () => OfflinePlaybackState;
  getArtwork?: (id: string) => Promise<Blob | null>;
  openBook?: (id: string) => Promise<DesktopOfflineBookHandle>;
  controls?: LocalAudioControlsPort;
}>;

export type DesktopDownloadsOptions = Readonly<{
  /** Called when a downloaded book is opened while the web shell is active (routes to the web reader). */
  openBook?: (itemId: string) => void | Promise<void>;
  /** Factory for an in-webview audio player element (defaults to `new Audio()`). */
  createAudio?: () => AudioElementLike;
  /** Called whenever a viewer binds so the offline-launch port stays in step with sign-in / profile switches. */
  onViewerBound?: (scope: Readonly<{serverId: string; profileId: string}>) => void;
}>;

/** Detect whether the current network connection reports as metered/cellular/saveData. */
function isMeteredConnection(): boolean {
  const nav = typeof navigator !== 'undefined' ? (navigator as {connection?: {saveData?: boolean; type?: string}}) : undefined;
  const conn = nav?.connection;
  if (!conn) return false;
  return conn.saveData === true || conn.type === 'cellular';
}

/** Lightweight in-webview streaming audio player for downloaded music & multi-part audiobooks (never routed to mpv). */
export class OfflineAudioController {
  private element?: AudioElementLike;
  private ownedElement = false;
  private blobUrl?: string;
  private rate = 1;
  private state: OfflinePlaybackState = Object.freeze({phase: 'idle'});
  private active?: Readonly<{
    entry: Entry;
    serverId: string;
    profileId: string;
    itemId: string;
    playId: string;
    partIndex: number;
    startedAt: number;
    flushed: boolean;
  }>;
  private cleanups: (() => void)[] = [];
  private readonly listeners = new Set<() => void>();
  /** Places are kept one after another: the next play of a title waits for the last one's. */
  private saving: Promise<void> = Promise.resolve();
  private readonly turns = joinPlaybackTurns(() => this.pause());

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

  private publishCurrent(phase: OfflinePlaybackState['phase']) {
    const active = this.active;
    const el = this.element;
    const rawDuration = el && typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
    const rawPosition = el && typeof el.currentTime === 'number' && Number.isFinite(el.currentTime) && el.currentTime >= 0 ? el.currentTime : 0;
    this.publish({
      phase,
      ...(active ? {
        itemId: active.itemId,
        title: active.entry.title.title,
        ...(active.entry.title.artist ? {artist: active.entry.title.artist} : {}),
        partIndex: active.partIndex,
        partCount: Math.max(1, active.entry.files.length),
      } : {}),
      positionSeconds: rawPosition,
      ...(rawDuration !== undefined ? {durationSeconds: rawDuration} : {}),
      playbackRate: this.rate,
    });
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

  flush(ended: boolean): Promise<void> {
    const current = this.active;
    if (!current || current.flushed) return this.saving;
    this.active = {...current, flushed: true};
    const offsets = partOffsets(current.entry);
    // Without the files' places, a place in a later file cannot be said in the title's own time:
    // saying it anyway would move the listener back here and on every other device.
    if (!offsets && current.partIndex > 0 && !ended) return this.saving;
    const rawTime = this.element?.currentTime;
    const posMs = (offsets?.[current.partIndex] ?? 0) + (typeof rawTime === 'number' && Number.isFinite(rawTime) ? Math.max(0, Math.floor(rawTime * 1000)) : 0);
    const playedMs = Math.max(0, Date.now() - current.startedAt), madeAtMs = Date.now();
    this.saving = this.saving.then(() => this.invoke<void>('downloads_record_play', {
      play: {
        serverId: current.serverId,
        profileId: current.profileId,
        itemId: current.itemId,
        playId: current.playId,
        positionMs: posMs,
        playedMs,
        madeAtMs,
      },
      ended,
    })).catch(() => {});
    return this.saving;
  }

  private async resolvePartUrl(entry: Entry, partIndex: number): Promise<{url: string; isBlob: boolean}> {
    const key = {serverId: entry.serverId, profileId: entry.profileId, downloadId: entry.downloadId, itemId: entry.itemId};
    // Stream via Rust's loopback HTTP Range endpoint (zero full-file RAM load).
    const streamUrl = await this.invoke<string>('downloads_media_url', {key, index: partIndex}).catch(() => undefined);
    if (typeof streamUrl === 'string' && streamUrl.length > 0) return {url: streamUrl, isBlob: false};
    // Fallback only for test mocks that only stub `downloads_file`.
    const bytes = await this.invoke<ArrayBuffer>('downloads_file', {key, index: partIndex});
    const mime = mimeTypeForDownloadFile(entry.files[partIndex]?.name ?? '');
    const url = URL.createObjectURL(new Blob([bytes], {type: mime}));
    return {url, isBlob: true};
  }

  /** Plays from where the title was left, or from a given file and place in it. */
  async play(entry: Entry, partIndex?: number, seekSeconds?: number): Promise<void> {
    const totalParts = Math.max(1, entry.files.length);
    const left = partIndex === undefined ? partAt(entry, entry.positionMs ?? 0) : {part: partIndex, seconds: 0};
    const boundedPart = Math.max(0, Math.min(totalParts - 1, left.part));
    await this.flush(false);
    this.detachMediaListeners();
    this.revokeBlob();
    const playId = crypto.randomUUID();
    this.active = {
      entry,
      serverId: entry.serverId,
      profileId: entry.profileId,
      itemId: entry.itemId,
      playId,
      partIndex: boundedPart,
      startedAt: Date.now(),
      flushed: false,
    };
    this.turns.take();
    this.publishCurrent('loading');
    const resolved = await this.resolvePartUrl(entry, boundedPart);
    if (this.active?.playId !== playId) {
      if (resolved.isBlob) {
        try { URL.revokeObjectURL(resolved.url); } catch { /* ignore */ }
      }
      return;
    }
    if (resolved.isBlob) {
      this.blobUrl = resolved.url;
    }
    const el = this.ensureElement();
    const startAt = seekSeconds !== undefined
      ? (Number.isFinite(seekSeconds) ? Math.max(0, seekSeconds) : 0)
      : left.seconds;
    let pendingSeek = startAt > 0 ? startAt : undefined;
    const onPlay = () => this.publishCurrent('playing');
    const onTime = () => {
      if (this.state.phase === 'playing' || this.state.phase === 'paused') this.publishCurrent(this.state.phase);
    };
    const onMetadata = () => {
      if (pendingSeek !== undefined) {
        const target = pendingSeek;
        pendingSeek = undefined;
        try { el.currentTime = target; } catch { /* ignore */ }
      }
      onTime();
    };
    const onPause = () => {
      // The end of a file is a pause and then the end; the end is what is kept.
      if (this.state.phase === 'ended' || el.ended) return;
      this.publishCurrent('paused');
      void this.flush(false);
    };
    const onEnded = () => {
      const current = this.active;
      if (current && current.partIndex + 1 < current.entry.files.length) {
        void this.play(current.entry, current.partIndex + 1, 0).catch(() => this.publishCurrent('error'));
        return;
      }
      this.publishCurrent('ended');
      void this.flush(true);
    };
    const onError = () => this.publishCurrent('error');
    el.addEventListener('playing', onPlay);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('loadedmetadata', onMetadata);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    this.releaseMediaListeners.push(
      () => el.removeEventListener('playing', onPlay),
      () => el.removeEventListener('timeupdate', onTime),
      () => el.removeEventListener('loadedmetadata', onMetadata),
      () => el.removeEventListener('pause', onPause),
      () => el.removeEventListener('ended', onEnded),
      () => el.removeEventListener('error', onError),
    );
    el.src = resolved.url;
    try { el.playbackRate = this.rate; } catch { /* ignore */ }
    if (startAt > 0) {
      try { el.currentTime = startAt; } catch { /* will apply in loadedmetadata */ }
    }
    await Promise.resolve(el.play());
    if (this.active?.playId !== playId) return;
    if (this.state.phase === 'loading') this.publishCurrent('playing');
  }

  pause(): void {
    try { this.element?.pause(); } catch { /* ignore */ }
  }

  async resume(): Promise<void> {
    if (!this.element || !this.active) return;
    if (this.state.phase === 'ended') { await this.play(this.active.entry, 0, 0); return; }
    this.turns.take();
    if (this.active.flushed) {
      this.active = {...this.active, playId: crypto.randomUUID(), startedAt: Date.now(), flushed: false};
    }
    await Promise.resolve(this.element.play());
    this.publishCurrent('playing');
  }

  seek(seconds: number): void {
    if (!this.element || !Number.isFinite(seconds)) return;
    const dur = typeof this.element.duration === 'number' && Number.isFinite(this.element.duration) && this.element.duration > 0 ? this.element.duration : Infinity;
    const clamped = Math.max(0, Math.min(dur, seconds));
    try { this.element.currentTime = clamped; } catch { /* ignore */ }
    this.publishCurrent(this.state.phase);
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate < 0.5 || rate > 3) return;
    this.rate = rate;
    if (this.element) {
      try { this.element.playbackRate = rate; } catch { /* ignore */ }
    }
    this.publishCurrent(this.state.phase);
  }

  async previousPart(): Promise<void> {
    const current = this.active;
    if (!current || current.partIndex <= 0) return;
    await this.play(current.entry, current.partIndex - 1, 0);
  }

  async nextPart(): Promise<void> {
    const current = this.active;
    if (!current || current.partIndex + 1 >= current.entry.files.length) return;
    await this.play(current.entry, current.partIndex + 1, 0);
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
    this.turns.leave();
    for (const off of this.cleanups.splice(0)) off();
    this.listeners.clear();
  }
}

const audioControls = (audio: OfflineAudioController): LocalAudioControlsPort => Object.freeze({
  pause: () => audio.pause(),
  resume: () => audio.resume(),
  seek: (seconds: number) => audio.seek(seconds),
  setRate: (rate: number) => audio.setRate(rate),
  stop: () => audio.stop(),
  previousPart: () => audio.previousPart(),
  nextPart: () => audio.nextPart(),
});

/** How often the disk is measured while nothing about the downloads changes. */
const STORAGE_READ_MS = 30_000;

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
 * This computer's downloads for the profile signed in now: kept in the app's
 * data folder (src-tauri/src/downloads.rs), fetched and removed as the server's sync says
 * (`keepDownloadsInStep`), with video played in mpv and audio/books handled via web paths.
 */
export function desktopDownloads(invoke: Invoke, options: DesktopDownloadsOptions = {}): SavedDownloadsBinder {
  return async ({runtime, api, isCurrent, signal}) => {
    const {serverId, accountId, profileId} = runtime.scope, key = (e: Pick<Entry, 'downloadId' | 'itemId'>) => ({serverId, profileId, downloadId: e.downloadId, itemId: e.itemId});
    options.onViewerBound?.({serverId, profileId});
    const listeners = new Set<() => void>(), life = new AbortController(), all = AbortSignal.any([signal, life.signal]);
    const audioPlayer = new OfflineAudioController(invoke, options.createAudio);
    // A film opens in mpv's own window, which the person closes there; it only asks others to stop.
    const turns = joinPlaybackTurns(() => {});
    let snapshot: SavedDownloadsSnapshot = {available: true, phase: 'loading', items: []}, listing: Listing = {entries: [], playableUntilMs: 0};
    let storage: SavedDownloadsSnapshot['storage'], measured = '', measureAgainAt = 0, published = '';
    let currentRows: readonly SavedLocalDownload[] = [];
    let currentGroups: readonly SavedLocalDownloadGroup[] = [];
    const publish = () => { for (const listener of [...listeners]) listener(); };
    const media = api as HttpLocalApi & {mediaUrl(path: string): string};

    // Report metered network status so `unmeteredOnly` actively pauses/resumes downloads.
    const reportMetered = () => { void invoke('downloads_set_metered', {metered: isMeteredConnection()}).catch(() => {}); };
    reportMetered();
    const netConn = typeof navigator !== 'undefined'
      ? (navigator as {connection?: {addEventListener?: (t: string, f: () => void) => void; removeEventListener?: (t: string, f: () => void) => void}}).connection
      : undefined;
    netConn?.addEventListener?.('change', reportMetered);

    const fetchTitle = async (downloadId: string, itemId: string) => {
      const downloaded = await readDownloadedItem(media, downloadId, itemId, all);
      const bundle = downloadedBundle(downloadCopyId(downloadId, itemId), downloaded);
      const title = bundle.title;
      // Each file's place in the title, when its parts are the files that came.
      const parts = downloaded.item.versions?.find(version => version.id === downloaded.versionId)?.parts;
      const places = parts?.length === downloaded.files.length ? parts.map(part => part.offsetMs) : undefined;
      // Play starts where the person was when it was downloaded (then where the last play here left it).
      await invoke('downloads_fetch', {ask: {
        serverId, accountId, profileId, downloadId, itemId, quality: downloaded.quality, title,
        positionMs: Math.max(0, Math.floor(downloaded.item.state?.positionMs ?? 0)),
        artwork: downloadArtwork(title, downloaded.item.images ?? {}),
        // Subtitles that are files of their own; the ones inside the file come with it.
        subtitles: downloaded.subtitles.flatMap(sub => sub.url ? [{url: sub.url, format: sub.format, language: sub.language ?? ''}] : []),
        chapters: downloaded.chapters ?? [],
        markers: downloaded.markers ?? [],
        audio: downloaded.audio ?? [],
        lyrics: downloaded.lyrics ?? [],
        files: downloaded.files.map((file, index) => ({url: file.url, bytes: file.sizeBytes, container: file.container ?? '', sha256: file.sha256 ?? '',
          ...(typeof places?.[index] === 'number' ? {offsetMs: Math.max(0, Math.round(places[index]!))} : {})})),
      }});
    };
    const holdings: DownloadHoldings = {
      held: async () => listing.entries.map(e => ({downloadId: e.downloadId, itemId: e.itemId})),
      remove: title => invoke('downloads_change', {key: key(title), action: 'remove'}),
      fetch: title => fetchTitle(title.downloadId, title.itemId),
      renew: permission => invoke('downloads_permission', {serverId, profileId, untilMs: permission.receivedAt + permission.playableForMs}),
    };
    const effectiveNow = () => Math.max(Date.now(), listing.clockFloorMs ?? 0);
    const row = (e: Entry): SavedLocalDownload => {
      const bytes = e.files.reduce((sum, f) => sum + f.bytes, 0), bytesDone = e.files.reduce((sum, f) => sum + f.done, 0), id = downloadCopyId(e.downloadId, e.itemId);
      // The tile reads its picture again when the revision moves: once, when the picture is kept.
      // `held` indicates policy hold, NEVER user-paused: paused/interrupted downloads must stay resumable.
      return Object.freeze({id, revision: e.artwork ? 1 : 0, preparationId: id, itemId: e.itemId, quality: e.quality, title: e.title,
        state: e.state, held: false, bytes, bytesDone, percent: bytes ? 100 * bytesDone / bytes : null,
        offlineAccess: listing.playableUntilMs > effectiveNow() ? 'valid' : 'needsCheckIn', onServer: e.title.onServer});
    };
    const read = async () => {
      if (all.aborted) return;
      listing = await invoke<Listing>('downloads_list', {serverId, profileId});
      if (all.aborted) return;
      // The server is told once each title's whole file is here, so a copy it made can go.
      for (const e of listing.entries.filter(e => e.state === 'ready' && !e.received)) {
        if (all.aborted) return;
        await callServer(api, 'POST /v1/downloads/{id}/items/{itemId}/received', {id: e.downloadId, ids: {itemId: e.itemId}, signal: all})
          .then(() => invoke('downloads_change', {key: key(e), action: 'received'})).catch(() => {});
      }
      if (all.aborted) return;
      // The disk and what downloads take of it, other profiles' included.
      // Measured again when the titles changed, and now and then for what other programs did.
      const held = JSON.stringify([listing.folder, listing.entries.map(e => [e.downloadId, e.itemId, e.state])]);
      if (held !== measured || Date.now() >= measureAgainAt) {
        storage = await invoke<NonNullable<SavedDownloadsSnapshot['storage']>>('downloads_storage', {serverId, accountId, profileId}).catch(() => storage);
        if (all.aborted) return;
        measured = held; measureAgainAt = Date.now() + STORAGE_READ_MS;
      }
      const rows = listing.entries.map(row);
      const said = JSON.stringify([rows, storage, listing.rules, listing.rulesRevision, listing.folder]);
      if (said === published && snapshot.phase === 'ready') return;
      published = said;
      currentRows = Object.freeze(rows);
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
    const drainPlays = async () => {
      const plays = await invoke<readonly Play[]>('downloads_plays', {serverId, profileId});
      const sent: string[] = [];
      for (const play of plays) {
        const madeAgoMs = Math.min(maxEditAgeMs, Math.max(0, Date.now() - play.madeAtMs));
        try {
          const reply = await reportDownloadPlay(api, {
            itemId: play.itemId,
            playId: play.playId,
            positionMs: play.positionMs,
            playedMs: play.playedMs,
            madeAgoMs,
          }, all);
          const result = reply?.plays?.find(r => r.playId === play.playId && r.itemId === play.itemId);
          if (result?.error) {
            const permanent = result.error.code === 'not_found' || result.error.code === 'invalid_request';
            if (!permanent) continue; // Keep retryable errors queued for next pass.
            console.warn('[desktop-downloads] dropping refused offline play', play.playId, result.error.code, result.error.message);
          }
          sent.push(play.playId);
        } catch {
          // Network or server failure: keep queued for next sync pass.
        }
      }
      if (sent.length) await invoke('downloads_sent', {playIds: sent});
    };
    const step = async () => {
      if (all.aborted) return;
      reportMetered();
      await read();
      if (all.aborted) return;
      // Drain offline plays BEFORE downloads/sync so watched episodes immediately rotate keepNext
      // and trigger deleteWatched on the very first reconnect pass.
      await drainPlays();
      if (all.aborted) return;
      await keepDownloadsInStep(api, holdings, Date.now, all);
      if (all.aborted) return;
      // Reload listing after sync so titles removed by the server are never immediately re-fetched.
      listing = await invoke<Listing>('downloads_list', {serverId, profileId});
      if (all.aborted) return;
      // Titles waiting for room, and transient failures whose backoff elapsed, retry automatically with fresh addresses.
      const now = Date.now();
      for (const e of listing.entries.filter(e =>
        e.state === 'queued' || (e.state === 'failed' && typeof e.retryAfterMs === 'number' && e.retryAfterMs > 0 && now >= e.retryAfterMs))) {
        if (all.aborted) return;
        await fetchTitle(e.downloadId, e.itemId).catch(() => {});
      }
      await read();
    };
    // In step at once and every minute while bound (the server says what to fetch, remove and
    // keep playable); progress read once a second while Downloads is on the screen.
    const stepping = repeat(() => step().catch(() => { snapshot = Object.freeze({...snapshot, phase: 'error', error: 'read'}); publish(); }),
      {everyMs: 60_000, backoff: {baseMs: 60_000, maxMs: 60_000, jitter: 'none'}, signal: all});
    const wake = () => stepping.runNow();
    wakers.add(wake);
    const following = repeat(() => listeners.size && globalThis.document?.visibilityState !== 'hidden' ? read() : Promise.resolve(), {everyMs: 1000, immediate: false, backoff: {baseMs: 1000, maxMs: 10000, jitter: 'none'}, signal: all});

    /** Routes downloaded media by kind: video -> mpv, audio -> web audio player, books -> web reader / file opener. */
    const play = async (id: string) => {
      const {downloadId, itemId} = downloadCopyReference(id);
      // Read again, once the last play's place is kept: this one starts from it.
      await audioPlayer.flush(false);
      listing = await invoke<Listing>('downloads_list', {serverId, profileId});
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
      turns.take();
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
      localAudio: Object.freeze({subscribe: (listener: () => void) => audioPlayer.subscribe(listener), getSnapshot: () => audioPlayer.snapshot(), controls: audioControls(audioPlayer)}),
      getArtwork: async id => {
        const {downloadId, itemId} = downloadCopyReference(id);
        const bytes = await invoke<ArrayBuffer>('downloads_artwork', {key: {serverId, profileId, downloadId, itemId}}).catch(() => null);
        return bytes ? new Blob([bytes]) : null;
      },
      actionGroup: (selector, expectedRevision, action) => actionGroup(selector, expectedRevision, action),
      setRules: async (expectedRevision, value) => {
        const prev = listing.rules;
        const revision = await invoke<number>('downloads_set_rules', {expectedRevision, rules: value});
        if (!prev || prev.removeWatched !== value.removeWatched) {
          void callServer(api, 'PATCH /v1/preferences', {
            body: {scope: 'profile-device', deviceClass: 'web', values: {'downloads.deleteWatched': value.removeWatched}},
            signal: all,
          }).catch(() => { /* Outbox retains preference change while offline. */ });
        }
        reportMetered();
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
      dispose: () => {
        netConn?.removeEventListener?.('change', reportMetered);
        wakers.delete(wake);
        following.stop();
        stepping.stop();
        life.abort();
        turns.leave();
        audioPlayer.dispose();
        listeners.clear();
      },
    };
    return Object.freeze({localDownloads: port, saveReadyPreparation: () => step(), dispose: port.dispose});
  };
}

/**
 * The launch page's list when the server can't be reached (`shell/offline-downloads.ts`): the
 * downloads of the profile last signed in on this computer, the ones still playable offline.
 * Video plays in mpv; audio streams through the web audio/surface path; books open inside Portico's reader.
 */
export function offlineDownloads(
  invoke: Invoke,
  serverId: string,
  profileId: string,
  options: Readonly<{createAudio?: () => AudioElementLike; onRetire?: () => void}> = {},
): DesktopOfflineDownloadsPort {
  const listeners = new Set<() => void>();
  const publish = () => { for (const listener of [...listeners]) listener(); };
  let snapshot: Readonly<{phase: 'loading' | 'ready' | 'unavailable'; items: readonly DesktopOfflineDownloadRow[]}> = {phase: 'loading', items: []};
  let retired = false;
  const rows = new Map<string, Entry>();
  const audio = new OfflineAudioController(invoke, options.createAudio);
  const offAudio = audio.subscribe(publish);

  void invoke<Listing>('downloads_list', {serverId, profileId}).then(listing => {
    if (retired) return;
    const effectiveNow = Math.max(Date.now(), listing.clockFloorMs ?? 0);
    const playable = listing.playableUntilMs > effectiveNow;
    for (const e of listing.entries.filter(e => playable && e.state === 'ready')) rows.set(downloadCopyId(e.downloadId, e.itemId), e);
    snapshot = {
      phase: rows.size ? 'ready' : 'unavailable',
      items: [...rows].map(([id, e]) => Object.freeze({
        id,
        itemId: e.itemId,
        revision: e.artwork ? 1 : 0,
        quality: e.quality,
        bytes: e.files.reduce((sum, f) => sum + f.bytes, 0),
        title: e.title.title,
        artist: e.title.artist,
        kind: e.title.kind,
        onServer: e.title.onServer,
        ...(e.title.parentId ? {parentId: e.title.parentId} : {}),
        ...(e.title.parentTitle ? {parentTitle: e.title.parentTitle} : {}),
        ...(e.title.groupId ? {groupId: e.title.groupId} : {}),
        ...(e.title.groupNumber !== undefined ? {groupNumber: e.title.groupNumber} : {}),
        ...(e.title.number !== undefined ? {number: e.title.number} : {}),
        mediaKind: classifyDownloadMedia(e),
      })),
    };
    publish();
  }, () => { if (!retired) { snapshot = {phase: 'unavailable', items: []}; publish(); } });

  return Object.freeze({
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => snapshot,
    openFolder: () => invoke<void>('downloads_open_folder'),
    attachSurface: element => audio.attachSurface(element),
    playback: () => audio.snapshot(),
    getArtwork: async (id: string) => {
      const e = rows.get(id);
      if (!e || !e.artwork) return null;
      const bytes = await invoke<ArrayBuffer>('downloads_artwork', {key: {serverId, profileId, downloadId: e.downloadId, itemId: e.itemId}}).catch(() => null);
      return bytes ? new Blob([bytes]) : null;
    },
    openBook: async (id: string): Promise<DesktopOfflineBookHandle> => {
      const e = rows.get(id);
      if (!e) throw new Error('download_not_ready');
      const first = e.files[0];
      const format = first ? offlineBookFormatFromName(first.name) : undefined;
      if (!first || !format) throw new Error('book_format_unsupported');
      const key = {serverId, profileId, downloadId: e.downloadId, itemId: e.itemId};
      const playId = crypto.randomUUID();
      const startedAt = Date.now();
      return Object.freeze({
        id,
        itemId: e.itemId,
        title: e.title.title,
        ...(e.title.artist ? {author: e.title.artist} : {}),
        format,
        revision: first.sha256 || `${first.bytes}`,
        size: first.bytes,
        readRange: async (start: number, end: number) => {
          if (!Number.isFinite(start) || !Number.isFinite(end)) return new Uint8Array(0);
          const safeStart = Math.max(0, Math.floor(start));
          const safeEnd = Math.max(safeStart, Math.floor(end));
          const buf = await invoke<ArrayBuffer>('downloads_file_range', {key, index: 0, start: safeStart, end: safeEnd});
          return new Uint8Array(buf);
        },
        recordProgress: async (progression: number, ended: boolean) => {
          const safeProgression = Number.isFinite(progression) ? Math.max(0, Math.min(1, progression)) : 0;
          await invoke('downloads_record_play', {
            play: {
              serverId,
              profileId,
              itemId: e.itemId,
              playId,
              positionMs: Math.round(safeProgression * 10000),
              playedMs: Math.max(0, Date.now() - startedAt),
              madeAtMs: Date.now(),
            },
            ended,
          }).catch(() => {});
        },
      });
    },
    controls: audioControls(audio),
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
      const kept = rows.get(id);
      if (!kept) throw new Error('download_not_ready');
      // What was played since this list was read moved the title on; start from where it is now.
      await audio.flush(false);
      const now = await invoke<Listing>('downloads_list', {serverId, profileId}).catch(() => undefined);
      if (retired) return;
      const e = now?.entries.find(entry => entry.downloadId === kept.downloadId && entry.itemId === kept.itemId) ?? kept;
      rows.set(id, e);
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
