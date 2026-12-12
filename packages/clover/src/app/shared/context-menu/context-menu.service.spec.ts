import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextMenuService } from './context-menu.service';

/** 桌面外壳的探测标记，与 `isDesktopShell()` 读取的是同一个全局。 */
const TAURI_GLOBAL = '__TAURI_INTERNALS__';

function setDesktopShell(enabled: boolean): void {
  const target = window as unknown as Record<string, unknown>;
  if (enabled) {
    target[TAURI_GLOBAL] = { invoke: async () => undefined };
  } else {
    delete target[TAURI_GLOBAL];
  }
}

function rightClick(target: Element, x = 120, y = 90): MouseEvent {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y });
  target.dispatchEvent(event);
  return event;
}

function selectContents(node: Node): void {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom does not expose a document selection');
  selection.removeAllRanges();
  selection.addRange(range);
}

describe('ContextMenuService', () => {
  let service: ContextMenuService;
  let host: HTMLElement;

  beforeEach(() => {
    setDesktopShell(true);
    host = document.createElement('div');
    host.textContent = 'hello clover';
    document.body.appendChild(host);

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    service = TestBed.inject(ContextMenuService);
    service.install();
  });

  afterEach(() => {
    service.ngOnDestroy();
    setDesktopShell(false);
    host.remove();
    document.getSelection()?.removeAllRanges();
  });

  it('suppresses the native menu and opens its own inside the desktop shell', () => {
    selectContents(host);

    const event = rightClick(host);

    expect(event.defaultPrevented).toBe(true);
    expect(service.state()).toEqual({ open: true, x: 120, y: 90, text: 'hello clover' });
  });

  it('keeps the native menu in a plain browser build', () => {
    setDesktopShell(false);
    selectContents(host);

    const event = rightClick(host);

    expect(event.defaultPrevented).toBe(false);
    expect(service.state().open).toBe(false);
  });

  it('leaves the event alone when a component already owns the context menu', () => {
    selectContents(host);
    const localMenu = (event: Event) => event.preventDefault();
    host.addEventListener('contextmenu', localMenu);

    rightClick(host);

    host.removeEventListener('contextmenu', localMenu);
    // 组件自己弹了菜单，全局菜单不能再叠一层。
    expect(service.state().open).toBe(false);
  });

  it('reads the selection of input and textarea elements', () => {
    const input = document.createElement('input');
    input.value = 'abcdef';
    document.body.appendChild(input);
    input.setSelectionRange(1, 4);

    rightClick(input);

    expect(service.state().text).toBe('bcd');
    input.remove();
  });

  it('ignores a stale selection that does not overlap the clicked node', () => {
    selectContents(host);
    const elsewhere = document.createElement('span');
    elsewhere.textContent = 'unrelated';
    document.body.appendChild(elsewhere);

    rightClick(elsewhere);

    expect(service.state().open).toBe(true);
    expect(service.state().text).toBe('');
    elsewhere.remove();
  });

  it('keeps Copy enabled when the selection spans several elements', () => {
    // 从第一段拖到第二段：anchor 停在第一个元素里，右键却落在第二个元素上。
    const first = document.createElement('p');
    first.textContent = 'alpha';
    const second = document.createElement('p');
    second.textContent = 'beta';
    document.body.append(first, second);

    const range = document.createRange();
    range.setStart(first.firstChild!, 0);
    range.setEnd(second.firstChild!, 2);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    rightClick(second);

    expect(service.state().text).toBe('alphabe');
    first.remove();
    second.remove();
  });

  it('keeps Copy disabled when the click misses the selection', () => {
    const first = document.createElement('p');
    first.textContent = 'alpha';
    const second = document.createElement('p');
    second.textContent = 'beta';
    document.body.append(first, second);

    const range = document.createRange();
    range.selectNodeContents(first);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    rightClick(second);

    expect(service.state().text).toBe('');
    first.remove();
    second.remove();
  });

  it('closes on an outside pointerdown and on Escape', () => {
    selectContents(host);
    rightClick(host);

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(service.state().open).toBe(false);

    rightClick(host);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(service.state().open).toBe(false);
  });

  it('keeps the menu open when the pointerdown lands inside its own panel', () => {
    selectContents(host);
    rightClick(host);

    const panel = document.createElement('div');
    panel.className = 'ast-context-menu-panel';
    document.body.appendChild(panel);
    panel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

    expect(service.state().open).toBe(true);
    panel.remove();
  });

  it('copies the snapshotted selection and then closes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    selectContents(host);
    rightClick(host);

    await expect(service.copySelection()).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello clover');
    expect(service.state().open).toBe(false);
  });

  it('does nothing to copy without a selection', async () => {
    rightClick(host);

    await expect(service.copySelection()).resolves.toBe(false);
  });
});
