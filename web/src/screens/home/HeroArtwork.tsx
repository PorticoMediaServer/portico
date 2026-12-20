import {useEffect, useRef} from 'react';
import {realArtworkUrl, type ImageMetaMap} from '@core/image-meta.ts';
import {Artwork, AmbientArt, GeneratedArt} from '../../kit/artwork';
import type {LayoutPlatform} from '../../kit/layout';
import {artworkDpr, type ShellArtwork} from '../../shell/artwork';
import type {ScreenAppearance} from '../browse/appearance';
import {heroArtworkTreatment} from './model';
import styles from './home.module.css';

function ImmediateReady({onReady}: {onReady?: () => void}) {
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  useEffect(() => { readyRef.current?.(); }, []);
  return null;
}

export type HeroArtworkSlide = Readonly<{
  title: string;
  artwork: Readonly<{backdropUrl?: string; posterUrl?: string; logoUrl?: string; imageMeta?: ImageMetaMap}>;
  /** Square covers (music albums, audiobooks) keep a 1:1 side cover when no wide backdrop exists. */
  coverShape?: 'poster' | 'square';
}>;
export type HeroArtworkContext = Readonly<{index: number; active?: boolean; visible: boolean; onReady?: () => void; onError?: () => void}>;

/**
 * The drawn hero uses only the artwork the entry actually has: a backdrop, a poster/cover only
 * (mock.html#extras poster treatment) or no artwork (the generated title letter).
 */
export function HomeHeroArtwork({slide, context, platform, artwork, appearance, heroPixels, variant = 'hero', group = 'home-hero'}: {
  slide: HeroArtworkSlide;
  context: HeroArtworkContext;
  platform: LayoutPlatform;
  artwork: ShellArtwork;
  appearance?: Pick<ScreenAppearance, 'showBackdrops'>;
  heroPixels: number;
  variant?: 'hero' | 'panel';
  group?: string;
}) {
  const backdrop = realArtworkUrl(slide.artwork, 'backdrop'), poster = realArtworkUrl(slide.artwork, 'poster');
  const treatment = heroArtworkTreatment(slide.artwork, appearance?.showBackdrops !== false, variant);
  const dpr = artworkDpr();
  const priority = context.active !== false ? 'high' : 'low';
  // No artwork: the hero is transparent over the window's standard backdrop.
  if (treatment === 'colour') return <ImmediateReady onReady={context.onReady} />;
  // No backdrop: the generated art fades into the page at its foot, as every art edge does (no hard band above the rows).
  if (treatment === 'generated') return <><ImmediateReady onReady={context.onReady} /><GeneratedArt className={styles.heroGenerated} glyph={Array.from(slide.title.trim())[0] ?? ''}/></>;
  if (treatment === 'poster') {
    const ratio = slide.coverShape === 'square' ? 1 : 2 / 3;
    const posterPixels = Math.min(heroPixels, Math.round((platform === 'desktop' ? 400 : 480) * dpr));
    return <div className={styles.heroPoster}>
      <span className={styles.heroPosterWash}><Artwork source={artwork.foreground(poster, 160, ratio, {group: `${group}-poster`, order: context.index, priority: 'normal'})} alt="" fetchPriority="low" visible={context.visible}/></span>
      <span className={styles.heroPosterShade}/>
      <span className={styles.heroPosterArt} data-shape={slide.coverShape === 'square' ? 'square' : undefined}><Artwork source={artwork.foreground(poster, posterPixels, ratio, {group: `${group}-poster-art`, order: context.index, priority: 'high', large: true})} alt="" fetchPriority={priority} visible={context.visible} onReady={context.onReady} onError={context.onError}/></span>
    </div>;
  }
  if (treatment === 'panel') return <span className={styles.heroPanelBackdrop}><Artwork source={artwork.foreground(backdrop, heroPixels, 16 / 9, {group: `${group}-panel`, order: context.index, tier: 'large'})} alt="" fetchPriority={priority} visible={context.visible} onReady={context.onReady} onError={context.onError}/></span>;
  return <AmbientArt source={artwork.ambient(backdrop, {group, order: context.index, priority: 'high'})}
    foreground={artwork.foreground(backdrop, heroPixels, 16 / 9, {group, order: context.index, priority: 'high', large: true, tier: 'large'})}
    fetchPriority={priority} treatment={platform === 'desktop' ? 'hero' : 'phone'} visible={context.visible} onReady={context.onReady} onError={context.onError} />;
}
