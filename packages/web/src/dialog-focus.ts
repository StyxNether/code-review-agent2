/**
 * Shared dialog keyboard helpers. Modals bind these on `document` in the
 * capture phase so the Tab trap and Escape still work when the focused control
 * disappears or becomes disabled after a state transition and focus falls back
 * to `document.body`.
 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Lists focusable descendants of a dialog in DOM order. */
export function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
}

/** Moves focus to `[data-autofocus]`, else the first focusable control, else the dialog. */
export function focusInsideDialog(dialog: HTMLElement): void {
  const target =
    dialog.querySelector<HTMLElement>('[data-autofocus]') ??
    dialog.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
    dialog;
  target.focus();
}

/**
 * Keeps Tab/Shift+Tab cycling inside `dialog`. Returns true when the event was
 * handled (and default prevented).
 */
export function trapTabKey(event: KeyboardEvent, dialog: HTMLElement): boolean {
  const items = focusableElements(dialog);
  if (items.length === 0) {
    event.preventDefault();
    dialog.focus();
    return true;
  }
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) {
    return false;
  }
  const active = document.activeElement;
  const inside = active instanceof Node && dialog.contains(active) && active !== dialog;
  if (!inside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}
