import type {AuthRecovery, HttpLocalApi} from '@core/index.ts';
import {ambientArtworkSource, type AmbientArtworkIdentity, type ArtworkRequestOptions} from '@core/artwork/index.ts';
import {artworkFailure, foregroundArtwork, memberProfileAvatarArtwork, trickplayTileArtwork,
  readAuthenticatedArtworkBytes, memberProfileAvatarArtworkSource} from '@core/artwork/media-sources.ts';
import {createArtworkRuntime, type ArtworkLoadRequest} from '../kit/artwork/source';
import type {ArtworkImage} from '../kit/artwork/types';
import type {ProfileAvatar} from '@core/identity-restrictions.ts';
import {trickplayTileUrl, type TrickplaySet} from '@core/trickplay.ts';

export {artworkFailure, foregroundArtwork, memberProfileAvatarArtwork, trickplayTileArtwork};

/** Cap DPR at 2 so 3x/4x mobile screens decode crisp Retina art without oversized bitmap allocations. */
export function artworkDpr(): number {
  const raw = typeof globalThis.devicePixelRatio === 'number' && Number.isFinite(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
  return Math.min(Math.max(1, raw), 2);
}

/** Bounded physical backdrop width for hero stages so mobile and Retina displays never decode 4K images unnecessarily. */
export function heroBackdropPixels(width: number, platform: string, sizeClass?: string): number {
  const cap = platform === 'desktop' ? 1920 : sizeClass === 'medium' ? 1280 : 960;
  const floor = platform === 'desktop' ? 960 : 360;
  return Math.min(cap, Math.round(Math.max(width, floor) * artworkDpr()));
}

export type ForegroundArtworkOptions = Omit<ArtworkRequestOptions, 'signal'> & Readonly<{tier?: 'small' | 'large'}>;

/** Real credentials go through the selected route transport, never an img URL or localStorage. */
export function authenticatedArtwork(options: {
  api: Pick<HttpLocalApi, 'baseUrl' | 'routeFetch'>;
  auth: AuthRecovery;
  currentToken: () => string;
  identity: AmbientArtworkIdentity;
  isCurrent: () => boolean;
}) {
  const {api, auth, identity, isCurrent} = options;
  const runtime = createArtworkRuntime({
    scopeKey: JSON.stringify([identity.serverId, identity.viewerId, identity.authorityKey]),
    classify: artworkFailure,
    load: async (request: ArtworkLoadRequest, signal: AbortSignal): Promise<ArtworkImage> => {
      const blob = await readAuthenticatedArtworkBytes({api, auth, identity, isCurrent, currentToken: () => options.currentToken()}, request, signal);
      let width: number | undefined, height: number | undefined;
      // Only ambient washes (<= 64px bound) and trickplay sprite sheets (tile dimensions) need eager
      // createImageBitmap inspection; normal foreground images decode once directly in <img>.
      if (request.kind === 'ambient' || request.url.includes('/scrub-previews')) {
        try {
          const image = await createImageBitmap(blob);
          width = image.width; height = image.height; image.close();
        } catch { throw Object.assign(new Error('Artwork could not be decoded.'), {status: 422}); }
        if (request.kind === 'ambient' && Math.max(width, height) > 64) throw Object.assign(new Error('Ambient artwork exceeds its dimensions.'), {status: 422});
      }
      signal.throwIfAborted();
      if (!isCurrent()) throw Object.assign(new Error('Artwork authority changed.'), {status: 403});
      return {src: URL.createObjectURL(blob), bytes: blob.size, ...(width !== undefined && height !== undefined ? {width, height} : {})};
    },
    release: image => URL.revokeObjectURL(image.src),
  });
  return {
    ...runtime,
    foreground(url: string | undefined, pixels: number, aspect: number, request?: ForegroundArtworkOptions) {
      const selected = foregroundArtwork(url, pixels, aspect, identity, request?.tier);
      return selected ? runtime.source(selected, request) : undefined;
    },
    /** One sheet of a parsed preview set, by tile; the set is the server's (`readScrubPreviews`). */
    trickplayTile(set: TrickplaySet, tileIndex: number) {
      if (!isCurrent()) return undefined;
      let url: string;
      try {url = trickplayTileUrl(set, tileIndex);} catch {return undefined;}
      const selected = trickplayTileArtwork(url, identity, set.revision);
      return selected ? runtime.source(selected, {group: 'playback', priority: 'high'}) : undefined;
    },
    memberProfileAvatar(accountId: string, avatar: ProfileAvatar | undefined, pixels: number) {
      if (!isCurrent()) return undefined;
      const selected = memberProfileAvatarArtworkSource(accountId, avatar, pixels, identity);
      return selected ? runtime.source(selected) : undefined;
    },
    ambient(url: string | undefined, request?: Omit<ArtworkRequestOptions, 'signal'>) {
      const selected = ambientArtworkSource(url, identity);
      return selected ? runtime.ambient(selected, request) : undefined;
    },
  };
}
export type ShellArtwork = ReturnType<typeof authenticatedArtwork>;
