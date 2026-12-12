import { Component, ElementRef, effect, inject, signal, viewChild } from '@angular/core';
import { TranslationService } from '../i18n/translation.service';
import { TranslatePipe } from '../i18n/translate.pipe';
import { CONTEXT_MENU_PANEL_CLASS, ContextMenuService } from './context-menu.service';

/**
 * 全局右键菜单面板。
 *
 * 挂在 app-root 末尾，不参与任何面板的布局：`position: fixed` 的宿主铺满视口且
 * `pointer-events: none`，只有面板本身可交互，因此任何位置右键都能弹在正确坐标，
 * 也不会挡住底下的内容。
 */
@Component({
  selector: 'ast-context-menu',
  templateUrl: './context-menu.component.html',
  styleUrls: ['./context-menu.component.css'],
  standalone: true,
  imports: [TranslatePipe],
})
export class ContextMenuComponent {
  protected readonly service = inject(ContextMenuService);
  protected readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  protected readonly panelClass = CONTEXT_MENU_PANEL_CLASS;

  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  /** 先按触发点定位，量到面板真实尺寸后再做视口内收边。 */
  protected readonly position = signal({ left: 0, top: 0 });

  private clampTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const state = this.service.state();
      if (!state.open) return;
      this.position.set({ left: state.x, top: state.y });
      this.scheduleClamp();
    });
  }

  protected onCopy(): void {
    void this.service.copySelection();
  }

  /** 在菜单面板上再右键：菜单原地不动，也不让原生菜单冒出来盖住它。 */
  protected onPanelContextMenu(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  /**
   * 面板内容是 `@if` 才创建的，effect 跑的时候可能还量不到；放到宏任务里等
   * 变更检测把 DOM 落盘后再量，避免读到 0 宽高。
   */
  private scheduleClamp(): void {
    if (typeof window === 'undefined') return;
    if (this.clampTimer !== null) clearTimeout(this.clampTimer);
    this.clampTimer = setTimeout(() => {
      this.clampTimer = null;
      const element = this.panel()?.nativeElement;
      if (!element) return;

      const state = this.service.state();
      if (!state.open) return;

      const rect = element.getBoundingClientRect();
      // 用 offsetWidth/Height（布局尺寸）而不是 rect：面板入场有 scale 动画，
      // rect 量到的是缩放中的尺寸，会让收边少算几个像素。
      const width = element.offsetWidth || rect.width;
      const height = element.offsetHeight || rect.height;
      const margin = 8;
      const left = Math.min(Math.max(margin, state.x), Math.max(margin, window.innerWidth - width - margin));
      const top = Math.min(Math.max(margin, state.y), Math.max(margin, window.innerHeight - height - margin));
      if (left !== state.x || top !== state.y) {
        this.service.reposition(left, top);
      }
    }, 0);
  }
}
