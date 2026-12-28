/**
 * Copy text. Browsers only offer the clipboard API on https and localhost, and Graviton is often
 * opened over plain http from another device, so fall back to the older way there.
 * Rejects when neither works.
 */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Permission refused or the page is not focused: try the fallback.
    }
  }
  const active = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  // Inside an open dialog the rest of the page cannot take focus.
  (active?.closest('dialog') ?? document.body).appendChild(field);
  field.select();
  const ok = document.execCommand('copy');
  field.remove();
  active?.focus({ preventScroll: true });
  if (!ok) throw new Error('The browser did not allow copying');
}
