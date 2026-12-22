import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { TranslationService } from '../i18n/translation.service';
import { UpdateService } from '../update/update.service';

/**
 * 自定义标题栏（无边框 Tauri 窗口）。
 *
 * 贴在面板内容列顶部，右侧是窗口控制按钮（最小化 / 最大化 / 关闭）；检查更新
 * 发现新版本时，在控制按钮左侧显示一个下载图标按钮，悬停提示要下载的安装包。
 * 是否显示由 body 上的 `.tauri-frameless` 类通过 :host-context 控制：有原生标题栏时
 * 整段 display:none，不占布局高度。
 */
@Component({
  selector: 'app-titlebar',
  templateUrl: './titlebar.component.html',
  styleUrls: ['./titlebar.component.css'],
  standalone: true,
})
export class TitlebarComponent implements OnInit, OnDestroy {
  protected readonly updateService = inject(UpdateService);
  private readonly translations = inject(TranslationService);

  /** 下载按钮悬停提示：平台/下载文案 + 具体安装包文件名。 */
  protected readonly downloadTooltip = computed(() => {
    this.translations.revision();
    const installer = this.updateService.availableUpdate()?.installer ?? null;
    const label = installer
      ? this.translations.translate('dialogs.about.downloadFor', {
          platform: this.updateService.platformLabel,
        })
      : this.translations.translate('dialogs.about.download');
    return installer ? `${label} — ${installer.name}` : label;
  });

  protected readonly isMaximized = signal(false);
  private unlistenResize: UnlistenFn | undefined;
  private destroyed = false;

  ngOnInit(): void {
    void this.watchMaximizeState();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.unlistenResize?.();
  }

  private async watchMaximizeState(): Promise<void> {
    try {
      const unlisten = await getCurrentWindow().onResized(() => {
        void this.refreshMaximizeState();
      });
      if (this.destroyed) {
        unlisten();
      } else {
        this.unlistenResize = unlisten;
      }
      await this.refreshMaximizeState();
    } catch (error) {
      console.error('Failed to monitor window maximize state:', error);
    }
  }

  private async refreshMaximizeState(): Promise<void> {
    try {
      this.isMaximized.set(await getCurrentWindow().isMaximized());
    } catch (error) {
      console.error('Failed to read window maximize state:', error);
    }
  }

  protected onDownload(): void {
    this.updateService.openDownload();
  }

  protected async onMinimize(): Promise<void> {
    try {
      await getCurrentWindow().minimize();
    } catch (error) {
      console.error('Failed to minimize window:', error);
    }
  }

  protected async onToggleMaximize(): Promise<void> {
    try {
      await getCurrentWindow().toggleMaximize();
    } catch (error) {
      console.error('Failed to toggle maximize:', error);
    }
  }

  protected async onClose(): Promise<void> {
    try {
      await getCurrentWindow().close();
    } catch (error) {
      console.error('Failed to close window:', error);
    }
  }
}
