/**
 * Best-effort OS + CPU architecture label for the About dialog, e.g.
 * "Windows x86_64". Parsed from the user agent because the UI also runs in a
 * plain browser, where the desktop shell's own platform query is unavailable.
 * Browsers keep reporting "Intel Mac OS X" on Apple silicon for compatibility,
 * so arch can be wrong there; the label only needs to be informative.
 */
export function describePlatform(userAgent: string): string {
  const ua = userAgent || '';

  const os =
    /Windows/i.test(ua) ? 'Windows' :
    /Android/i.test(ua) ? 'Android' :
    /iPhone|iPad|iPod/i.test(ua) ? 'iOS' :
    /Mac OS X|Macintosh/i.test(ua) ? 'macOS' :
    /CrOS/i.test(ua) ? 'ChromeOS' :
    /Linux/i.test(ua) ? 'Linux' :
    'Unknown';

  const arch =
    /arm64|aarch64/i.test(ua) ? 'arm64' :
    /x86_64|x64|Win64|WOW64|amd64/i.test(ua) ? 'x86_64' :
    /i686|i386/i.test(ua) ? 'x86' :
    /arm/i.test(ua) ? 'arm' :
    '';

  return arch ? `${os} ${arch}` : os;
}
