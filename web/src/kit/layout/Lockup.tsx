import {useCallback, useState, type CSSProperties, type HTMLAttributes, type ReactNode} from 'react';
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

export type HeroTitleLogoProps = Readonly<{
  source?: ArtworkSource;
  title: string;
  visible?: boolean;
  align?: 'left' | 'center';
  className?: string;
  wrap?: (content: ReactNode) => ReactNode;
  fallback: ReactNode;
}>;
/** Renders a transparent title clearlogo when present and decoded, falling back seamlessly to display typography. */
export function HeroTitleLogo({source, title, visible = true, align = 'left', className, wrap, fallback}: HeroTitleLogoProps) {
  const key = source?.key;
  const [read, setRead] = useState<{key?: string; status: ArtworkStatus}>({status: 'empty'});
  const onStatusChange = useCallback((status: ArtworkStatus) => {
    setRead(previous => previous.key === key && previous.status === status ? previous : {key, status});
  }, [key]);
  if (!source) return <>{fallback}</>;
  const status = read.key === key ? read.status : 'loading';
  const ready = status === 'ready';
  const failed = status === 'error';
  if (failed) return <>{fallback}</>;
  const logoArtwork = <span className={styles.titleLogoFrame} data-align={align}>
    <Artwork source={source} alt="" fit="contain" position={align === 'center' ? 'center bottom' : 'left bottom'} visible={visible} onStatusChange={onStatusChange} className={styles.titleLogoArt} />
    <span className={styles.srOnly}>{title}</span>
  </span>;
  return <div className={[styles.titleLogoSlot, className].filter(Boolean).join(' ')} data-logo-ready={ready || undefined} data-align={align}>
    <div className={styles.titleLogoFallback} aria-hidden={ready || undefined}>{fallback}</div>
    <h1 className={styles.titleLogoHeading} aria-hidden={!ready || undefined}>{wrap ? wrap(logoArtwork) : logoArtwork}</h1>
  </div>;
}
