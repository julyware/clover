import { Component, inject } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from './locale.util';
import { TranslatePipe } from './translate.pipe';
import { TranslationService } from './translation.service';

@Component({
  standalone: true,
  imports: [TranslatePipe],
  template: '@let revision = translationRevision(); {{ "File" | translate: revision }}',
})
class TranslationHostComponent {
  readonly translationRevision = inject(TranslationService).revision;
}

describe('TranslationService', () => {
  let service: TranslationService;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(TranslationService);
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
    localStorage.clear();
  });

  it('uses bundled default translations before the locale file loads', () => {
    // No HTTP flush yet: the first render must show translated text, never raw keys.
    expect(service.translate('app.hello', { value: 'Clover' })).toBe('hello Clover');
    expect(service.translate('app.missing')).toBe('app.missing');
  });

  it('loads the selected locale and translates keys with interpolation', async () => {
    const initialized = service.initialize();
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({
      File: 'File',
      app: {
        hello: 'hello {{value}}',
      },
    });
    await initialized;

    expect(service.translate('File')).toBe('File');
    expect(service.translate('app.hello', { value: 'Clover' })).toBe('hello Clover');
    expect(new TranslatePipe(service).transform('File')).toBe('File');
    expect(service.revision()).toBe(1);
  });

  it('refreshes pure translate bindings when the locale dictionary is applied', async () => {
    const fixture = TestBed.createComponent(TranslationHostComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.trim()).toBe('File');

    const initialized = service.initialize();
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({ File: 'File' });
    await initialized;
    expect(service.revision()).toBe(1);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.trim()).toBe('File');

    const change = service.setLocale('zh-CN');
    expect(service.revision()).toBe(1);
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({ File: 'File' });
    httpTesting.expectOne(request => request.url.endsWith('/i18n/zh-CN.json')).flush({ File: '文件' });
    await change;

    expect(service.revision()).toBe(2);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.trim()).toBe('文件');
  });

  it('returns the key when no translation exists', async () => {
    const initialized = service.initialize();
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({});
    await initialized;

    expect(service.translate('app.missing')).toBe('app.missing');
  });

  it('loads the saved locale during initialization', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    const initialized = service.initialize();
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({ File: 'File' });
    httpTesting.expectOne(request => request.url.endsWith('/i18n/zh-CN.json')).flush({ File: '文件' });
    await initialized;

    expect(service.locale()).toBe('zh-CN');
    expect(service.translate('File')).toBe('文件');
  });

  it('switches locales and fills missing translations from the default locale', async () => {
    const change = service.setLocale('zh-TW');
    expect(service.locale()).toBe('zh-TW');
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({
      File: 'File',
      app: { title: 'Translation Demo' },
    });
    httpTesting.expectOne(request => request.url.endsWith('/i18n/zh-TW.json')).flush({
      File: '檔案',
    });
    await change;

    expect(service.locale()).toBe('zh-TW');
    expect(service.translate('File')).toBe('檔案');
    expect(service.translate('app.title')).toBe('Translation Demo');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-TW');
  });

  it('restores a locale after a new service instance initializes', async () => {
    const change = service.setLocale('zh-CN');
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({
      File: 'File',
    });
    httpTesting.expectOne(request => request.url.endsWith('/i18n/zh-CN.json')).flush({
      File: '文件',
    });
    await change;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    const restoredService = TestBed.inject(TranslationService);
    const restoredHttp = TestBed.inject(HttpTestingController);
    const initialized = restoredService.initialize();
    restoredHttp.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({
      File: 'File',
    });
    restoredHttp.expectOne(request => request.url.endsWith('/i18n/zh-CN.json')).flush({
      File: '文件',
    });
    await initialized;

    expect(restoredService.locale()).toBe('zh-CN');
    expect(restoredService.translate('File')).toBe('文件');
    restoredHttp.verify();
  });

  it('uses the default locale when a selected locale file is missing', async () => {
    const change = service.setLocale('zh-TW');
    httpTesting.expectOne(request => request.url.endsWith('/i18n/en-US.json')).flush({
      File: 'File',
    });
    httpTesting.expectOne(request => request.url.endsWith('/i18n/zh-TW.json')).flush('', {
      status: 404,
      statusText: 'Not Found',
    });
    await change;

    expect(service.translate('File')).toBe('File');
  });
});
