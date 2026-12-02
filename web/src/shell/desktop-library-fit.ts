import type {Library} from '@core/index.ts';
import {desktopLibraryLimit} from './model';

export type DesktopLibraryItem = Readonly<
  | {kind: 'library'; key: string; id: string; name: string}
  | {kind: 'live'; key: 'live'; name: string}
>;

/** Treat Live TV as a peer library item alongside entitled libraries in server order. */
export function desktopLibraryItems(libraries: readonly Library[], liveAvailable: boolean, liveLabel: string): readonly DesktopLibraryItem[] {
  return [
    ...libraries.map(library => ({kind: 'library' as const, key: 'library:' + library.id, id: library.id, name: library.name})),
    ...(liveAvailable ? [{kind: 'live' as const, key: 'live' as const, name: liveLabel}] : []),
  ];
}

/** Fit a prefix in server order, reserving More whenever any peer library item is outside it. */
export function desktopLibraryCount(widths: Readonly<{
  available: number; home: number; more: number; gap: number; libraries: readonly number[];
}>): number {
  let visible = 0, libraryWidth = 0;
  for (let count = 0; count <= Math.min(desktopLibraryLimit, widths.libraries.length); count++) {
    if (count > 0) libraryWidth += widths.libraries[count - 1];
    const overflow = count < widths.libraries.length;
    const items = 1 + count + Number(overflow);
    const required = widths.home + libraryWidth + (overflow ? widths.more : 0) + widths.gap * (items - 1);
    if (required <= widths.available) visible = count;
  }
  return visible;
}
