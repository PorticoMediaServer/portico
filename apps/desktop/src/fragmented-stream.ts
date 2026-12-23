import {readSubtitleFile} from '../../../packages/client-core/src/subtitle-originals.ts';

/** One picture or sound track of a fragmented MP4 stream, as `mpv_load` takes it
 * (src-tauri/src/mpv.rs `FragmentedTrack`): its header file, then its parts and their seconds. */
export type FragmentedTrack = Readonly<{init: string; segments: readonly (readonly [url: string, seconds: number])[]}>;

export type ReadText = (url: string, signal: AbortSignal) => Promise<string | undefined>;

/** Far beyond the list of a day-long title's parts. */
const PLAYLIST_BYTES = 8 * 1024 * 1024;

/** A playlist is read as the server's other small files are: whole, without cookies, by the grant in its address. */
export const readText: ReadText = async (url, signal) =>
  new TextDecoder().decode((await readSubtitleFile(fetch, url, PLAYLIST_BYTES, signal)).bytes);

/** An `NAME=value` or `NAME="value"` attribute of a playlist tag. */
function attribute(line: string, name: string): string | undefined {
  const found = new RegExp(`[:,]${name}=(?:"([^"]*)"|([^,]*))`).exec(line);
  return found?.[1] ?? found?.[2];
}

const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);

/** The parts a finished fragmented MP4 playlist lists, or nothing when it is any other kind. */
function trackOf(url: string, text: string): FragmentedTrack | undefined {
  const all = lines(text);
  const maps = all.filter(line => line.startsWith('#EXT-X-MAP:'));
  if (maps.length !== 1 || !all.includes('#EXT-X-ENDLIST')) return undefined;
  if (all.some(line => /^#EXT-X-(BYTERANGE|DISCONTINUITY|GAP|KEY)\b/.test(line)) || attribute(maps[0], 'BYTERANGE')) return undefined;
  const init = attribute(maps[0], 'URI');
  if (!init) return undefined;
  const segments: [string, number][] = [];
  let seconds = 0;
  for (const line of all) {
    if (line.startsWith('#EXTINF:')) seconds = Number.parseFloat(line.slice(8));
    else if (!line.startsWith('#')) {
      if (!(seconds > 0)) return undefined;
      segments.push([new URL(line, url).href, seconds]);
      seconds = 0;
    }
  }
  return segments.length ? {init: new URL(init, url).href, segments} : undefined;
}

/**
 * The tracks of a repackaged stream whose parts are fragmented MP4, picture first and the sound
 * the server chose next; nothing for every other stream, which mpv opens by its address.
 *
 * mpv reads HLS with FFmpeg, and FFmpeg releases still in use (6.1 among them) lose their place in
 * the MP4 after any seek: a stream opened partway through, or moved within, plays on with no
 * picture. mpv's own part loader has no such fault, and needs the parts by name.
 */
export async function fragmentedTracks(url: string, read: ReadText, signal: AbortSignal): Promise<readonly FragmentedTrack[] | undefined> {
  try {
    const text = await read(url, signal);
    if (text === undefined) return undefined;
    const all = lines(text);
    const variant = all.findIndex(line => line.startsWith('#EXT-X-STREAM-INF:'));
    if (variant < 0) {
      const track = trackOf(url, text);
      return track && [track];
    }
    const picture = all.slice(variant + 1).find(line => !line.startsWith('#'));
    if (!picture) return undefined;
    const group = attribute(all[variant], 'AUDIO');
    const sounds = all.filter(line => line.startsWith('#EXT-X-MEDIA:') && attribute(line, 'TYPE') === 'AUDIO' && attribute(line, 'GROUP-ID') === group && attribute(line, 'URI'));
    // mpv plays the first sound it is given unless told otherwise.
    const chosen = sounds.findIndex(line => attribute(line, 'DEFAULT') === 'YES');
    if (chosen > 0) sounds.unshift(...sounds.splice(chosen, 1));
    const addresses = [picture, ...sounds.map(line => attribute(line, 'URI')!)].map(address => new URL(address, url).href);
    const tracks = await Promise.all(addresses.map(async address => {
      const playlist = await read(address, signal);
      return playlist === undefined ? undefined : trackOf(address, playlist);
    }));
    return tracks.every(track => track !== undefined) ? tracks : undefined;
  } catch {
    // mpv opens the address itself and says what is wrong with it.
    return undefined;
  }
}
