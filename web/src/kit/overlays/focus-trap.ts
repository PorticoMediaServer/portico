export const focusableSelector = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function focusable(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(focusableSelector)).filter(element => !element.closest('[inert],[hidden],[aria-hidden="true"]') && element.getClientRects().length > 0);
}

export function focusElement(element: HTMLElement | null | undefined) {
  if (element?.isConnected) element.focus({preventScroll: true});
}

function canReceiveFocus(element: HTMLElement | null | undefined): boolean {
  if (!element?.isConnected) return false;
  if (typeof element.closest === 'function' && element.closest('[inert],[hidden],[aria-hidden="true"]')) return false;
  if (typeof element.matches === 'function' && element.matches(':disabled,[aria-disabled="true"]')) return false;
  if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false;
  return true;
}

/** Restore focus to a surface's opener when still available, falling back to the active <main>
 * landmark if the opener was removed so keyboard focus never drops to document.body. */
export function restoreFocus(target: HTMLElement | null | undefined, doc?: Document): boolean {
  if (target && canReceiveFocus(target)) { target.focus({preventScroll: true}); return true; }
  const owner = doc ?? target?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  if (!owner || typeof owner.querySelector !== 'function') return false;
  const active = owner.activeElement as HTMLElement | null;
  if (active && active !== owner.body && active.isConnected) return false;
  const main = owner.querySelector<HTMLElement>('main[tabindex="-1"], main');
  if (!main || !main.isConnected || main.closest?.('[inert],[hidden],[aria-hidden="true"]')) return false;
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1;
  main.focus({preventScroll: true});
  return true;
}

/** Keep Tab and Shift+Tab inside a modal container across all focusable descendants. */
export function trapFocusTab(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'defaultPrevented' | 'preventDefault'>,
  container: HTMLElement | null,
): boolean {
  if (event.defaultPrevented || event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || !container) return false;
  const items = focusable(container);
  if (!items.length) { event.preventDefault(); focusElement(container); return true; }
  const active = (container.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined))?.activeElement as HTMLElement | null;
  const first = items[0]!, last = items.at(-1)!;
  if (!active || !container.contains(active)) { event.preventDefault(); focusElement(event.shiftKey ? last : first); return true; }
  if (event.shiftKey && active === first) { event.preventDefault(); focusElement(last); return true; }
  if (!event.shiftKey && active === last) { event.preventDefault(); focusElement(first); return true; }
  return false;
}
