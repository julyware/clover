import { AfterViewChecked, Component, ElementRef, EventEmitter, OnDestroy, OnInit, Output, contentChildren, effect, input, model } from '@angular/core';
import { AstSubmenuComponent } from './ast-submenu.component';

@Component({
  selector: 'div[ast-menu]',
  templateUrl: './ast-menu.component.html',
  styleUrls: ['./ast-menu.component.css'],
  host: {
    'class': 'custom-scroll',
    '[style.display]': 'display',
    '[style]': 'positionStyle',
    '[style.width.px]': 'width',
    '(mouseenter)': 'onMouseenterMenu($event)',
    '(mouseleave)': 'onMouseleaveMenu($event)'
  },
})
export class AstMenuComponent implements OnInit, OnDestroy, AfterViewChecked {
  isOpen = model<boolean>(false); // 菜单打开状态
  // 菜单触发元素位置信息（信号输入：菜单已打开时再次右键，effect 能感知新坐标并重新定位）
  menuInitiator = input<DOMRect | undefined>(undefined);
  @Output() mouseentermenu = new EventEmitter<MouseEvent>();
  @Output() mouseleavemenu = new EventEmitter<MouseEvent>();

  horizontalOffset = input<number | undefined>(undefined);
  verticalOffset = input<number | undefined>(undefined);

  positionStyle: string = '';
  // 高36px，参考 .ast-menu-every-item
  /** 菜单宽度（px），默认 240；菜单项文案较长时可传入更大的值避免换行。 */
  menuWidth = input<number | undefined>(undefined);
  display: string | null = null;

  get width(): number {
    return this.menuWidth() ?? 240;
  }

  /** 菜单内投影的二级菜单，菜单收起时统一复位，避免下次打开沿用旧的展开状态/坐标。 */
  private readonly submenus = contentChildren(AstSubmenuComponent, { descendants: true });

  /** 当前打开菜单的触发元素矩形，用于投影完成后的复测。 */
  private openInitiator: DOMRect | undefined;
  /** 已打开但尚未按真实高度定位的菜单（内容要等 Angular 投影进 DOM 才测量得到）。 */
  private needsMeasure = false;

  documentClickHandler = (e: any) => {
    if (this.isOpen()) {
      const target = e.target as HTMLElement;
      if (this.elementRef.nativeElement.contains(target)) {
        return;
      }
      const submenus = this.elementRef.nativeElement.querySelectorAll('[ast-submenu]');
      for (const submenu of submenus) {
        if (submenu.contains(target)) {
          return;
        }
      }
      this.closeMenu();
    }
  };

  windowBlurHandler = (e: any) => {
    e.preventDefault();
    if (this.isOpen()) {
      const relatedTarget = e.relatedTarget as HTMLElement;
      if (relatedTarget && this.elementRef.nativeElement.contains(relatedTarget)) {
        return;
      }
      const submenus = this.elementRef.nativeElement.querySelectorAll('[ast-submenu]');
      for (const submenu of submenus) {
        if (submenu.contains(relatedTarget)) {
          return;
        }
      }
      this.closeMenu();
    }
  };

  constructor(private elementRef: ElementRef) {
    effect(() => {
      const open = this.isOpen();
      if (open) {
        const menuInitiator = this.menuInitiator();
        if (!menuInitiator) {
          return;
        }
        // 先按旧规则摆一个临时位置，真实方向等到 ngAfterViewChecked 里再定：
        // 菜单内容是投影进来的，弹出前还不在 DOM 里，此刻量出来的高度是 0。
        this.openInitiator = menuInitiator;
        this.positionStyle = this.buildPositionStyle(menuInitiator, this.provisionalVertical(menuInitiator));
        this.display = 'block';
        this.applyPositionStyle();
        this.needsMeasure = true;
      } else {
        this.closeSubmenus();
        this.positionStyle = this.positionStyle.replace(/position:fixed/g, 'position:static').replace(/(block|flex|flex-inline)/g, 'none');
        this.display = 'none';
        this.openInitiator = undefined;
        this.needsMeasure = false;
      }
    });
  }

  ngOnInit() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    // 监听文档点击事件以关闭菜单（如果点击不在菜单上
    document.addEventListener('click', this.documentClickHandler);
    // 浏览器窗口之外点击鼠标，浏览器内部右键菜单响应关闭事件
    window.addEventListener('blur', this.windowBlurHandler);
  }

  closeMenu() {
    this.closeSubmenus();
    this.display = 'none';
    this.isOpen.set(false);
  }

  private closeSubmenus(): void {
    for (const submenu of this.submenus()) {
      submenu.resetState();
    }
  }

  private getHorizontalComputed(menuInitiator: DOMRect) {
    let offset = this.horizontalOffset() ?? (menuInitiator.left == menuInitiator.right ? 10 : 10);
    return (window.innerWidth - menuInitiator.left) > this.width ? "left:" + (menuInitiator.left + offset) : "right:" + (window.innerWidth - menuInitiator.left - menuInitiator.width);
  }

  /**
   * 投影完成后按真实高度定位。
   *
   * 菜单内容是父模板投影进来的，弹出前 host 里没有子节点（offsetHeight 只有
   * 边框高度），所以测量必须放在本视图刷新之后；ngAfterViewChecked 正好在这一
   * 帧绘制前，改完位置不会闪。
   */
  ngAfterViewChecked(): void {
    if (!this.needsMeasure) return;
    const menuInitiator = this.openInitiator;
    if (!menuInitiator) {
      this.needsMeasure = false;
      return;
    }

    const host = this.elementRef.nativeElement as HTMLElement;
    // 内容还没投影进来（或菜单本来就是空的）：保留标记，下一次变更检测再试，
    // 期间沿用临时位置。
    if (host.offsetHeight <= 2) {
      return;
    }

    this.needsMeasure = false;
    this.positionStyle = this.buildPositionStyle(
      menuInitiator,
      this.getVerticalComputed(menuInitiator, host.offsetHeight),
    );
    this.applyPositionStyle();
  }

  /** 组装内联定位样式（横向 + 纵向 + 必要时的高度上限）。 */
  private buildPositionStyle(
    menuInitiator: DOMRect,
    vertical: { anchor: string; maxHeight: number | null },
  ): string {
    const horizontalComputed = this.getHorizontalComputed(menuInitiator);
    return 'position:fixed;' + horizontalComputed + 'px;' + vertical.anchor + 'px;'
      + (vertical.maxHeight === null ? '' : 'max-height:' + vertical.maxHeight + 'px;');
  }

  /**
   * 直接写一次内联样式：宿主绑定可能已经执行过，只改字段要等下一次变更检测，
   * 而这正是测量 / 绘制之间的空档。
   */
  private applyPositionStyle(): void {
    (this.elementRef.nativeElement as HTMLElement).style.cssText =
      'display:block;width:' + this.width + 'px;' + this.positionStyle;
  }

  /**
   * 纵向定位：菜单不能跑出视口。
   *
   * 只有菜单「实测高度」能放得下时才向下弹出——此前固定按 3 行（3 * 36）估算，
   * 两行文案的菜单（例如设置页的登录方式列表）会在窗口底部被裁掉；放不下就
   * 向上弹，两边都放不下时取空间更大的一侧并限制 max-height，让菜单内部滚动。
   */
  private getVerticalComputed(
    menuInitiator: DOMRect,
    menuHeight: number,
  ): { anchor: string; maxHeight: number | null } {
    let offset = this.verticalOffset() ?? (menuInitiator.top == menuInitiator.bottom ? 5 : 30);
    // 与视口边缘留出的安全距离
    const margin = 8;
    const spaceBelow = window.innerHeight - menuInitiator.top - offset - margin;
    const spaceAbove = menuInitiator.top - margin;
    const fitsBelow = menuHeight <= spaceBelow;
    const fitsAbove = menuHeight <= spaceAbove;

    if (fitsBelow || (!fitsAbove && spaceBelow >= spaceAbove)) {
      return {
        anchor: "top:" + (menuInitiator.top + offset),
        maxHeight: fitsBelow ? null : Math.max(spaceBelow, 0),
      };
    }
    // 向上弹出：菜单底边贴着触发元素顶边。
    return {
      anchor: "bottom:" + (window.innerHeight - menuInitiator.top),
      maxHeight: fitsAbove ? null : Math.max(spaceAbove, 0),
    };
  }

  /** 测量前使用的旧规则（3 行放得下就向下），只作为临时位置。 */
  private provisionalVertical(menuInitiator: DOMRect): { anchor: string; maxHeight: number | null } {
    let offset = this.verticalOffset() ?? (menuInitiator.top == menuInitiator.bottom ? 5 : 30);
    return (window.innerHeight - menuInitiator.top) > 3 * 36
      ? { anchor: "top:" + (menuInitiator.top + offset), maxHeight: null }
      : { anchor: "bottom:" + (window.innerHeight - menuInitiator.top), maxHeight: null };
  }

  onMouseenterMenu(event: MouseEvent) {
    this.mouseentermenu.emit(event);
  }

  onMouseleaveMenu(event: MouseEvent) {
    this.mouseleavemenu.emit(event);
  }

  ngOnDestroy(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    // 组件销毁时，务必移除事件监听器
    document.removeEventListener('click', this.documentClickHandler);
    window.removeEventListener('blur', this.windowBlurHandler);
  }
}
