import {useCallback, useEffect, useRef, useState, type HTMLAttributes, type ReactNode} from 'react';
import {heroSpec} from '@design';
import {defaultI18n} from '@i18n';
import type {ArtworkSource} from '../artwork';
import {HeroFacts, type HeroCandidate, type HeroRenderContext} from './Hero';
import {HeroTitleLogo, Lockup, layoutType, platformType, type LayoutPlatform} from './Lockup';
import {
  HERO_DECODE_FALLBACK_MS,
  HERO_HOVER_DEBOUNCE_MS,
  HERO_SCROLL_COOLDOWN_MS,
  backdropLayerRole,
  createHeroSelectionController,
  createInitialBackdropStage,
  promoteBackdropLayer,
  retireBackdropLayer,
  stageBackdropEntry,
  type BackdropStageState,
  type HeroSelectionController,
} from './HeroSelectionModel';
import {useLayoutMotion} from './motion';
import styles from './layout.module.css';

export type UseSelectionHeroOptions<T> = Readonly<{
  getKey: (value: T) => string;
  visible?: boolean;
  interactive?: boolean;
  resetKey?: unknown;
  hoverDebounceMs?: number;
  scrollCooldownMs?: number;
}>;

export type SelectionHeroBinding<T> = Readonly<{
  selected: T | undefined;
  hoverEnter: (value: T) => void;
  hoverLeave: (key: string) => void;
  focus: (value: T) => void;
  noteScroll: () => void;
}>;

/** Manages selection-linked hero ergonomics:
 *  - 220-250ms mouse hover settle debounce with early-leave cancel
 *  - Keyboard focus updates
 *  - Sticky retention when moving pointer off cards to hero buttons/nav
 *  - Scroll suppression cooldown (~150ms) across vertical and horizontal scroll
 *  - Off-screen pause when hero is scrolled out of view
 *  - Immediate reset when resetKey (e.g. server/profile authority) changes */
export function useSelectionHero<T>({
  getKey,
  visible = true,
  interactive = true,
  resetKey,
  hoverDebounceMs = HERO_HOVER_DEBOUNCE_MS,
  scrollCooldownMs = HERO_SCROLL_COOLDOWN_MS,
}: UseSelectionHeroOptions<T>): SelectionHeroBinding<T> {
  const [state, setState] = useState<{resetKey: unknown; selected: T | undefined}>({resetKey, selected: undefined});
  const getKeyRef = useRef(getKey);
  getKeyRef.current = getKey;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const resetKeyRef = useRef(resetKey);
  resetKeyRef.current = resetKey;
  const controllerRef = useRef<HeroSelectionController<T> | undefined>(undefined);

  useEffect(() => {
    const controller = createHeroSelectionController<T>({
      getKey: value => getKeyRef.current(value),
      onChange: selected => setState({resetKey: resetKeyRef.current, selected}),
      visible: visibleRef.current,
      interactive: interactiveRef.current,
      resetKey: resetKeyRef.current,
      hoverDebounceMs,
      scrollCooldownMs,
    });
    controllerRef.current = controller;
    const onScroll = () => controller.noteScroll();
    window.addEventListener('scroll', onScroll, {capture: true, passive: true});
    return () => {
      window.removeEventListener('scroll', onScroll, {capture: true});
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = undefined;
    };
  }, [hoverDebounceMs, scrollCooldownMs]);

  useEffect(() => {
    controllerRef.current?.setVisible(visible);
  }, [visible]);

  useEffect(() => {
    controllerRef.current?.setInteractive(interactive);
  }, [interactive]);

  useEffect(() => {
    controllerRef.current?.setResetKey(resetKey);
  }, [resetKey]);

  const hoverEnter = useCallback((value: T) => {
    controllerRef.current?.hoverEnter(value);
  }, []);
  const hoverLeave = useCallback((key: string) => {
    controllerRef.current?.hoverLeave(key);
  }, []);
  const focus = useCallback((value: T) => {
    controllerRef.current?.focus(value);
  }, []);
  const noteScroll = useCallback(() => {
    controllerRef.current?.noteScroll();
  }, []);

  const selected = interactive && Object.is(state.resetKey, resetKey) ? state.selected : undefined;
  return {selected, hoverEnter, hoverLeave, focus, noteScroll};
}

export type SelectionHeroProps<T extends HeroCandidate> = Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  /** The currently settled hero candidate (default or selection-linked). */
  entry: T | undefined;
  renderArtwork: (candidate: T, context: HeroRenderContext) => ReactNode;
  logoSource?: (candidate: T, context: HeroRenderContext) => ArtworkSource | undefined;
  renderActions?: (candidate: T, context: HeroRenderContext) => ReactNode;
  renderMetadata?: (candidate: T, context: HeroRenderContext) => ReactNode;
  renderReason?: (candidate: T, context: HeroRenderContext) => ReactNode;
  renderSupplement?: (candidate: T, context: HeroRenderContext) => ReactNode;
  /** The title opens the candidate's page: a real link (new tab, copy link) that the screen opens in place. */
  titleLink?: (candidate: T) => {href: string; open: () => void} | undefined;
  visible?: boolean;
  reducedMotion?: boolean;
  platform?: LayoutPlatform;
  /** Rule 14 (design/ui-v1 system-rules.html): the moderate hero, at the frame tokens' fixed height, lockup and copy position. */
  moderate?: boolean;
  sizeClass?: 'medium';
  /** Fallback timeout before promoting an incoming backdrop whose artwork doesn't fire onReady (default 350ms). */
  decodeFallbackMs?: number;
  onArtworkReady?: (candidate: T) => void;
  onArtworkError?: (candidate: T) => void;
};

/** Selection-linked Home Hero with 2-layer staged decoded backdrop crossfade,
 *  fixed-height copy crossfade (zero vertical layout shift), no Ken Burns drift,
 *  and no 5-card thumbnail strip or auto-rotation timer. */
export function SelectionHero<T extends HeroCandidate>({
  entry,
  renderArtwork,
  logoSource,
  renderActions,
  renderMetadata,
  renderReason,
  renderSupplement,
  titleLink,
  visible = true,
  reducedMotion = false,
  platform = 'desktop',
  sizeClass,
  moderate = true,
  decodeFallbackMs = HERO_DECODE_FALLBACK_MS,
  onArtworkReady,
  onArtworkError,
  className,
  ...props
}: SelectionHeroProps<T>) {
  const motion = useLayoutMotion(reducedMotion);
  const [stage, setStage] = useState<BackdropStageState<T>>(() => stageBackdropEntry(createInitialBackdropStage<T>(), entry));
  const onReadyRef = useRef(onArtworkReady);
  onReadyRef.current = onArtworkReady;
  const onErrorRef = useRef(onArtworkError);
  onErrorRef.current = onArtworkError;
  const promoteFrameRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setStage(current => stageBackdropEntry(current, entry));
  }, [entry]);

  // Cancel any pending rAF promotion when target changes or on unmount.
  useEffect(() => {
    return () => {
      if (promoteFrameRef.current !== undefined) {
        cancelAnimationFrame(promoteFrameRef.current);
        promoteFrameRef.current = undefined;
      }
    };
  }, [stage.pendingGeneration]);

  // Fallback decode readiness timeout so generated/missing/slow artwork never stalls the incoming layer.
  useEffect(() => {
    const pending = stage.pendingGeneration;
    if (pending === undefined) return;
    const timer = window.setTimeout(() => {
      setStage(current => promoteBackdropLayer(current, pending));
    }, decodeFallbackMs);
    return () => window.clearTimeout(timer);
  }, [stage.pendingGeneration, decodeFallbackMs]);

  // Safety retirement timer in case onTransitionEnd is skipped (e.g. background tab or reduced motion).
  useEffect(() => {
    const retiring = stage.retiringGeneration;
    if (retiring === undefined) return;
    const crossfadeMs = motion.reduced ? heroSpec.rotation.reducedMs : 320;
    const timer = window.setTimeout(() => {
      setStage(current => retireBackdropLayer(current, retiring));
    }, crossfadeMs + 60);
    return () => window.clearTimeout(timer);
  }, [stage.retiringGeneration, motion.reduced]);

  const schedulePromote = useCallback((generation: number) => {
    if (promoteFrameRef.current !== undefined) cancelAnimationFrame(promoteFrameRef.current);
    // Double-rAF ensures cached artwork commits an opacity:0 paint frame before transitioning to revealed.
    promoteFrameRef.current = requestAnimationFrame(() => {
      promoteFrameRef.current = requestAnimationFrame(() => {
        promoteFrameRef.current = undefined;
        setStage(current => promoteBackdropLayer(current, generation));
      });
    });
  }, []);

  const initialIdRef = useRef<string | undefined>(entry?.id);
  const hasSwitchedRef = useRef(false);
  if (entry?.id !== undefined && entry.id !== initialIdRef.current) hasSwitchedRef.current = true;
  const animateCopy = hasSwitchedRef.current;

  const type = platformType(platform);
  const phone = platform === 'phone-app' || platform === 'phone-web';
  const layerVisible = visible && motion.visible;

  const contextFor = (candidate: T, generation: number, active: boolean): HeroRenderContext => ({
    index: generation,
    active,
    visible: layerVisible,
    paused: true,
    reducedMotion: motion.reduced,
    platform,
    onReady: () => {
      schedulePromote(generation);
      onReadyRef.current?.(candidate);
    },
    onError: () => {
      schedulePromote(generation);
      onErrorRef.current?.(candidate);
    },
  });

  const copyContext: HeroRenderContext | undefined = entry
    ? {index: 0, active: true, visible: layerVisible, paused: true, reducedMotion: motion.reduced, platform}
    : undefined;
  const reason = entry && copyContext ? (renderReason ? renderReason(entry, copyContext) : entry.reason) : undefined;
  const link = entry ? titleLink?.(entry) : undefined;
  const wrapTitleLink = link ? (content: ReactNode) => <a className={styles.titleLink} href={link.href} onClick={event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); link.open();
  }}>{content}</a> : undefined;
  const title = entry && wrapTitleLink ? wrapTitleLink(entry.title) : entry?.title;
  const logo = entry && copyContext ? logoSource?.(entry, copyContext) : undefined;
  const lockup = (
    <Lockup
      title={title}
      long={entry?.long}
      lines={2}
      platform={platform}
      style={moderate ? {fontSize: 'var(--hero-lockup)', lineHeight: 'var(--frame-hero-lockup-line)'} : sizeClass === 'medium' ? {fontSize: 62, lineHeight: .94} : undefined}
    />
  );

  return (
    <section
      {...props}
      className={[styles.hero, className].filter(Boolean).join(' ')}
      data-mode="selection"
      data-platform={platform}
      data-size-class={sizeClass}
      data-size={moderate ? 'moderate' : undefined}
      data-reduced-motion={motion.reduced}
      aria-label={props['aria-label'] ?? defaultI18n.t('next.layout.featured')}
    >
      {stage.layers.map(layer => {
        const role = backdropLayerRole(stage, layer);
        const isShown = layer.generation === stage.shownGeneration;
        return (
          <div
            key={`${layer.entry.id}:${layer.generation}`}
            className={styles.stageSlide}
            data-stage={role}
            data-active={isShown}
            aria-hidden="true"
            onTransitionEnd={event => {
              if (event.target === event.currentTarget && event.propertyName === 'opacity' && role === 'revealed' && stage.retiringGeneration !== undefined) {
                const retiring = stage.retiringGeneration;
                setStage(current => retireBackdropLayer(current, retiring));
              }
            }}
          >
            <div className={styles.heroArtwork} data-hero-artwork>
              {renderArtwork(layer.entry, contextFor(layer.entry, layer.generation, isShown))}
            </div>
          </div>
        );
      })}
      {entry && copyContext && (
        <div className={styles.copy} data-active="true">
          <div key={entry.id} className={styles.selectionCopyInner} data-animate={animateCopy || undefined}>
            {reason && <p className={styles.reason} style={{...layoutType(type.eyebrow), ...(sizeClass === 'medium' ? {fontSize: 15} : {})}}>{reason}</p>}
            <HeroTitleLogo source={logo} logoDimensions={entry.logoDimensions} title={entry.title} visible={copyContext.visible} align={phone || sizeClass === 'medium' ? 'center' : 'left'} wrap={wrapTitleLink} fallback={lockup} />
            {renderMetadata ? renderMetadata(entry, copyContext) : entry.facts?.length ? <HeroFacts parts={entry.facts} platform={platform} runtimeChip /> : null}
            {entry.overview && <p className={styles.overview} style={layoutType(type.synopsis)}>{entry.overview}</p>}
            {renderActions && <div className={styles.actions}>{renderActions(entry, copyContext)}</div>}
            {renderSupplement?.(entry, copyContext)}
          </div>
        </div>
      )}
    </section>
  );
}
