import type {WebPlaybackStartDisplay} from '../../platform/playback/types';

/** A video start is drawn as the full player from the press (J-17): the title's picture, its name
 * and a loading ring, with Close to stop it. Music, audiobooks and channels keep their starting dock. */
export function startsInPlayer(display: WebPlaybackStartDisplay | undefined): boolean {
  return !!display && display.subject.kind === 'video';
}
