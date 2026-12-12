import type {CSSProperties} from 'react';
import {Artwork, artClass, artSize} from './Artwork';
import type {AmbientArtSource, ArtworkPalette, ArtworkSource, ArtStyleProps, ArtworkStatus} from './types';
import styles from './artwork.module.css';
import glow from './artwork-glow.module.css';

/** R10: the audio player's backdrop, a glow from the playing item's artwork (the server's own small saturated wash of
 * it). It is the first child of the audio player's cover (kit/backdrop.css) with `data-cover="audio"`; with no artwork the
 * cover leaves `data-cover` off and is the one backdrop. Nothing else draws it (web/test/one-backdrop.test.ts). */
export function ArtworkGlow({source, phone = false}: {source?: AmbientArtSource | null; phone?: boolean}) {
  return <AmbientArt treatment="listening" source={source} className={`${glow.ambient}${phone ? ` ${glow.phone}` : ''}`}/>;
}

/** Bounded card washes contain no sharp art, scrims, controls or readiness overrides. */
export type AmbientArtTreatment = 'hero' | 'title' | 'phone' | 'cover' | 'wash' | 'library' | 'library-phone' | 'artist' | 'poster'
  | 'resume' | 'resume-phone' | 'library-row' | 'collection-tile' | 'session-audio' | 'listening';

export type AmbientArtProps = ArtStyleProps & Readonly<{
  source?: AmbientArtSource | null; sources?: readonly AmbientArtSource[];
  foreground?: ArtworkSource | null; palette?: ArtworkPalette;
  /** Every wash names its style; none is assumed. */
  treatment: AmbientArtTreatment;
  visible?: boolean; arrivalDurationMs?: number; position?: string;
  /** Static dimensions and position of the fixed masked foreground frame. */
  foregroundFrameStyle?: CSSProperties;
  /** Sharp-only transform; does not move the mask, frame or ambient wash. */
  foregroundStyle?: CSSProperties;
  /** Prioritize the foreground hero image without promoting ambient washes. */
  fetchPriority?: 'high' | 'low' | 'auto';
  onReady?: (source: ArtworkSource) => void; onError?: (source: ArtworkSource) => void; onStatusChange?: (status: ArtworkStatus) => void;
}>;

/** One continuous masked surface; sharp art and tiny preblur remain independent requests. */
export function AmbientArt({source, sources, foreground, palette, treatment, visible = true, arrivalDurationMs, foregroundFrameStyle, foregroundStyle, fetchPriority, position, onReady, onError, onStatusChange, className, style, width, height}: AmbientArtProps) {
  const ambient = (sources ?? (source ? [source] : [])).slice(0, 3).filter(item => item.variant === 'ambient-v1' && item.maxEdge === 64 && /^[a-f0-9]{64}$/.test(item.version));
  const colourStyle = palette ? {'--art-first': palette.first, '--art-second': palette.second} as CSSProperties : undefined;
  return <div aria-hidden="true" className={artClass(styles.ambient, styles[treatment], className)} style={artSize({width, height, style: {...colourStyle, ...style}})}>
    <div className={styles.washLayer}>
      {palette && <span className={styles.palette} />}
      {ambient.map((item, index) => <Artwork key={item.key} source={item} visible={visible} arrivalDurationMs={arrivalDurationMs} shimmer={false} fetchPriority="low" alt="" className={styles.ambientImage} style={{'--art-order': index} as CSSProperties} onStatusChange={!foreground && index === 0 ? onStatusChange : undefined} onReady={!foreground && index === 0 ? onReady : undefined} onError={!foreground && index === 0 ? onError : undefined} />)}
    </div>
    {foreground && <span className={styles.foreground} style={foregroundFrameStyle}><span data-foreground-art className={styles.foregroundArt} style={foregroundStyle}><Artwork source={foreground} visible={visible} arrivalDurationMs={arrivalDurationMs} shimmer={false} fetchPriority={fetchPriority} alt="" position={position} onReady={onReady} onError={onError} onStatusChange={onStatusChange} /></span></span>}
  </div>;
}
