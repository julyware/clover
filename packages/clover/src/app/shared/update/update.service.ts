import { Injectable, signal } from '@angular/core';
import { APP_VERSION } from '../../../app-version';
import { describePlatform, selectInstallerAsset, type ReleaseAsset } from '../about-info';
import { openExternalUrl } from '../utils/external-link.util';

/** About 弹窗手动检测状态：idle / checking / upToDate / available / error。 */
export type UpdateCheckState = 'idle' | 'checking' | 'upToDate' | 'available' | 'error';

/** 后台自动检测到的新版本：标题栏用它决定是否显示下载图标。 */
export interface AvailableUpdate {
  version: string;
  installer: ReleaseAsset | null;
}

/** GitHub Releases latest 接口：版本号与安装包资源都从这里取，避免版本号写死。 */
const RELEASES_LATEST_URL = 'https://api.github.com/repos/julyware/clover/releases/latest';
const RELEASES_PAGE_URL = 'https://github.com/julyware/clover/releases/latest';

/**
 * 版本更新检查（应用内单例）。
 *
 * 标题栏在应用启动时自动在后台检测新版本；About 弹窗只在用户点击
 * 「检查更新」时检测，打开弹窗不会主动发起请求。两边共享同一次网络请求逻辑。
 */
@Injectable({ providedIn: 'root' })
export class UpdateService {
  /** 标题栏用：后台自动检测到的新版本；无新版本或未检测时为空。 */
  readonly availableUpdate = signal<AvailableUpdate | null>(null);
  /** About 弹窗用：手动检测状态。 */
  readonly checkState = signal<UpdateCheckState>('idle');
  /** 最新版本号（已从 tag_name 中剥离前缀），仅在 available 时有值。 */
  readonly latestVersion = signal('');
  /** 当前平台对应的安装包资源；未匹配到时为空，下载时回退到 Releases 页面。 */
  readonly latestInstaller = signal<ReleaseAsset | null>(null);
  /** OS + architecture of the machine the UI runs on, e.g. "Windows x86_64". */
  readonly platformLabel: string;

  private readonly userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  private pending: Promise<void> | null = null;

  constructor() {
    this.platformLabel = describePlatform(this.userAgent);
  }

  /** 启动时在后台静默检测一次，发现新版本就更新标题栏下载入口。 */
  checkInBackground(): void {
    if (typeof window === 'undefined') return;
    void this.fetchLatest()
      .then(({ latest, installer }) => {
        if (this.isNewerVersion(latest, APP_VERSION)) {
          this.availableUpdate.set({ version: latest, installer });
        }
      })
      .catch(error => {
        console.error('checkForUpdate failed:', error);
      });
  }

  /** About 弹窗手动检测；并发调用共享同一次请求。 */
  check(): Promise<void> {
    if (this.pending) return this.pending;
    this.checkState.set('checking');
    this.latestVersion.set('');
    this.latestInstaller.set(null);
    this.pending = this.runCheck().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** 清空 About 弹窗的检测结果（重新打开弹窗时回到未检测状态）。 */
  resetCheck(): void {
    this.checkState.set('idle');
    this.latestVersion.set('');
    this.latestInstaller.set(null);
  }

  /** 打开当前平台对应的安装包下载；未匹配到资源时退回 Releases 页面。 */
  openDownload(): void {
    const asset = this.availableUpdate()?.installer ?? this.latestInstaller();
    void openExternalUrl(asset ? asset.browser_download_url : RELEASES_PAGE_URL);
  }

  /** 在浏览器中打开 GitHub Releases 页面。 */
  openReleasesPage(): void {
    void openExternalUrl(RELEASES_PAGE_URL);
  }

  private async runCheck(): Promise<void> {
    try {
      const { latest, installer } = await this.fetchLatest();
      this.latestVersion.set(latest);
      this.latestInstaller.set(installer);
      if (this.isNewerVersion(latest, APP_VERSION)) {
        this.checkState.set('available');
        this.availableUpdate.set({ version: latest, installer });
      } else {
        this.checkState.set('upToDate');
        this.availableUpdate.set(null);
      }
    } catch (error) {
      console.error('checkForUpdate failed:', error);
      this.checkState.set('error');
    }
  }

  private async fetchLatest(): Promise<{ latest: string; installer: ReleaseAsset | null }> {
    const response = await fetch(RELEASES_LATEST_URL, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { tag_name?: string; assets?: ReleaseAsset[] };
    const latest = this.extractVersion(data.tag_name ?? '');
    if (!latest) throw new Error('invalid tag_name');
    return {
      latest,
      installer: selectInstallerAsset(data.assets ?? [], this.userAgent) ?? null,
    };
  }

  /** 从 tag（如 clover-desktop-v3.0.0）中提取 x.y.z 版本号。 */
  private extractVersion(tag: string): string {
    return tag.match(/\d+\.\d+\.\d+/)?.[0] ?? '';
  }

  /** 逐段比较版本号：latest 严格大于 current 时才返回 true。 */
  private isNewerVersion(latest: string, current: string): boolean {
    const a = latest.split('.').map(Number);
    const b = this.extractVersion(current).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (av > bv) return true;
      if (av < bv) return false;
    }
    return false;
  }
}
