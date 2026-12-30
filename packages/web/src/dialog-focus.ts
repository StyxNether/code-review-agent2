/**
 * Shared dialog keyboard helpers. Modals bind these on `document` in the
 * capture phase so the Tab trap and Escape still work when the focused control
 * disappears or becomes disabled after a state transition and focus falls back
 * to `document.body`.
 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

const modalStack: symbol[] = [];

/**
 * Tracks open modals so only the topmost one handles Escape/Tab when two
 * dialogs overlap (e.g. a tool output preview plus an arriving approval).
 */
export function pushModal(token: symbol): void {
  const existing = modalStack.indexOf(token);
  if (existing >= 0) {
    modalStack.splice(existing, 1);
  }
  modalStack.push(token);
}

export function removeModal(token: symbol): void {
  const existing = modalStack.indexOf(token);
  if (existing >= 0) {
    modalStack.splice(existing, 1);
  }
}

/** True when `token` is the most recently registered open modal. */
export function isTopModal(token: symbol): boolean {
  return modalStack.length > 0 && modalStack[modalStack.length - 1] === token;
}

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
