import { Directive, HostListener } from '@angular/core';
import { externalUrlFromHref, openExternalUrl } from '../utils/external-link.util';

/**
 * Routes links inside rendered rich content (markdown messages, A2UI surfaces)
 * to the user's default browser instead of letting the webview navigate away.
 *
 * Markdown links come out of `FormatMessagePipe` as plain `<a href>`. In the
 * desktop shell a same-tab navigation would replace the whole app with the
 * linked page, and the webview ignores `target="_blank"`, so the click has to
 * be intercepted and handed to `openExternalUrl`.
 *
 * Attach it to the container of the rendered HTML: clicks bubble, so links
 * inserted later through `[innerHTML]` are covered without per-link wiring.
 */
@Directive({
  selector: '[appExternalLinks]',
  standalone: true
})
export class ExternalLinksDirective {
  @HostListener('click', ['$event'])
  onClick(event: MouseEvent): void {
    // A child renderer already handled this event.
    if (event.defaultPrevented || event.button !== 0) return;

    const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor || anchor.hasAttribute('download')) return;

    const href = (anchor.getAttribute('href') ?? '').trim();
    if (!href) return;
    // In-page anchors keep their default behaviour.
    if (href.startsWith('#')) return;

    event.preventDefault();
    // Relative / non-web hrefs are blocked instead of opened: the webview must
    // never navigate away, and there is no sensible external target either.
    const url = externalUrlFromHref(href);
    if (url) void openExternalUrl(url);
  }
}
