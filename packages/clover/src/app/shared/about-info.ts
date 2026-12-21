/**
 * Best-effort OS + CPU architecture label for the About dialog, e.g.
 * "Windows x86_64". Parsed from the user agent because the UI also runs in a
 * plain browser, where the desktop shell's own platform query is unavailable.
 * Browsers keep reporting "Intel Mac OS X" on Apple silicon for compatibility,
 * so arch can be wrong there; the label only needs to be informative.
 */
export function describePlatform(userAgent: string): string {
  const { os, arch } = parsePlatform(userAgent);
  return arch ? `${os} ${arch}` : os;
}

/** A GitHub release asset, matching the fields returned by the Releases API. */
export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

function parsePlatform(userAgent: string): { os: string; arch: string } {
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

  return { os, arch };
}

/**
 * Pick the installer asset for the current platform from a GitHub release.
 *
 * Tauri names bundles after the product name and target arch, e.g.
 * `Clover_3.6.3_x64-setup.exe`, `Clover_3.6.3_aarch64.dmg`,
 * `Clover_3.6.3_amd64.deb`. Higher scores win, preferring an installer
 * format first and the matching architecture second.
 */
export function selectInstallerAsset(
  assets: readonly ReleaseAsset[],
  userAgent: string,
): ReleaseAsset | undefined {
  const { os, arch } = parsePlatform(userAgent);
  let best: { asset: ReleaseAsset; score: number } | undefined;

  for (const asset of assets) {
    const name = asset.name.toLowerCase();
    let score = 0;

    if (os === 'Windows') {
      if (name.endsWith('-setup.exe')) score = 30;
      else if (name.endsWith('.exe')) score = 25;
      else if (name.endsWith('.msi')) score = 20;
      if (!score) continue;
      if (arch === 'arm64' && /(arm64|aarch64)/.test(name)) score += 5;
      else if (arch === 'x86_64' && /(x64|amd64|x86_64)/.test(name)) score += 5;
    } else if (os === 'macOS') {
      if (name.endsWith('.dmg')) score = 30;
      else if (name.endsWith('.pkg')) score = 25;
      if (!score) continue;
      if (arch === 'arm64' && /(aarch64|arm64)/.test(name)) score += 5;
      else if (arch === 'x86_64' && /(x64|x86_64|amd64)/.test(name)) score += 5;
    } else if (os === 'Linux') {
      if (name.endsWith('.deb')) score = 30;
      else if (name.endsWith('.appimage')) score = 25;
      else if (name.endsWith('.rpm')) score = 20;
      if (!score) continue;
      if (arch === 'arm64' && /(arm64|aarch64)/.test(name)) score += 5;
      else if (arch === 'x86_64' && /(amd64|x86_64|x64)/.test(name)) score += 5;
    } else {
      return undefined;
    }

    if (!best || score > best.score) best = { asset, score };
  }

  return best?.asset;
}
