import { importProvidersFrom, inject, provideAppInitializer, provideZonelessChangeDetection } from '@angular/core';

import { AppComponent } from './app/app.component';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { BrowserModule, bootstrapApplication, provideClientHydration, withEventReplay } from '@angular/platform-browser';
import { withInterceptorsFromDi, provideHttpClient, withFetch } from '@angular/common/http';
import { provideMyConfig } from './app/my-config.providers';
import { injectSvgSprite } from './svg-sprite.const';
import { loadCommunityWidget } from '@julyware/community-widget';
import { LocalServerService } from './app/shared/local-server/local-server.service';
import { DocModelType } from './app/shared/model';
import {A2UI_RENDERER_CONFIG, A2uiRendererService, BasicCatalog, provideMarkdownRenderer} from '@a2ui/angular/v0_9';
import { IMAGE_CONFIG, LocationStrategy, PathLocationStrategy, PlatformLocation } from '@angular/common';
import {renderMarkdown} from '@a2ui/markdown-it';
import { routes } from './app/app.routes';
import { provideRouter } from '@angular/router';
import { Injectable } from '@angular/core';
import { TranslationService } from './app/shared/i18n/translation.service';

// The extension panel is a single page: it never uses routed urls, and any url other
// than index.html fails to load (extension pages have no server-side fallback). Let
// the router keep its state in memory and never touch the address bar, so reloading
// the panel always hits index.html. Web/SSR keeps the default path strategy.
@Injectable()
class PanelLocationStrategy extends PathLocationStrategy {
  constructor(platformLocation: PlatformLocation) {
    super(platformLocation);
  }

  override pushState(): void {
    // Intentionally does not write the address bar.
  }

  override replaceState(): void {
    // Intentionally does not write the address bar.
  }
}

const isExtensionPage = typeof location !== 'undefined' && location.protocol === 'chrome-extension:';

// SVG sprite 注入到 DOM（浏览器端）。服务端在 main.server.ts 的 app initializer 中
// 用 DOCUMENT 注入同一份 sprite，这样 SSR/预渲染的首屏 HTML 里就带有 symbol，
// `<use href="#icon-*">` 不会等到客户端脚本执行完才显示。重复调用会复用已存在的 sprite。
injectSvgSprite();

loadCommunityWidget().then(() => {
  // 此时 IIFE 已执行，可能已自动挂载到页面
});

// 👇 新增：定义启动函数
export function startAngularApp(
  doc?: DocModelType,
  fileName?: string,
  ao = false,
  serverUrl?: string,
  sessionlistView = true,
  onReady?: (api: import('./app/clover-api').CloverApi) => void,
) {
  const defaultConfig = {
    doc: doc,
    fileName: fileName,
    agentOnly: ao,
    serverUrl: serverUrl,
    sessionlistView: sessionlistView,
    onReady: onReady,
  };

  // console.log(environment)

  return bootstrapApplication(AppComponent, {
    providers: [
      provideMyConfig(defaultConfig),
      // Load the saved/browser locale before the first client render so the app
      // never paints translation keys (or the wrong language) and then swaps them.
      provideAppInitializer(() => inject(TranslationService).initialize().catch(error => {
        console.error('Failed to initialize translations:', error);
      })),
      // Desktop shell: learn the API origin before any view issues a request.
      provideAppInitializer(() => inject(LocalServerService).initFromHost()),
      provideZonelessChangeDetection(),
      provideRouter(routes),
      ...(isExtensionPage ? [{ provide: LocationStrategy, useClass: PanelLocationStrategy }] : []),
      importProvidersFrom(BrowserModule, FormsModule, ReactiveFormsModule),
      provideHttpClient(withFetch(), withInterceptorsFromDi()),
      provideClientHydration(withEventReplay()),
      {
        provide: A2UI_RENDERER_CONFIG,
        useValue: {
          catalogs: [new BasicCatalog()],
          actionHandler: (action: any) => {
            console.log('Action received:', action);
          },
        },
      },
      A2uiRendererService,
    provideMarkdownRenderer(renderMarkdown as any),
    {
      provide: IMAGE_CONFIG,
      useValue: {
        disableImageSizeWarning: true,
        disableImageLazyLoadWarning: true,
      },
    },
    ]
  }).catch(err => {
    console.log("00000000000000000000");
    console.error('Angular 应用初始化失败：', err);
    throw err; // 可选：让调用者能捕获错误
  });
}