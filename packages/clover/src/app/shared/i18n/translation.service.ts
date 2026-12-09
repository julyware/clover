import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, PLATFORM_ID, signal } from '@angular/core';
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  LOCALE_STORAGE_KEY,
  resolveLocale,
  SupportedLocale,
} from './locale.util';
import { DEFAULT_TRANSLATIONS } from './default-translations';

export type TranslationParams = Record<string, string | number | boolean>;

export type TranslationValue = string | TranslationDictionary;
export interface TranslationDictionary {
  [key: string]: TranslationValue;
}

function isTranslationDictionary(value: unknown): value is TranslationDictionary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every(item =>
    typeof item === 'string' || isTranslationDictionary(item));
}

@Injectable({ providedIn: 'root' })
export class TranslationService {
  private readonly http = inject(HttpClient);
  private readonly document = inject(DOCUMENT);
  private readonly platformId = inject(PLATFORM_ID);
  // Seeded with the bundled default locale so translate() never falls back to
  // raw keys on the first render (SSR or before the HTTP locale load finishes).
  private readonly dictionary = signal<TranslationDictionary>(DEFAULT_TRANSLATIONS);
  private readonly revisionState = signal(0);
  private readonly localeState = signal<SupportedLocale>(DEFAULT_LOCALE);
  readonly locale = this.localeState.asReadonly();
  readonly revision = this.revisionState.asReadonly();
  private initialization?: Promise<void>;
  private requestGeneration = 0;
  private appliedLocale: SupportedLocale = DEFAULT_LOCALE;

  initialize(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) {
      return Promise.resolve();
    }

    if (!this.initialization) {
      this.initialization = this.applyLocale(this.initialLocale(), false);
    }

    return this.initialization;
  }

  setLocale(locale: string): Promise<void> {
    if (!isSupportedLocale(locale)) {
      return Promise.reject(new Error(`Unsupported locale: ${locale}`));
    }

    return this.applyLocale(locale, true);
  }

  translate(key: string, params?: TranslationParams): string {
    const value = this.findTranslation(key);
    if (typeof value !== 'string') {
      return key;
    }

    return value.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (placeholder, name: string) => {
      const replacement = params?.[name];
      return replacement === undefined ? placeholder : String(replacement);
    });
  }

  private findTranslation(key: string): TranslationValue | undefined {
    const dictionary = this.dictionary();
    const directMatch = dictionary[key];
    if (directMatch !== undefined) {
      return directMatch;
    }

    return key.split('.').reduce<TranslationValue | undefined>((value, segment) => {
      if (typeof value !== 'object' || value === null) {
        return undefined;
      }
      return value[segment];
    }, dictionary);
  }

  private initialLocale(): SupportedLocale {
    if (typeof localStorage !== 'undefined') {
      const savedLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (savedLocale && isSupportedLocale(savedLocale)) {
        return savedLocale;
      }
    }

    const browserLocales = typeof navigator === 'undefined'
      ? []
      : [...navigator.languages, navigator.language];
    return resolveLocale(browserLocales);
  }

  private async applyLocale(locale: SupportedLocale, persist: boolean): Promise<void> {
    const generation = ++this.requestGeneration;
    this.localeState.set(locale);

    try {
      const fallbackPromise = locale === DEFAULT_LOCALE
        ? Promise.resolve({})
        : this.fetchLocale(DEFAULT_LOCALE);
      const [fallback, selected] = await Promise.all([
        fallbackPromise,
        this.fetchLocale(locale),
      ]);

      if (generation !== this.requestGeneration) {
        return;
      }

      if (persist && typeof localStorage !== 'undefined') {
        localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      }

      this.dictionary.set(mergeTranslationDictionaries(fallback, selected));
      this.revisionState.update(revision => revision + 1);
      this.appliedLocale = locale;
    } catch (error) {
      if (generation === this.requestGeneration) {
        this.localeState.set(this.appliedLocale);
      }
      throw error;
    }
  }

  private async fetchLocale(locale: SupportedLocale): Promise<TranslationDictionary> {
    try {
      const response = await new Promise<unknown>((resolve, reject) => {
        const url = new URL(`i18n/${locale}.json`, this.document.baseURI).toString();
        this.http.get<unknown>(url).subscribe({
          next: resolve,
          error: reject,
        });
      });

      if (!isTranslationDictionary(response)) {
        throw new Error(`Translation file for ${locale} must contain a JSON object of strings.`);
      }

      return response;
    } catch (error) {
      if (locale !== DEFAULT_LOCALE && error instanceof HttpErrorResponse && error.status === 404) {
        return {};
      }

      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load translations for ${locale}: ${detail}`);
    }
  }
}

function mergeTranslationDictionaries(
  fallback: TranslationDictionary,
  selected: TranslationDictionary,
): TranslationDictionary {
  const merged: TranslationDictionary = { ...fallback };

  for (const [key, value] of Object.entries(selected)) {
    const fallbackValue = fallback[key];
    merged[key] = typeof value === 'string'
      ? value
      : mergeTranslationDictionaries(
          typeof fallbackValue === 'object' ? fallbackValue : {},
          value,
        );
  }

  return merged;
}
