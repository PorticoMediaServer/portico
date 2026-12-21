/**
 * The server's HLS through Portico's patched hls.js (`third_party/hls.js`), with the same contract as
 * the Fire TV app's own reader (`apps/vega/src/bridge/hls.ts`), so the shared playback engine
 * (`apps/vega/src/bridge/playback.ts`) drives either without knowing which.
 *
 * hls.js places a title's segments on the element's clock at their playlist times, so a position
 * in the title is the element's time (no offset). A live channel's position is the broadcast moment
 * the playlist gives (`EXT-X-PROGRAM-DATE-TIME`), counted from the channel's origin.
 *
 * Every request passes the credential boundary as the Fire TV reader's do: it must stay on the
 * stream's origin, its grant is recorded before it is sent, and no response is accepted from an
 * address other than the one asked (a redirect elsewhere would carry the grant away).
 */
import Hls, {type ErrorData, type FragBufferedData, type FragLoadedData, type HlsConfig, type LoaderCallbacks, type LoaderConfiguration, type LoaderContext, type MediaPlaylist} from 'hls.js';
import {checkResponse, onCredentialExposure, originOf, requestCredentials} from '../../../vega/src/bridge/credential-boundary';
import {AudioRenditionUnavailable, SourceError, type AudioSelection, type AudioSelectionOwner, type Rendition} from '../../../vega/src/bridge/hls';
import type {VideoPlayer} from '../sdk/w3cmedia';

const FRESH_MS = 15000, MEASURED_BYTES = 65536;
const AHEAD_S = 30, BEHIND_S = 30, MAX_AHEAD_S = 60;
/** The bytes kept ahead of playback; a television's media source refuses far less than a desktop's. */
const BUFFER_BYTES = 96 * 1024 * 1024;

type DefaultLoader = new (config: HlsConfig) => {load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void};

/** A loader that keeps each request inside the stream's origin and checks every answer. */
function boundedLoader(origin: string, refuse: (error: SourceError) => void): DefaultLoader {
  const Base = Hls.DefaultConfig.loader as unknown as DefaultLoader;
  return class BoundedLoader extends Base {
    load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      try {
        if (originOf(context.url) !== origin) throw new Error('Media origin changed.');
        requestCredentials(context.url, {}, null);
      } catch {
        refuse(new SourceError(false, 'invalid media origin'));
        return;
      }
      const answered = (networkDetails: unknown, fallback: string): string => (networkDetails as {responseURL?: string} | null)?.responseURL || fallback;
      super.load(context, config, {
        ...callbacks,
        onSuccess: (response, stats, loaded, networkDetails) => {
          const status = (networkDetails as {status?: number} | null)?.status ?? response.code ?? 200;
          try { checkResponse(context.url, answered(networkDetails, response.url), status, true); } catch {
            refuse(new SourceError(false, 'media redirect'));
            return;
          }
          callbacks.onSuccess(response, stats, loaded, networkDetails);
        },
        onError: (error, failed, networkDetails, stats) => {
          // An error page from somewhere else still means the grant went there.
          try { checkResponse(context.url, answered(networkDetails, context.url), error.code || 0, true); } catch { /* reported below or by exposure */ }
          callbacks.onError(error, failed, networkDetails, stats);
        },
      });
    }
  };
}

type Sample = {bytes: number; ms: number; at: number};
type AudioRequest = {index: number; owner: AudioSelectionOwner; settle(error?: Error): void; switched: boolean};

export class HlsJsSource {
  private readonly hls: Hls;
  private readonly element: HTMLVideoElement;
  private closed = false;
  private picture = false;
  private begin = NaN;
  private samples: Sample[] = [];
  private audioRequest?: AudioRequest;
  private readonly stopExposure: () => void;

  constructor(player: VideoPlayer, private readonly url: string, private readonly failed: (error: SourceError) => void, private readonly originMs?: number, private readonly now: () => number = Date.now) {
    this.element = player.element;
    const refuse = (error: SourceError) => { if (!this.closed) { this.close(); this.failed(error); } };
    this.hls = new Hls({
      debug: false,
      enableWorker: true,
      lowLatencyMode: false,
      autoStartLoad: false,
      capLevelToPlayerSize: false,
      maxBufferLength: AHEAD_S,
      maxMaxBufferLength: MAX_AHEAD_S,
      maxBufferSize: BUFFER_BYTES,
      backBufferLength: BEHIND_S,
      loader: boundedLoader(originOf(url), refuse) as unknown as HlsConfig['loader'],
      xhrSetup: (xhr: XMLHttpRequest) => { xhr.withCredentials = false; },
    });
    this.stopExposure = onCredentialExposure(({origin, origins = [origin]}) => {
      if (origins.includes(originOf(this.url))) refuse(new SourceError(false, 'media credential exposed'));
    });
    this.hls.on(Hls.Events.BUFFER_CODECS, (_event, data) => { if (data.video) this.picture = true; });
    this.hls.on(Hls.Events.FRAG_LOADED, (_event, data) => this.measure(data));
    this.hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => this.buffered(data));
    this.hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => { if (this.audioRequest?.index === data.id) this.audioRequest.switched = true; });
    this.hls.on(Hls.Events.ERROR, (_event, data) => this.error(data, refuse));
  }

  private get live(): boolean { return this.originMs !== undefined; }

  /** Opens the stream filled from `position` and settles once its first media is in the buffer. */
  open(position: number): Promise<void> {
    // A failure is reported through `failed`, never as a rejection nobody waits for.
    return new Promise<void>(resolve => {
      if (this.closed) return;
      const first = () => {
        this.hls.off(Hls.Events.FRAG_BUFFERED, first);
        if (this.live) this.begin = this.elementTimeAt(this.originMs! + position * 1000);
        resolve();
      };
      this.hls.on(Hls.Events.FRAG_BUFFERED, first);
      this.hls.once(Hls.Events.MANIFEST_PARSED, () => {
        if (this.closed) return;
        // A title loads from where playback will begin; a channel joins where the server said.
        this.hls.startLoad(this.live ? -1 : Math.max(0, position));
      });
      this.hls.attachMedia(this.element);
      this.hls.loadSource(this.url);
    });
  }

  /** A channel's moment of broadcast on the element's clock, or NaN while no segment covers it. */
  private elementTimeAt(dateMs: number): number {
    const fragments = this.hls.levels[this.hls.currentLevel >= 0 ? this.hls.currentLevel : 0]?.details?.fragments ?? [];
    for (const fragment of fragments) {
      const date = fragment.programDateTime;
      if (typeof date !== 'number' || !Number.isFinite(date)) continue;
      if (dateMs >= date && dateMs < date + fragment.duration * 1000) return fragment.start + (dateMs - date) / 1000;
    }
    return NaN;
  }

  elementTime(position: number): number { return this.live ? this.elementTimeAt(this.originMs! + position * 1000) : position; }

  position(): number {
    if (!this.live) return Math.max(0, Number(this.element.currentTime) || 0);
    const date = this.hls.playingDate?.getTime();
    return typeof date === 'number' && Number.isFinite(date) ? (date - this.originMs!) / 1000 : NaN;
  }

  beginning(): number { return this.begin; }

  /** The element's time for `position`. hls.js follows the element there itself. */
  seek(position: number, _immediate = false): number | Promise<number> {
    if (!this.live) return Math.max(0, position);
    const at = this.elementTimeAt(this.originMs! + position * 1000);
    if (Number.isFinite(at)) return at;
    // Outside the window held in the playlist: the nearest end of it.
    const fragments = this.hls.levels[Math.max(0, this.hls.currentLevel)]?.details?.fragments ?? [];
    const first = fragments[0], last = fragments[fragments.length - 1];
    if (!first || !last || typeof first.programDateTime !== 'number') return NaN;
    return this.originMs! + position * 1000 < first.programDateTime ? first.start : last.start + last.duration;
  }

  cancelPendingSeek(_position?: number): void {}
  settled(): void {}

  hasPicture(): boolean { return this.picture || this.hls.levels.some(level => !!level.videoCodec); }

  audio(): readonly Rendition[] {
    return (this.hls.audioTracks ?? []).map((track: MediaPlaylist) => ({
      name: track.name ?? '', language: track.lang ?? '', url: track.url ?? '', isDefault: track.default === true,
      ...(track.audioCodec ? {codecs: track.audioCodec.split(',')} : {}),
    }));
  }

  audioIndex(): number { return this.closed || this.audioRequest ? -1 : this.hls.audioTrack; }

  /** Switches to a named audio rendition: settled once its media is in the buffer. */
  selectAudio(index: number, owner: AudioSelectionOwner): AudioSelection {
    this.audioRequest?.settle(new SourceError(false, 'superseded'));
    let settle!: (error?: Error) => void;
    const done = new Promise<void>((resolve, reject) => { settle = error => (error ? reject(error) : resolve()); });
    const request: AudioRequest = {index, owner, switched: false, settle: error => { if (this.audioRequest === request) this.audioRequest = undefined; settle(error); }};
    if (this.closed || !this.hls.audioTracks?.[index]) { request.settle(new SourceError(false, 'no such audio rendition')); return Object.freeze({done, cancel: () => {}}); }
    if (this.hls.audioTrack === index) { request.settle(); return Object.freeze({done, cancel: () => {}}); }
    this.audioRequest = request;
    owner.willMutate();
    this.hls.audioTrack = index;
    return Object.freeze({done, cancel: () => { if (this.audioRequest === request) request.settle(new SourceError(false, 'superseded')); }});
  }

  throughputKbps(): number | undefined {
    const now = this.now();
    this.samples = this.samples.filter(sample => now - sample.at <= FRESH_MS);
    const bytes = this.samples.reduce((sum, sample) => sum + sample.bytes, 0), ms = this.samples.reduce((sum, sample) => sum + sample.ms, 0);
    if (!bytes || !ms) return undefined;
    return Math.max(1, Math.min(1000000, Math.round((bytes * 8) / ms)));
  }

  bufferedSeconds(): number {
    const now = Number(this.element.currentTime);
    const ranges = this.element.buffered;
    for (let index = 0; index < ranges.length; index++) {
      if (ranges.start(index) <= now + 0.05 && ranges.end(index) > now) return Math.max(0, ranges.end(index) - now);
    }
    return 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopExposure();
    this.audioRequest?.settle(new SourceError(false, 'closed'));
    try { this.hls.destroy(); } catch { /* already gone */ }
  }

  private measure(data: FragLoadedData): void {
    const loading = data.frag.stats.loading;
    const bytes = data.frag.stats.loaded;
    // Only a download long enough to say something about the connection is a sample.
    if (bytes < MEASURED_BYTES || !(loading.end > loading.first)) return;
    this.samples.push({bytes, ms: loading.end - loading.first, at: this.now()});
  }

  private buffered(data: FragBufferedData): void {
    const request = this.audioRequest;
    if (!request?.switched || (data.frag.type !== 'audio' && data.frag.type !== 'main')) return;
    if (!request.owner.current()) { request.settle(new SourceError(false, 'superseded')); return; }
    request.settle();
  }

  private error(data: ErrorData, refuse: (error: SourceError) => void): void {
    const status = data.response?.code ?? 0;
    if (this.audioRequest && (data.details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR || data.details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT)) {
      this.audioRequest.settle(status === 422 ? new AudioRenditionUnavailable(false, 'audio rendition unavailable', status) : new SourceError(true, data.details, status));
      return;
    }
    if (!data.fatal || this.closed) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      refuse(new SourceError(!(status >= 400 && status < 500), data.details, status >= 400 && status < 600 ? status : 0));
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      const unsupported = data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR || data.details === Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR || data.details === Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR;
      refuse(new SourceError(false, data.details, 0, unsupported ? 'unsupported' : 'decode'));
    } else {
      refuse(new SourceError(false, data.details));
    }
  }
}
