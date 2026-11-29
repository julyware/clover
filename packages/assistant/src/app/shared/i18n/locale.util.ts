export const DEFAULT_LOCALE = 'en-US';

export const LOCALE_STORAGE_KEY = 'clover_locale';

export const SUPPORTED_LOCALES = [
  'en-US',
  'en-GB',
  'zh-CN',
  'zh-TW',
  'ko-KR',
  'de-DE',
  'es-ES',
  'es-MX',
  'fr-FR',
  'fr-CA',
  'it-IT',
  'pt-BR',
  'pt-PT',
  'ja-JP',
  'hi-IN',
  'ar-SA',
  'ru-RU',
  'nl-NL',
  'tr-TR',
  'id-ID',
  'th-TH',
  'vi-VN',
  'pl-PL',
  'uk-UA',
  'sv-SE',
  'da-DK',
  'nb-NO',
  'fi-FI',
  'he-IL',
  'bn-BD',
] as const;

export type SupportedLocale = typeof SUPPORTED_LOCALES[number];

export const LOCALE_OPTIONS: ReadonlyArray<{ locale: SupportedLocale; label: string }> = [
  { locale: 'en-US', label: 'English (United States)' },
  { locale: 'en-GB', label: 'English (United Kingdom)' },
  { locale: 'zh-CN', label: '简体中文' },
  { locale: 'zh-TW', label: '繁體中文' },
  { locale: 'ko-KR', label: '한국어' },
  { locale: 'de-DE', label: 'Deutsch' },
  { locale: 'es-ES', label: 'Español (España)' },
  { locale: 'es-MX', label: 'Español (México)' },
  { locale: 'fr-FR', label: 'Français (France)' },
  { locale: 'fr-CA', label: 'Français (Canada)' },
  { locale: 'it-IT', label: 'Italiano' },
  { locale: 'pt-BR', label: 'Português (Brasil)' },
  { locale: 'pt-PT', label: 'Português (Portugal)' },
  { locale: 'ja-JP', label: '日本語' },
  { locale: 'hi-IN', label: 'हिन्दी' },
  { locale: 'ar-SA', label: 'العربية' },
  { locale: 'ru-RU', label: 'Русский' },
  { locale: 'nl-NL', label: 'Nederlands' },
  { locale: 'tr-TR', label: 'Türkçe' },
  { locale: 'id-ID', label: 'Bahasa Indonesia' },
  { locale: 'th-TH', label: 'ไทย' },
  { locale: 'vi-VN', label: 'Tiếng Việt' },
  { locale: 'pl-PL', label: 'Polski' },
  { locale: 'uk-UA', label: 'Українська' },
  { locale: 'sv-SE', label: 'Svenska' },
  { locale: 'da-DK', label: 'Dansk' },
  { locale: 'nb-NO', label: 'Norsk bokmål' },
  { locale: 'fi-FI', label: 'Suomi' },
  { locale: 'he-IL', label: 'עברית' },
  { locale: 'bn-BD', label: 'বাংলা' },
];

const LANGUAGE_DEFAULTS: Record<string, SupportedLocale> = {
  en: 'en-US',
  zh: 'zh-CN',
  ko: 'ko-KR',
  de: 'de-DE',
  es: 'es-ES',
  fr: 'fr-FR',
  it: 'it-IT',
  pt: 'pt-BR',
  ja: 'ja-JP',
  hi: 'hi-IN',
  ar: 'ar-SA',
  ru: 'ru-RU',
  nl: 'nl-NL',
  tr: 'tr-TR',
  id: 'id-ID',
  th: 'th-TH',
  vi: 'vi-VN',
  pl: 'pl-PL',
  uk: 'uk-UA',
  sv: 'sv-SE',
  da: 'da-DK',
  nb: 'nb-NO',
  fi: 'fi-FI',
  he: 'he-IL',
  bn: 'bn-BD',
};

export function isSupportedLocale(locale: string): locale is SupportedLocale {
  return SUPPORTED_LOCALES.some(supportedLocale => supportedLocale === locale);
}

function canonicalizeLocale(locale: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(locale)[0];
  } catch (error) {
    if (error instanceof RangeError) {
      return undefined;
    }
    throw error;
  }
}

export function resolveLocale(preferredLocales: readonly string[]): SupportedLocale {
  const canonicalLocales = preferredLocales
    .map(canonicalizeLocale)
    .filter((locale): locale is string => locale !== undefined);

  for (const locale of canonicalLocales) {
    const exactMatch = SUPPORTED_LOCALES.find(supportedLocale => supportedLocale === locale);
    if (exactMatch) {
      return exactMatch;
    }
  }

  for (const locale of canonicalLocales) {
    const parsedLocale = new Intl.Locale(locale);
    if (
      parsedLocale.language === 'zh' &&
      (parsedLocale.script === 'Hant' || ['TW', 'HK', 'MO'].includes(parsedLocale.region ?? ''))
    ) {
      return 'zh-TW';
    }

    const languageDefault = LANGUAGE_DEFAULTS[parsedLocale.language.toLowerCase()];
    if (languageDefault) {
      return languageDefault;
    }
  }

  return DEFAULT_LOCALE;
}
