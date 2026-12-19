import {useCallback, useEffect, useState, type CSSProperties, type HTMLAttributes, type ReactNode} from 'react';
import {typeScale, type TypeStyle} from '@design';
import {Artwork, type ArtworkSource, type ArtworkStatus} from '../artwork';
import styles from './layout.module.css';

export type LayoutPlatform = 'desktop' | 'phone-app' | 'phone-web' | 'tv';
export function layoutType(type: TypeStyle): CSSProperties {
  return {fontSize: type.size, fontWeight: type.weight, lineHeight: type.lineHeight === 'normal' ? 'normal' : `${type.lineHeight}px`, letterSpacing: `${type.tracking}em`};
}
export function platformType(platform: LayoutPlatform) { return typeScale[platform === 'tv' ? 'tenFoot' : platform === 'desktop' ? 'desktop' : 'handheld']; }

export type LockupProps = Omit<HTMLAttributes<HTMLHeadingElement>, 'children' | 'title'> & {
  title: ReactNode; /** Default: from the title's length (`longTitle`) when it is text. */ long?: boolean; lines?: number; platform?: LayoutPlatform; as?: 'h1' | 'h2' | 'h3';
};
/** A title set large is long past 20 characters and takes the long size (kit.css `.lockup.long`). */
export function longTitle(title: string): boolean { return [...title.trim()].length > 20; }
export function Lockup({title, long, lines, platform = 'desktop', as: Tag = 'h1', className, style, ...props}: LockupProps) {
  const type = platformType(platform);
  // A caller may say; otherwise a text title decides by its own length, so every page sizes it alike.
  long ??= typeof title === 'string' && longTitle(title);
  const clamp: CSSProperties = lines ? {display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines, overflow: 'hidden'} : {};
  return <Tag {...props} className={[styles.lockup, className].filter(Boolean).join(' ')} data-long={long || undefined} data-clamped={lines ? 'true' : undefined}
    style={{...layoutType(long ? type.lockupLong : type.lockup), ...clamp, ...style}}>{title}</Tag>;
}

export const HERO_LOGO_FALLBACK_TIMEOUT_MS = 2500;
export const HERO_LOGO_ARRIVAL_MS = 160;

export type HeroLogoDimensions = Readonly<{width: number; height: number}>;

/** Fits intrinsic server clearlogo dimensions (`imageMeta.logo`) inside the Web hero bounds on Frame 0. */
export function fittedWebLogoSize(dimensions: HeroLogoDimensions | undefined, align: 'left' | 'center'): HeroLogoDimensions | undefined {
  if (!dimensions || !Number.isFinite(dimensions.width) || !Number.isFinite(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) {
    return undefined;
  }
  const maxWidth = align === 'center' ? 320 : 440;
  const maxHeight = align === 'center' ? 74 : 114;
  const scale = Math.min(maxWidth / dimensions.width, maxHeight / dimensions.height);
  return {
    width: Math.max(1, Math.round(dimensions.width * scale)),
    height: Math.max(1, Math.round(dimensions.height * scale)),
  };
}

export type HeroTitleLogoProps = Readonly<{
  source?: ArtworkSource;
  logoDimensions?: HeroLogoDimensions;
  title: string;
  visible?: boolean;
  align?: 'left' | 'center';
  className?: string;
  wrap?: (content: ReactNode) => ReactNode;
  fallback: ReactNode;
}>;
/**
 * Renders a transparent title clearlogo inside a deterministic bottom-anchored box with zero
 * text-Lockup flash while loading. Falls back to display typography only when absent, errored,
 * or past the 2500 ms safety timeout.
 */
export function HeroTitleLogo({source, logoDimensions, title, visible = true, align = 'left', className, wrap, fallback}: HeroTitleLogoProps) {
  const key = source?.key;
  const [read, setRead] = useState<{key?: string; status: ArtworkStatus}>({status: 'empty'});
  const onStatusChange = useCallback((status: ArtworkStatus) => {
    setRead(previous => previous.key === key && previous.status === status ? previous : {key, status});
  }, [key]);
  const status = key ? (read.key === key ? read.status : 'loading') : 'empty';
  const ready = status === 'ready';
  const failed = status === 'error';

  useEffect(() => {
    if (!key || !visible || ready || failed) return;
    const timer = globalThis.setTimeout(() => {
      setRead(previous => previous.key === key && previous.status === 'ready' ? previous : {key, status: 'error'});
    }, HERO_LOGO_FALLBACK_TIMEOUT_MS);
    return () => globalThis.clearTimeout(timer);
  }, [failed, key, ready, visible]);

  if (!source || failed) return <>{fallback}</>;
  const fitted = fittedWebLogoSize(logoDimensions, align);
  const frameStyle: CSSProperties | undefined = fitted && logoDimensions
    ? align === 'center'
      ? {width: `min(${fitted.width}px, 84%)`, height: `${fitted.height}px`}
      : {width: 'auto', maxWidth: `min(${fitted.width}px, 100%)`, height: `min(${fitted.height}px, clamp(68px, 7.6vw, 114px))`, aspectRatio: `${logoDimensions.width} / ${logoDimensions.height}`}
    : undefined;
  const logoArtwork = <span className={styles.titleLogoFrame} data-align={align} style={frameStyle}>
    <Artwork source={source} alt="" fit="contain" position={align === 'center' ? 'center bottom' : 'left bottom'} visible={visible} shimmer={false} arrivalDurationMs={HERO_LOGO_ARRIVAL_MS} onStatusChange={onStatusChange} className={styles.titleLogoArt} />
    <span className={styles.srOnly}>{title}</span>
  </span>;
  return <div className={[styles.titleLogoSlot, className].filter(Boolean).join(' ')} data-logo-ready={ready || undefined} data-align={align}>
    <h1 className={styles.titleLogoHeading}>{wrap ? wrap(logoArtwork) : logoArtwork}</h1>
  </div>;
}
