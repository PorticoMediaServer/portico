import {easings, reducedMotion} from '@design';

/** Motion 3.3's one temporary shared name, per claim. Each capture gets its own
 * suffix, so two cards (or a reused card element) can never be mistaken for each
 * other by a late release or an old queued callback: every cleanup compares the
 * exact name it minted with the element's current computed name. */
export const SOURCE_ART_PREFIX = 'card-source-art-';
export const SOURCE_ART_MORPH_MS = 420;

let sequence = 0;

export type SourceArtFacts = Readonly<{
  attached: boolean; width: number; height: number; top: number; left: number;
  intersectsViewport: boolean; visible: boolean; named: boolean; reduce: boolean;
}>;

/** A real, attached, laid-out, on-screen artwork with no computed name of its own
 * and motion allowed. Geometry must be finite; a positive rect that sits off the
 * viewport is not eligible. */
export function sourceArtEligible(facts: SourceArtFacts): boolean {
  return facts.attached && !facts.named && !facts.reduce && facts.visible && facts.intersectsViewport &&
    Number.isFinite(facts.width) && Number.isFinite(facts.height) &&
    Number.isFinite(facts.top) && Number.isFinite(facts.left) && facts.width > 0 && facts.height > 0;
}

/** The reverse only targets a source that is still attached, laid out and on screen. */
export function sourceArtReverseEligible(facts: Omit<SourceArtFacts, 'named' | 'reduce'>): boolean {
  return facts.attached && facts.visible && facts.intersectsViewport &&
    Number.isFinite(facts.width) && Number.isFinite(facts.height) &&
    Number.isFinite(facts.top) && Number.isFinite(facts.left) && facts.width > 0 && facts.height > 0;
}

/** Poster→backdrop runs 420ms out; a reduced system or app preference is 160ms opacity only. */
export function sourceArtMorph(reduce: boolean): Readonly<{duration: number; easing: string}> {
  return reduce
    ? {duration: reducedMotion.durationMs, easing: reducedMotion.easing}
    : {duration: SOURCE_ART_MORPH_MS, easing: easings.out};
}

/** Only the claim whose exact minted name is still on the element may clear it. */
export function sourceArtOwnsName(claimName: string, current: string | undefined | null): boolean {
  return current === claimName;
}

export const TITLE_ARTWORK_VIEW_TRANSITION_CLASS = 'title-artwork';

export type SourceArtRect = Readonly<{left: number; top: number; width: number; height: number}>;
export type SourceArtClaim = Readonly<{name: string; art: HTMLElement; rect?: SourceArtRect}>;

function validRect(rect: SourceArtRect | undefined): rect is SourceArtRect {
  return !!rect && Number.isFinite(rect.left) && Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0;
}

/** GPU-composited center-origin transform keyframes for `::view-transition-group`:
 * keeps the group's width/height static at the destination size so the browser never
 * animates layout properties on the main thread during the card-to-hero morph. */
export function sourceArtTransformKeyframes(from: SourceArtRect, to: SourceArtRect): readonly [Keyframe, Keyframe] | undefined {
  if (!validRect(from) || !validRect(to)) return undefined;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  const tx = from.left + (from.width - to.width) / 2;
  const ty = from.top + (from.height - to.height) / 2;
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(tx) || !Number.isFinite(ty)) return undefined;
  return Object.freeze([
    Object.freeze({transform: `translate3d(${tx}px, ${ty}px, 0) scale(${sx}, ${sy})`}),
    Object.freeze({transform: `translate3d(${to.left}px, ${to.top}px, 0) scale(1, 1)`}),
  ]) as readonly [Keyframe, Keyframe];
}

/** Smooth compositor-only cross-dissolve keyframes for the outgoing card and incoming hero
 * snapshots. The incoming hero reaches full opacity while the card stays solid underneath
 * to prevent any mid-morph brightness dip or plus-lighter overexposure. */
export function sourceArtOpacityKeyframes(role: 'old' | 'new'): readonly Keyframe[] {
  return role === 'old'
    ? Object.freeze([
      Object.freeze({opacity: 1, offset: 0}),
      Object.freeze({opacity: 1, offset: 0.2}),
      Object.freeze({opacity: 0, offset: 0.85}),
      Object.freeze({opacity: 0, offset: 1}),
    ])
    : Object.freeze([
      Object.freeze({opacity: 0, offset: 0}),
      Object.freeze({opacity: 1, offset: 0.72}),
      Object.freeze({opacity: 1, offset: 1}),
    ]);
}

/** Parses the 2D or 3D translation offset from a computed or UA keyframe `matrix(...)`. */
export function parseTranslateMatrix(transform: unknown): Readonly<{x: number; y: number}> | undefined {
  if (typeof transform !== 'string') return undefined;
  const trimmed = transform.trim();
  const m2d = /^matrix\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([+-]?\d*\.?\d+(?:e[+-]?\d+)?),\s*([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*\)$/i.exec(trimmed);
  if (m2d) {
    const x = Number(m2d[1]), y = Number(m2d[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) return Object.freeze({x, y});
  }
  const m3d = /^matrix3d\(([^)]+)\)$/i.exec(trimmed);
  if (m3d) {
    const parts = m3d[1].split(',').map(value => Number(value.trim()));
    if (parts.length === 16 && Number.isFinite(parts[12]) && Number.isFinite(parts[13])) {
      return Object.freeze({x: parts[12], y: parts[13]});
    }
  }
  return undefined;
}

/** Resolves GPU-only transform keyframes aligned to the browser's snapshot containing block.
 * On browsers with dynamic toolbars (e.g. mobile Safari), the UA's generated `from` keyframe
 * carries the exact snapshot offset, which is preserved while dropping layout width/height. */
export function resolveSnapshotKeyframes(
  from: SourceArtRect,
  to: SourceArtRect,
  uaFrom?: Readonly<Record<string, unknown>>,
): readonly [Keyframe, Keyframe] | undefined {
  if (!validRect(from) || !validRect(to)) return undefined;
  if (uaFrom) {
    const point = parseTranslateMatrix(uaFrom.transform);
    const width = typeof uaFrom.width === 'number' ? uaFrom.width : Number.parseFloat(String(uaFrom.width ?? ''));
    const height = typeof uaFrom.height === 'number' ? uaFrom.height : Number.parseFloat(String(uaFrom.height ?? ''));
    if (point && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      const dx = point.x - from.left, dy = point.y - from.top;
      if (Math.abs(dx) <= 160 && Math.abs(dy) <= 160) {
        return sourceArtTransformKeyframes(
          {left: point.x, top: point.y, width, height},
          {left: to.left + dx, top: to.top + dy, width: to.width, height: to.height},
        );
      }
    }
  }
  return sourceArtTransformKeyframes(from, to);
}

/** Applies `view-transition-class` when supported without failing on older engines or test mocks. */
export function setSourceArtTransitionClass(element: HTMLElement | undefined, active: boolean): void {
  const style = element?.style;
  if (!style) return;
  if (active) {
    if (typeof style.setProperty === 'function') style.setProperty('view-transition-class', TITLE_ARTWORK_VIEW_TRANSITION_CLASS);
  } else {
    if (typeof style.removeProperty === 'function') style.removeProperty('view-transition-class');
  }
}

/** Scopes `will-change: transform, opacity` strictly to an active transition and clears it on cleanup. */
export function scopeSourceArtWillChange(element: HTMLElement | undefined): () => void {
  if (!element?.style) return () => {};
  element.style.willChange = 'transform, opacity';
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    if (element.style?.willChange === 'transform, opacity') element.style.willChange = '';
  };
}

function nextName(): string {
  sequence += 1;
  return `${SOURCE_ART_PREFIX}${sequence}`;
}

function reducePreferred(): boolean {
  if (typeof document === 'undefined') return true;
  const root = document.documentElement?.dataset.reduceMotion === 'true';
  const body = document.body?.dataset.reduceMotion === 'true';
  return root || body || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function cssVisible(element: HTMLElement): boolean {
  if (typeof getComputedStyle !== 'function') return true;
  const css = getComputedStyle(element);
  return css.visibility !== 'hidden' && css.display !== 'none' && Number(css.opacity) !== 0;
}

/** Real viewport intersection from the laid-out rect. An unknown, non-finite or
 * non-positive viewport is never evidence of visibility, so it refuses. */
export function viewportIntersects(bounds: Readonly<{right: number; bottom: number; left: number; top: number}>, view: Readonly<{width: unknown; height: unknown}>): boolean {
  const {width, height} = view;
  if (typeof width !== 'number' || typeof height !== 'number') return false;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  return bounds.right > 0 && bounds.bottom > 0 && bounds.left < width && bounds.top < height;
}

function onScreen(element: HTMLElement, bounds: DOMRect): boolean {
  const view = element.ownerDocument?.defaultView;
  return viewportIntersects(bounds, {width: view?.innerWidth, height: view?.innerHeight});
}

/** Captures the one name for an admitted navigation. The route owner calls this at
 * the original activation, after its own admission check, and calls
 * `releaseSourceArt` with the same claim when that navigation is cancelled or the
 * route retires. No timer stands in for route cleanup. */
export function captureSourceArt(art: HTMLElement | null | undefined): SourceArtClaim | undefined {
  if (!art || typeof document === 'undefined' || typeof getComputedStyle !== 'function') return undefined;
  const bounds = art.getBoundingClientRect();
  const computed = getComputedStyle(art).viewTransitionName;
  const eligible = sourceArtEligible({
    attached: art.isConnected, width: bounds.width, height: bounds.height, top: bounds.top, left: bounds.left,
    intersectsViewport: onScreen(art, bounds), visible: cssVisible(art), named: !!computed && computed !== 'none', reduce: reducePreferred(),
  });
  if (!eligible) return undefined;
  const name = nextName();
  art.style.viewTransitionName = name;
  setSourceArtTransitionClass(art, true);
  art.style.willChange = 'transform, opacity';
  const rect: SourceArtRect = Object.freeze({left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height});
  return Object.freeze({name, art, rect});
}

/** Clears only this claim's own inline name. It works on a detached or reused node
 * too: the owned value must come off, while a newer claim's different name stays. */
export function releaseSourceArt(claim: SourceArtClaim | undefined): void {
  if (!claim) return;
  const inline = claim.art.style?.viewTransitionName;
  if (sourceArtOwnsName(claim.name, inline)) {
    claim.art.style.viewTransitionName = '';
    setSourceArtTransitionClass(claim.art, false);
    if (claim.art.style.willChange === 'transform, opacity') claim.art.style.willChange = '';
  }
}
