import React, {useSyncExternalStore} from 'react';
import * as Web from 'react-native-web';

/**
 * The television design canvas, as on Fire TV (`apps/vega/src/shims/canvas.tsx`).
 *
 * The shared TV screens are drawn for 1920×1080 points, and every measurement in them assumes it.
 * LG and Samsung run a web app at 1920×1080 CSS pixels on a Full HD or 4K set (an HD set runs
 * 1280×720), and an Xbox web view or a desktop window can be any size. So the app is laid out on a
 * canvas 1080 points high and scaled to the window: one canvas point is one pixel of a 1080p screen.
 * The `react-native` shim reports the canvas wherever the shared code asks for the window's size or
 * pixel ratio.
 */
export const DESIGN_HEIGHT = 1080;

export type CanvasMetrics = Readonly<{width: number; height: number; scale: number; fontScale: number; factor: number}>;

/** The canvas for a window: its size in canvas points, its pixel ratio, and the window-per-canvas factor. */
export function canvasFor(window: {width: number; height: number; scale: number}): CanvasMetrics {
  const factor = window.height > 0 ? window.height / DESIGN_HEIGHT : 1;
  return Object.freeze({width: Math.round(window.width / factor), height: DESIGN_HEIGHT, scale: window.scale * factor, fontScale: 1, factor});
}

let cached: CanvasMetrics | undefined;
const listeners = new Set<() => void>();

const windowSize = () => ({width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio || 1});

export function currentCanvas(): CanvasMetrics {
  const size = windowSize(), metrics = canvasFor(size);
  if (cached && cached.width === metrics.width && cached.scale === metrics.scale && cached.factor === metrics.factor) return cached;
  return (cached = metrics);
}

let watching = false;
export function subscribeCanvas(listener: () => void): () => void {
  listeners.add(listener);
  if (!watching) {
    watching = true;
    window.addEventListener('resize', () => {
      const before = cached;
      if (currentCanvas() !== before) for (const notify of [...listeners]) notify();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function useCanvas(): CanvasMetrics {
  return useSyncExternalStore(subscribeCanvas, currentCanvas, currentCanvas);
}

/** Lays its children out on the design canvas and scales the result to fill the window. */
export function Canvas({children}: {children?: React.ReactNode}): React.ReactElement {
  const {width, height, factor} = useCanvas();
  // A scale is about the view's centre; the translation puts the scaled canvas back at the origin.
  const transform = factor === 1 ? undefined : [{translateX: (-width * (1 - factor)) / 2}, {translateY: (-height * (1 - factor)) / 2}, {scale: factor}];
  return (
    <Web.View style={{position: 'absolute', left: 0, top: 0, width, height, overflow: 'hidden', transform}}>
      {children}
    </Web.View>
  );
}
