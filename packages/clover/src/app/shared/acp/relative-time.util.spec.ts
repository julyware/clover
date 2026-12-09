import { describe, expect, it } from 'vitest';
import { formatRelativeTime } from './relative-time.util';

describe('formatRelativeTime', () => {
  it('uses localized labels for relative times and preserves the English compact form', () => {
    const twoMinutesAgo = Date.now() - 2 * 60_000;

    expect(formatRelativeTime(twoMinutesAgo, 'en-US')).toBe('2m');
    expect(formatRelativeTime(twoMinutesAgo, 'zh-CN')).toBe('2分钟前');
    expect(formatRelativeTime(Date.now(), 'zh-CN', '刚刚')).toBe('刚刚');
  });
});
