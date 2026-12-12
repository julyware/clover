import { DOCUMENT } from '@angular/common';
import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { copyText } from '../clipboard.util';
import { isDesktopShell } from '../utils/external-link.util';

/**
 * 全局右键菜单状态。
 *
 * `text` 是**打开菜单那一刻**快照下来的选区文本：屏蔽原生菜单后，复制只能由
 * 我们自己提供，而菜单打开期间用户继续点击会清掉选区，实时读会读到空串。
 */
export interface ContextMenuState {
  readonly open: boolean;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

const CLOSED_STATE: ContextMenuState = { open: false, x: 0, y: 0, text: '' };

/** 菜单面板的标记类名，用于判定指针事件是否落在菜单内部。 */
export const CONTEXT_MENU_PANEL_CLASS = 'ast-context-menu-panel';

/**
 * 桌面外壳（Tauri）下的全局右键菜单。
 *
 * 浏览器与 WebView 的默认右键菜单在桌面应用里是「外来的」：它会暴露页面源码、
 * 后退/刷新等对应用无意义的项，WebView2 下还会盖在无边框窗口的自绘标题栏上。
 * 由于原生菜单无法裁剪菜单项，这里整体接管：
 *
 * - 仅在 {@link isDesktopShell} 为真时生效，浏览器里保留原生菜单（复制链接、
 *   检查元素等能力对网页版仍然有用）；
 * - `contextmenu` 事件在 document 冒泡阶段处理，组件自己的右键菜单如果已经
 *   `stopPropagation`，我们收不到事件；只 `preventDefault` 的，用
 *   `defaultPrevented` 兜住，不会出现「两套菜单同时出现」；
 * - 菜单内容由 {@link ContextMenuComponent} 渲染，服务只负责状态与复制动作。
 */
@Injectable({ providedIn: 'root' })
export class ContextMenuService implements OnDestroy {
  private readonly document = inject(DOCUMENT);
  private readonly stateSignal = signal<ContextMenuState>(CLOSED_STATE);

  /** 当前菜单状态，供菜单组件渲染。 */
  readonly state = this.stateSignal.asReadonly();

  private abort: AbortController | null = null;

  /** 幂等：宿主组件在 ngOnInit 里调用一次即可。 */
  install(): void {
    if (this.abort) return;
    const doc = this.document;
    const view = doc?.defaultView;
    // SSR / 非浏览器环境没有 defaultView，直接跳过（服务本身仍在注入图里）。
    if (!doc || !view) return;

    const controller = new AbortController();
    this.abort = controller;
    const { signal } = controller;

    doc.addEventListener('contextmenu', this.onContextMenu, { signal });
    doc.addEventListener('pointerdown', this.onPointerDown, { signal });
    doc.addEventListener('keydown', this.onKeyDown, { signal });
    view.addEventListener('resize', this.close, { signal });
    view.addEventListener('blur', this.close, { signal });
    // 滚动时菜单会脱离触发点，直接收起（capture 才能收到内部滚动容器的滚动）。
    doc.addEventListener('wheel', this.close, { signal, capture: true, passive: true });
  }

  ngOnDestroy(): void {
    this.abort?.abort();
    this.abort = null;
  }

  openAt(x: number, y: number, text: string): void {
    this.stateSignal.set({ open: true, x, y, text });
  }

  /** 菜单渲染完成、量到真实尺寸后由组件回调，把菜单挪回视口内。 */
  reposition(x: number, y: number): void {
    const state = this.stateSignal();
    if (!state.open) return;
    this.stateSignal.set({ ...state, x, y });
  }

  close = (): void => {
    if (this.stateSignal().open) {
      this.stateSignal.set(CLOSED_STATE);
    }
  };

  /** 复制打开菜单时的选区文本；无选区时返回 false（菜单项此时是禁用态）。 */
  async copySelection(): Promise<boolean> {
    const { text } = this.stateSignal();
    this.close();
    if (!text) return false;
    return copyText(text);
  }

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (!isDesktopShell()) return;
    // 组件自带的右键菜单已经接管（多数会 stopPropagation 收不到这里，
    // 少数只 preventDefault，靠这个标记区分），此时不要再叠一层全局菜单。
    if (event.defaultPrevented) return;

    event.preventDefault();

    const point = resolveMenuPoint(event);
    this.openAt(point.x, point.y, readSelectedText(this.document, event.target));
  };

  private readonly onPointerDown = (event: Event): void => {
    if (!this.stateSignal().open) return;
    const target = event.target;
    if (target instanceof Element && target.closest(`.${CONTEXT_MENU_PANEL_CLASS}`)) {
      return;
    }
    this.close();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.close();
    }
  };
}

/**
 * 取菜单弹出坐标。
 *
 * 键盘唤起（Shift+F10 / 菜单键）时 `clientX/clientY` 都是 0，直接用会弹到左上角，
 * 这里退化成触发元素左上角的一点。
 */
function resolveMenuPoint(event: MouseEvent): { x: number; y: number } {
  if (event.clientX || event.clientY) {
    return { x: event.clientX, y: event.clientY };
  }
  const element = event.target instanceof Element ? event.target : null;
  const rect = element?.getBoundingClientRect();
  if (!rect) return { x: 0, y: 0 };
  return { x: rect.left + Math.min(24, rect.width / 2), y: rect.top + Math.min(24, rect.height / 2) };
}

/**
 * 读右键位置上的选中文本。
 *
 * 输入框走 `selectionStart/End`（`window.getSelection()` 读不到 input 内部选区）；
 * 其余走 DOM 选区，并要求选区与右键目标有交集 —— 否则在别处还有旧选区时，
 * 右键任意空白都会把那段旧内容复制走。
 */
function readSelectedText(doc: Document, target: EventTarget | null): string {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = target.selectionStart ?? 0;
    const end = target.selectionEnd ?? 0;
    return end > start ? target.value.slice(start, end) : '';
  }

  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed) return '';
  const text = selection.toString();
  if (!text) return '';

  if (!(target instanceof Node)) return text;
  const related = (node: Node | null): boolean =>
    !!node && (target.contains(node) || node.contains(target));
  return related(selection.anchorNode) || related(selection.focusNode) ? text : '';
}
