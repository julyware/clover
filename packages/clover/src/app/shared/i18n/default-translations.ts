import type { TranslationDictionary } from './translation.service';
// Bundled so the very first render (including SSR) already shows real text
// instead of raw translation keys while the locale file is being fetched.
import defaultDictionary from '../../../../public/i18n/en-US.json';

export const DEFAULT_TRANSLATIONS: TranslationDictionary =
  defaultDictionary as TranslationDictionary;
