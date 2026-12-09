import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { TitlebarComponent } from './titlebar.component';

describe('TitlebarComponent', () => {
  it('does not monitor window state when controls are hidden', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await TestBed.configureTestingModule({
      imports: [TitlebarComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(TitlebarComponent);
    fixture.detectChanges();
    await Promise.resolve();

    expect(consoleError).not.toHaveBeenCalled();
    fixture.destroy();
    consoleError.mockRestore();
  });
});
