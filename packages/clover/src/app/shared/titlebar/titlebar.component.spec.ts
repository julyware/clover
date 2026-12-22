import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';

/**
 * 标题栏只在无边框的 Tauri 窗口里渲染，单测没有桌面运行时，
 * 这里把窗口 API 换成可断言的桩，避免真实调用抛错。
 */
vi.mock('@tauri-apps/api/window', () => {
  const currentWindow = {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    onResized: vi.fn(async () => () => {}),
  };
  return { getCurrentWindow: () => currentWindow };
});

import { TitlebarComponent } from './titlebar.component';
import { UpdateService } from '../update/update.service';

describe('TitlebarComponent', () => {
  async function createFixture() {
    await TestBed.configureTestingModule({
      imports: [TitlebarComponent],
      providers: [provideHttpClient()],
    }).compileComponents();
    const fixture = TestBed.createComponent(TitlebarComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('renders the window controls', async () => {
    const fixture = await createFixture();

    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('#btn-minimize')).toBeTruthy();
    expect(host.querySelector('#btn-maximize')).toBeTruthy();
    expect(host.querySelector('#btn-close')).toBeTruthy();
    fixture.destroy();
  });

  it('forwards control clicks to the window API', async () => {
    const fixture = await createFixture();

    const host: HTMLElement = fixture.nativeElement;
    (host.querySelector('#btn-minimize') as HTMLButtonElement).click();
    (host.querySelector('#btn-close') as HTMLButtonElement).click();

    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const currentWindow = getCurrentWindow() as unknown as {
      minimize: () => Promise<void>;
      close: () => Promise<void>;
    };
    expect(currentWindow.minimize).toHaveBeenCalled();
    expect(currentWindow.close).toHaveBeenCalled();
    fixture.destroy();
  });

  it('shows an icon-only download button with a hover tooltip once an update is available', async () => {
    const fixture = await createFixture();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('.titlebar-download-btn')).toBeNull();

    const updateService = TestBed.inject(UpdateService);
    updateService.availableUpdate.set({
      version: '3.7.0',
      installer: {
        name: 'Clover_3.7.0_x64-setup.exe',
        browser_download_url: 'https://example.com/Clover_3.7.0_x64-setup.exe',
      },
    });
    fixture.detectChanges();

    const button = host.querySelector('.titlebar-download-btn') as HTMLButtonElement;
    expect(button).toBeTruthy();
    expect(button.querySelector('.titlebar-download-icon')).toBeTruthy();
    expect(button.getAttribute('aria-label')).toContain('Clover_3.7.0_x64-setup.exe');
    expect(button.querySelector('.titlebar-download-tooltip')?.textContent).toContain(
      'Clover_3.7.0_x64-setup.exe',
    );
    fixture.destroy();
  });
});
