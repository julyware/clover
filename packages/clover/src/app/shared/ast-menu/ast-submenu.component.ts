import { Component, ElementRef, Input, OnDestroy, effect, model } from '@angular/core';

@Component({
  selector: 'div[ast-submenu]',
  templateUrl: './ast-submenu.component.html',
  styleUrls: ['./ast-submenu.component.css'],
  host: {
    '[style.display]': 'display',
    '[style]': 'positionStyle',
  },
})
export class AstSubmenuComponent implements OnDestroy {
  isOpen = model<boolean>(false);
  @Input() parentItem?: HTMLElement;
  @Input() submenuWidth: number = 200;

  positionStyle: string = '';
  display: string = 'none';

  /** 布局完成后的下一帧校准（首帧测量时子项内容/父菜单可能还没定稿）。 */
  private repositionFrame: number | null = null;
  /** 展开期间跟随父菜单的尺寸/滚动变化重新定位。 */
  private readonly menuObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.repositionIfOpen());
  private observedMenu: HTMLElement | null = null;
  private readonly onMenuScroll = () => this.repositionIfOpen();
  private readonly onWindowResize = () => this.repositionIfOpen();

  constructor(private elementRef: ElementRef) {
    effect(() => {
      const open = this.isOpen();
      if (open) {
        this.showAndPosition();
      } else {
        this.cancelScheduledPosition();
        this.stopObservingMenu();
        this.positionStyle = this.positionStyle.replace(/position:fixed/g, 'position:static');
        this.display = 'none';
      }
    });
  }

  onParentHover(): void {
    const wasOpen = this.isOpen();
    this.isOpen.set(true);
    // 父菜单收起后再打开时，子菜单组件实例仍然存活：若 isOpen 本来就还是 true，
    // 上面的 set 不会触发 effect，位置会沿用上一次的旧坐标。这里每次都重新测量，
    // 保证子菜单顶部始终与当前父项顶部对齐。
    if (wasOpen) {
      this.showAndPosition();
    }
  }

  onParentLeave(): void {
    this.isOpen.set(false);
  }

  onMouseEnter(): void {}

  onMouseLeave(): void {
    this.isOpen.set(false);
  }

  resetState(): void {
    this.isOpen.set(false);
  }

  /** 显示子菜单并重新测量位置；父菜单关闭后投影内容会被移出文档，此时跳过。 */
  private showAndPosition(): void {
    const el = this.nativeElement;
    if (!el.isConnected) return;
    // 先脱离文档流再测量：否则一次展开里它可能以 static 参与父菜单布局，
    // 把父菜单/父项撑高，测到的位置和最终布局不一致，顶部就会错位。
    el.style.position = 'fixed';
    this.display = 'block';
    el.style.display = 'block';
    this.computePosition();
    this.positionStyle = this.positionStyle.replace(/position:static/g, 'position:fixed');
    // 首次展开时子项内容可能还没完成布局，下一帧按最终布局再校准一次。
    this.schedulePositionCorrection();
    this.observeMenu();
  }

  private computePosition(): void {
    const el = this.nativeElement;
    const anchor = this.parentItem ?? el.parentElement;
    if (!anchor || !anchor.isConnected || !el.isConnected) return;

    const rect = anchor.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    // offsetHeight 为 0 表示子项内容尚未完成布局。此时不能用默认高度去裁剪视口，
    // 否则会把子菜单错误地顶到父项上方，造成一级/二级菜单顶部错位。
    const submenuHeight = el.offsetHeight;

    let left: number;
    if (rect.right + this.submenuWidth <= viewport.width) {
      left = rect.right;
    } else {
      left = rect.left - this.submenuWidth;
    }

    let top = rect.top;
    if (submenuHeight > 0 && top + submenuHeight > viewport.height) {
      top = viewport.height - submenuHeight - 8;
    }
    if (top < 0) {
      top = 8;
    }

    this.positionStyle = `position:fixed;left:${left}px;top:${top}px;`;
    el.style.position = 'fixed';
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  private schedulePositionCorrection(): void {
    if (this.repositionFrame !== null) return;
    this.repositionFrame = requestAnimationFrame(() => {
      this.repositionFrame = null;
      this.repositionIfOpen();
    });
  }

  private cancelScheduledPosition(): void {
    if (this.repositionFrame !== null) {
      cancelAnimationFrame(this.repositionFrame);
      this.repositionFrame = null;
    }
  }

  private repositionIfOpen(): void {
    if (!this.isOpen()) return;
    if (!this.nativeElement.isConnected) return;
    this.computePosition();
    this.positionStyle = this.positionStyle.replace(/position:static/g, 'position:fixed');
  }

  /** 父菜单内容异步增减（如登录态刷新）或滚动时，父项位置会变，展开中的子菜单要跟着走。 */
  private observeMenu(): void {
    const anchor = this.parentItem ?? this.nativeElement.parentElement;
    const menu = anchor?.parentElement ?? null;
    if (!menu || menu === this.observedMenu) return;
    this.stopObservingMenu();
    this.observedMenu = menu;
    menu.addEventListener('scroll', this.onMenuScroll, { passive: true });
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.onWindowResize, { passive: true });
    }
    this.menuObserver?.observe(menu);
  }

  private stopObservingMenu(): void {
    if (this.observedMenu) {
      this.observedMenu.removeEventListener('scroll', this.onMenuScroll);
      this.observedMenu = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onWindowResize);
    }
    this.menuObserver?.disconnect();
  }

  get nativeElement(): HTMLElement {
    return this.elementRef.nativeElement;
  }

  ngOnDestroy(): void {
    this.cancelScheduledPosition();
    this.stopObservingMenu();
  }
}
