import { describe, expect, it } from 'vitest';
import { resolveLocale } from './locale.util';

describe('resolveLocale', () => {
  it('prefers an exact locale match', () => {
    expect(resolveLocale(['zh-cn', 'en-US'])).toBe('zh-CN');
  });

  it('falls back to the configured locale for the same language', () => {
    expect(resolveLocale(['en-AU'])).toBe('en-US');
  });

  it('resolves traditional Chinese environments to the traditional locale', () => {
    expect(resolveLocale(['zh-Hant-HK'])).toBe('zh-TW');
  });

  it('uses the default locale for unsupported languages and malformed values', () => {
    expect(resolveLocale(['xx-ZZ', 'not_a_locale'])).toBe('en-US');
  });
});
