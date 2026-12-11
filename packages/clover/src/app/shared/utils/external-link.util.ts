/**
 * Anything that hands a URL to the user's browser goes through here, so the
 * desktop shell and the plain web build behave the same way.
 */

/** Whether the app is running inside the Tauri desktop shell. */
export function isDesktopShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

/** Protocols that are safe to hand to the system browser. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * Resolves an anchor `href` to a URL the system browser can open.
 *
 * Returns `null` for in-page anchors (`#section`) and for relative or
 * non-web URLs (`javascript:`, `tauri://`, ...), which must never be opened
 * externally: a bare path would be resolved against the app origin and opened
 * at the wrong address.
 */
export function externalUrlFromHref(href: string): string | null {
  if (typeof window === 'undefined') return null;
  const value = (href ?? '').trim();
  if (!value || value.startsWith('#')) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  try {
    const url = new URL(value);
    return EXTERNAL_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Open a URL in the user's default browser.
 *
 * Inside the desktop shell the webview ignores the usual `target="_blank"`
 * contract, so `window.open` would spawn another app window instead of
 * handing the link to the system browser. The opener plugin does the handoff;
 * a plain browser build keeps using `window.open`.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (typeof window === 'undefined' || !url) return;
  if (isDesktopShell()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('plugin:opener|open_url', { url });
      return;
    } catch (error) {
      console.error('Failed to open the URL in the system browser:', error);
    }
  }
  // `window.open` cannot hand mail/tel URLs to the OS; assigning the location
  // does, without navigating the page away.
  if (/^(?:mailto|tel):/i.test(url)) {
    window.location.href = url;
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
