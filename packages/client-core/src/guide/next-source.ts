/**
 * The guide's data on the new server (`GET /v1/live/channels` and `GET /v1/live/guide`), behind the
 * same `GuideDataSource` the guide screens already read. The new server pages channels by cursor and
 * answers the guide for a stretch of time across a run of channels in the same order; this reads those
 * pages in order and keeps what it has read for the view, so scrolling back reads nothing again.
 */
import type {LiveChannel, LiveProgramme} from '../../../contracts/src/next/api.ts';
import type {GuideChannel} from '../channel-guide.ts';
import {channelSources, readChannels, readGuide, readOnNow, type ChannelChoice} from '../live-tv.ts';
import type {GuideSourceSummaries, GuideSourceSummary} from './directory.ts';
import type {ServerRequester} from '../query/server-api.ts';
import type {ChannelPage, GuideChannelRow, GuideDataSource, GuideProgram} from './types.ts';

const liveRows = new WeakSet<GuideChannelRow>();
export function nextChannelRow(channel: LiveChannel): GuideChannelRow {
  const row: GuideChannelRow = Object.freeze({id: channel.id, kind: channel.kind === 'library' ? 'library' : 'live', number: channel.number, name: channel.name, group: channel.group ?? '',
    ...(channel.logo ? {logoUrl: channel.logo} : {}), favorite: channel.favorite, tuneAvailable: true, recordAvailable: channel.canRecord === true, guide: 'full', native: channel});
  liveRows.add(row);
  return row;
}
/** The new server's channel behind a row made here; none for a row of the old guide. */
export function liveChannel(row: GuideChannelRow): LiveChannel | undefined {
  return liveRows.has(row) ? row.native as LiveChannel : undefined;
}

/**
 * The rebuilt server names a channel by its id alone. The player's channel identity also carries the source and guide
 * generation the old guide had; a new-server channel gives them fixed values (a Library Channel names itself as its source),
 * the same in every reference and fence.
 * They are never shown.
 */
export const NEXT_CHANNEL_SOURCE = 'server', NEXT_CHANNEL_GENERATION = '1';
/** A new-server row as the channel the player starts from the guide; none for a row of the old guide. */
export function liveGuideChannel(row: GuideChannelRow): GuideChannel | undefined {
  const channel = liveChannel(row);
  if (!channel) return undefined;
  // A Library Channel is its own source (the player's identity allows no other); a live source's channel takes the stand-in.
  const library = channel.kind === 'library';
  return Object.freeze({id: channel.id, sourceId: library ? channel.id : NEXT_CHANNEL_SOURCE, provenance: library ? 'library-channel' : 'live-source', name: channel.name,
    number: channel.number, group: channel.group ?? '', generation: NEXT_CHANNEL_GENERATION, ...(channel.logo ? {logoPath: channel.logo} : {}), programmes: [],
    tuneAvailable: true, recordAvailable: channel.canRecord === true, tuneUnavailableReason: '', recordUnavailableReason: '', guide: 'full',
    favorite: channel.favorite, hidden: channel.hidden, preferenceRevision: 0}) as GuideChannel;
}
export function nextProgram(channelId: string, programme: LiveProgramme): GuideProgram {
  return Object.freeze({id: programme.id, channelId, title: programme.title ?? '', start: Date.parse(programme.startsAt), end: Date.parse(programme.endsAt),
    ...(programme.episodeTitle ? {subtitle: programme.episodeTitle} : {}),
    ...(programme.season !== undefined || programme.episode !== undefined ? {episode: {season: programme.season, number: programme.episode}} : {}),
    ...(programme.rating ? {rating: programme.rating} : {}), ...(programme.summary ? {description: programme.summary} : {}), native: programme});
}

type Walk<T> = {items: T[]; cursor?: string; done: boolean; reading?: Promise<void>};
/** The most guide pages read for one stretch of time on a legacy server without channelIds/around. */
const GUIDE_PAGES = 40;
/** Direct channelIds batch size supported by GET /v1/live/guide. */
const GUIDE_CHANNEL_BATCH = 50;
/** Bounded cache limits so scrolling a 15,000-channel playlist never leaks unbounded RAM. */
const MAX_CACHED_CHANNEL_PAGES = 10;
const MAX_CACHED_WINDOWS = 6;
const MAX_ENTRIES_PER_WINDOW = 400;

type ChannelChunkMeta = {start: number; count: number; cursor: string | undefined; nextCursor: string | undefined};
type WindowCache = {
  byChannel: Map<string, GuideProgram[]>;
  cursor?: string;
  done: boolean;
  reading?: Promise<void>;
  serverIgnoresChannelIds?: boolean;
};

export function nextGuideSource(api: ServerRequester, choice: ChannelChoice = {}): GuideDataSource {
  let chunks: ChannelChunkMeta[] = [];
  let cachedChunks = new Map<number, GuideChannelRow[]>();
  let fetchedTotal = 0;
  let channelsDone = false;
  let channelsCursor: string | undefined;
  let channelTotal: number | undefined;
  let readingChannels: Promise<void> | undefined;
  let windows = new Map<string, WindowCache>();

  const touchChunk = (index: number, rows: GuideChannelRow[]) => {
    cachedChunks.delete(index);
    cachedChunks.set(index, rows);
    while (cachedChunks.size > MAX_CACHED_CHANNEL_PAGES) {
      const oldest = cachedChunks.keys().next().value;
      if (oldest === undefined) break;
      cachedChunks.delete(oldest);
    }
  };

  const loadNextChannelChunk = (signal: AbortSignal): Promise<void> => {
    readingChannels ??= (async () => {
      const cursor = channelsCursor;
      const page = await readChannels(api, choice, cursor, signal);
      // Sources summarize the same hidden-channel choice on the first page. The native guide
      // needs this exact count before it has scrolled through every cursor page.
      if (Array.isArray((page as {sources?: unknown}).sources) && !(choice.favorites && choice.group)) {
        const sources = channelSources(page).filter(source => !choice.source || source.id === choice.source);
        channelTotal = sources.reduce((total, source) => total + (choice.group
          ? source.groups.find(group => group.name === choice.group)?.count ?? 0 : choice.favorites ? source.favorites : source.channels), 0);
      }
      const rows = page.items.map(nextChannelRow);
      const idx = chunks.length;
      chunks.push({start: fetchedTotal, count: rows.length, cursor, nextCursor: page.nextCursor});
      fetchedTotal += rows.length;
      channelsCursor = page.nextCursor;
      channelsDone = !page.nextCursor;
      touchChunk(idx, rows);
    })().finally(() => {readingChannels = undefined;});
    return readingChannels;
  };

  const ensureChunkLoaded = async (idx: number, signal: AbortSignal): Promise<GuideChannelRow[]> => {
    const hit = cachedChunks.get(idx);
    if (hit) {
      touchChunk(idx, hit);
      return hit;
    }
    const meta = chunks[idx]!;
    const page = await readChannels(api, choice, meta.cursor, signal);
    const rows = page.items.map(nextChannelRow);
    touchChunk(idx, rows);
    return rows;
  };

  const getWindow = (key: string): WindowCache => {
    let win = windows.get(key);
    if (win) {
      windows.delete(key);
      windows.set(key, win);
      return win;
    }
    win = {byChannel: new Map(), done: false};
    windows.set(key, win);
    while (windows.size > MAX_CACHED_WINDOWS) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
    return win;
  };

  const storeWindowRow = (win: WindowCache, id: string, programs: GuideProgram[]) => {
    win.byChannel.delete(id);
    win.byChannel.set(id, programs);
    while (win.byChannel.size > MAX_ENTRIES_PER_WINDOW) {
      const oldest = win.byChannel.keys().next().value;
      if (oldest === undefined) break;
      win.byChannel.delete(oldest);
    }
  };

  return {
    reset() {
      chunks = []; cachedChunks = new Map(); fetchedTotal = 0;
      channelsDone = false; channelsCursor = undefined; channelTotal = undefined; readingChannels = undefined;
      windows = new Map();
    },
    async channels(from: number, limit: number, signal: AbortSignal): Promise<ChannelPage> {
      const wantEnd = from + limit;
      while (fetchedTotal < wantEnd && !channelsDone) {
        await loadNextChannelChunk(signal);
      }
      const items: GuideChannelRow[] = [];
      for (let idx = 0; idx < chunks.length && items.length < limit; idx++) {
        const meta = chunks[idx]!;
        const chunkEnd = meta.start + meta.count;
        if (chunkEnd <= from) continue;
        if (meta.start >= wantEnd) break;
        const rows = await ensureChunkLoaded(idx, signal);
        const sliceStart = Math.max(0, from - meta.start);
        const sliceEnd = Math.min(rows.length, wantEnd - meta.start);
        for (let i = sliceStart; i < sliceEnd; i++) items.push(rows[i]!);
      }
      // Without source summaries, keep the existing continuation hint until the last page.
      return {items, total: channelsDone ? fetchedTotal : channelTotal ?? fetchedTotal + 1};
    },
    async programs(channelIds: readonly string[], start: number, end: number, signal: AbortSignal) {
      const key = `${start}:${end}`;
      const win = getWindow(key);
      const missing = () => channelIds.filter(id => !win.byChannel.has(id));
      let need = missing();
      if (need.length > 0 && !win.serverIgnoresChannelIds) {
        for (let i = 0; i < need.length; i += GUIDE_CHANNEL_BATCH) {
          const batch = need.slice(i, i + GUIDE_CHANNEL_BATCH);
          const wanted = new Set(batch);
          const page = await readGuide(api, {from: new Date(start), to: new Date(end)}, {...choice, channelIds: batch, limit: batch.length}, undefined, signal);
          for (const row of page.items) {
            storeWindowRow(win, row.channel.id, row.programmes.map(programme => nextProgram(row.channel.id, programme)));
          }
          // If the server returned a cursor or rows outside the requested batch, it is an older
          // server that ignores channelIds; continue with bounded cursor/around fallback.
          const returnedUnrequested = page.items.some(row => !wanted.has(row.channel.id));
          if (page.nextCursor || returnedUnrequested) {
            win.serverIgnoresChannelIds = true;
            win.cursor = page.nextCursor;
            win.done = !page.nextCursor;
            break;
          }
          for (const id of batch) {
            if (!win.byChannel.has(id)) storeWindowRow(win, id, []);
          }
        }
      }
      // Backward-compatible fallback for older servers that ignore channelIds.
      if (win.serverIgnoresChannelIds) {
        for (let pages = 0; missing().length > 0 && !win.done && pages < GUIDE_PAGES; pages++) {
          win.reading ??= readGuide(api, {from: new Date(start), to: new Date(end)}, choice, win.cursor, signal).then(page => {
            for (const row of page.items) {
              storeWindowRow(win, row.channel.id, row.programmes.map(programme => nextProgram(row.channel.id, programme)));
            }
            win.cursor = page.nextCursor;
            win.done = !page.nextCursor;
          }).finally(() => {win.reading = undefined;});
          await win.reading;
        }
        // If channels remain missing past GUIDE_PAGES on an older server, query around each missing batch.
        const stillMissing = new Set(missing());
        while (stillMissing.size > 0) {
          const anchor = stillMissing.values().next().value!;
          stillMissing.delete(anchor);
          const page = await readGuide(api, {from: new Date(start), to: new Date(end)}, {...choice, around: anchor}, undefined, signal);
          let matched = false;
          for (const row of page.items) {
            storeWindowRow(win, row.channel.id, row.programmes.map(programme => nextProgram(row.channel.id, programme)));
            stillMissing.delete(row.channel.id);
            if (row.channel.id === anchor) matched = true;
          }
          if (!matched) break;
        }
      }
      return Object.freeze(Object.fromEntries(channelIds.map(id => [id, win.byChannel.get(id) ?? []])));
    },
  };
}

/**
 * On now from the new server (`GET /v1/live/now`): favourites first, then by number, each channel with what is on and what
 * is next. The same data source the On now row already reads; a block of time answers the programmes on now and next that
 * overlap it.
 */
export function nextOnNowSource(api: ServerRequester): GuideDataSource {
  let walk: Walk<[GuideChannelRow, GuideProgram[]]> = {items: [], done: false};
  const read = (signal: AbortSignal) => {
    walk.reading ??= readOnNow(api, walk.cursor, signal).then(page => {
      walk.items.push(...page.items.map(row => [nextChannelRow(row.channel), [row.now, row.next].flatMap(programme => programme ? [nextProgram(row.channel.id, programme)] : [])] as [GuideChannelRow, GuideProgram[]]));
      walk.cursor = page.nextCursor; walk.done = !page.nextCursor;
    }).finally(() => {walk.reading = undefined;});
    return walk.reading;
  };
  return {
    reset() { walk = {items: [], done: false}; },
    async channels(from: number, limit: number, signal: AbortSignal): Promise<ChannelPage> {
      while (walk.items.length < from + limit && !walk.done) await read(signal);
      return {items: walk.items.slice(from, from + limit).map(([row]) => row), total: walk.done ? walk.items.length : walk.items.length + 1};
    },
    async programs(channelIds: readonly string[], start: number, end: number) {
      const byChannel = new Map(walk.items.map(([row, programmes]) => [row.id, programmes]));
      return Object.freeze(Object.fromEntries(channelIds.map(id => [id, (byChannel.get(id) ?? []).filter(programme => programme.end > start && programme.start < end)])));
    },
  };
}

/**
 * One channel by its id, for a link that names it, with what is on it now: read from the guide around it for this minute, or
 * found by paging the guide when the server has no `around`.
 */
export async function findChannel(api: ServerRequester, id: string, now = Date.now(), signal?: AbortSignal): Promise<Readonly<{row: GuideChannelRow; now?: GuideProgram}> | undefined> {
  const window = {from: new Date(now), to: new Date(now + 60_000)};
  let cursor: string | undefined;
  for (let page = 0; page < 40; page++) {
    let answer;
    try { answer = await readGuide(api, window, page === 0 ? {around: id, hidden: true} : {hidden: true}, cursor, signal); }
    // A channel the profile may not see, or one that does not exist, is not found: nothing to show, never an error.
    catch (error) { if ((error as {status?: number} | null)?.status === 404) return undefined; throw error; }
    const match = answer.items.find(row => row.channel.id === id);
    if (match) {
      const on = match.programmes.find(programme => Date.parse(programme.startsAt) <= now && now < Date.parse(programme.endsAt));
      return {row: nextChannelRow(match.channel), ...(on ? {now: nextProgram(id, on)} : {})};
    }
    // A server without `around` answers from the start: page through the guide from there.
    cursor = answer.nextCursor;
    if (!cursor) return undefined;
  }
  return undefined;
}

/**
 * The channels around one, with what is on each now: the player's channel up and down and its mini guide. One read of the
 * guide around the channel (`around=`); a server without it answers from the start, and then only the channel itself is
 * found (by paging, as `findChannel` does).
 */
export async function channelsAround(api: ServerRequester, id: string, now = Date.now(), signal?: AbortSignal): Promise<Readonly<{rows: readonly GuideChannelRow[]; now: ReadonlyMap<string, GuideProgram>}> | undefined> {
  const window = {from: new Date(now), to: new Date(now + 60_000)};
  let answer;
  try { answer = await readGuide(api, window, {around: id}, undefined, signal); }
  catch (error) { if ((error as {status?: number} | null)?.status === 404) return undefined; throw error; }
  const on = (row: {channel: LiveChannel; programmes: readonly LiveProgramme[]}) => row.programmes.find(programme => Date.parse(programme.startsAt) <= now && now < Date.parse(programme.endsAt));
  if (answer.items.some(row => row.channel.id === id)) {
    const rows = answer.items.map(row => nextChannelRow(row.channel));
    return {rows, now: new Map(answer.items.flatMap(row => {const programme = on(row);return programme ? [[row.channel.id, nextProgram(row.channel.id, programme)] as const] : [];}))};
  }
  const found = await findChannel(api, id, now, signal);
  return found ? {rows: [found.row], now: new Map(found.now ? [[id, found.now]] : [])} : undefined;
}

/**
 * The guide's sources and groups to filter by, from the first page of channels, in the shape the Live page's filters read. A
 * server without the follow-up sends none: the page then offers All and Favorites, and the guide's reach is its own default.
 */
export async function nextGuideSummaries(api: ServerRequester, signal?: AbortSignal): Promise<GuideSourceSummaries> {
  return readNextGuideSummaries(api, false, signal);
}
/** Show hidden includes only this profile's hidden channels; the server always excludes
 * channels hidden by the owner, paused sources and sources the viewer may not watch. */
export async function readNextGuideSummaries(api: ServerRequester, includeHidden: boolean, signal?: AbortSignal): Promise<GuideSourceSummaries> {
  const page = await readChannels(api, {hidden: includeHidden}, undefined, signal);
  const sources = channelSources(page).map((source, position): GuideSourceSummary => ({id: source.id, name: source.name, generation: '', publishedAt: '',
    availableStart: source.guideFrom ?? '', availableEnd: source.guideThrough ?? '', provenance: source.kind === 'library' ? 'library-channel' : 'live-source',
    refreshState: source.outOfDate ? 'stale' : 'ready', position, recordAvailable: source.kind !== 'library', guideDays: 0, channelCount: source.channels,
    favoriteCount: Math.min(source.favorites, source.channels), groups: source.groups.map(group => group.name), groupCounts: source.groups, unavailableReasons: {}}));
  return Object.freeze({viewerFence: '', revision: '', sources: Object.freeze(sources)});
}
