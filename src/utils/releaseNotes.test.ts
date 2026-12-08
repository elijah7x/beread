import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCheckTimestamp,
  parseReleaseNotes,
  parseReleaseNotesDigest,
} from './releaseNotes';

describe('parseReleaseNotesDigest', () => {
  const bilingualBody = `
## v0.2.0

### English

#### Features
- Built-in version updater with staged installation
- Rolling diagnostics log viewer

#### Bug Fixes
- Fixed sidebar focus loss when switching documents

#### Improvements
- Reduced startup memory footprint

#### Thanks
- Thanks @alice for reporting the focus issue

### 简体中文

#### 新功能
- 新增内置版本更新与分阶段安装
- 新增滚动诊断日志查看器

#### 问题修复
- 修复切换文档时侧栏焦点丢失的问题

#### 优化改进
- 降低启动阶段内存占用

#### 致谢
- 感谢 @alice 反馈焦点问题
`;

  it('prefers Chinese section by default in bilingual release notes', () => {
    const digest = parseReleaseNotesDigest(bilingualBody);
    expect(digest.hasStructuredSections).toBe(true);
    expect(digest.features).toEqual([
      '新增内置版本更新与分阶段安装',
      '新增滚动诊断日志查看器',
    ]);
    expect(digest.fixes).toEqual(['修复切换文档时侧栏焦点丢失的问题']);
    expect(digest.improvements).toEqual(['降低启动阶段内存占用']);
    expect(digest.fallbackLines).toEqual([]);
  });

  it('extracts English section when preferLang is en', () => {
    const digest = parseReleaseNotesDigest(bilingualBody, 'en');
    expect(digest.hasStructuredSections).toBe(true);
    expect(digest.features).toEqual([
      'Built-in version updater with staged installation',
      'Rolling diagnostics log viewer',
    ]);
    expect(digest.fixes).toEqual([
      'Fixed sidebar focus loss when switching documents',
    ]);
    expect(digest.improvements).toEqual(['Reduced startup memory footprint']);
    expect(digest.fallbackLines).toEqual([]);
  });

  it('supports ### 中文 heading and falls back when preferred language is missing', () => {
    const zhOnly = `
### 中文
#### 新增
- 支持诊断摘要一键复制
`;
    const digest = parseReleaseNotesDigest(zhOnly, 'en');
    expect(digest.hasStructuredSections).toBe(true);
    expect(digest.features).toEqual(['支持诊断摘要一键复制']);
    expect(digest.fixes).toEqual([]);
    expect(digest.improvements).toEqual([]);
  });

  it('groups Added/Fixed/Changed and emoji-prefixed headings into the three buckets', () => {
    const body = `
### ✨ Added
- Added HTML block search

### 🐛 Fixed
- Fixed crash on empty frontmatter

### ⚡ Changed
- Improved large file scroll performance
`;
    const digest = parseReleaseNotesDigest(body);
    expect(digest.hasStructuredSections).toBe(true);
    expect(digest.features).toEqual(['Added HTML block search']);
    expect(digest.fixes).toEqual(['Fixed crash on empty frontmatter']);
    expect(digest.improvements).toEqual(['Improved large file scroll performance']);
    expect(digest.fallbackLines).toEqual([]);
  });

  it('filters Thanks, Contributors, and 致谢 sections out of both structured and fallback output', () => {
    const unstructuredWithThanks = `
- Refreshed default reading typography
- Tightened Shadow DOM sanitization

### Contributors
- @bob made their first contribution
- @carol reviewed the patch

### 致谢
- 感谢社区测试
`;
    const digest = parseReleaseNotesDigest(unstructuredWithThanks);
    expect(digest.hasStructuredSections).toBe(false);
    expect(digest.fallbackLines).toEqual([
      'Refreshed default reading typography',
      'Tightened Shadow DOM sanitization',
    ]);
  });

  it('falls back to fallbackLines when notes have no recognized structured headings', () => {
    const plain = `
Release 0.2.1 focuses on reliability.

- Keeps undo snapshots intact across external edits
- Polishes light/dark theme contrast

**Full Changelog**: https://github.com/example/beread/compare/v0.2.0...v0.2.1
`;
    const digest = parseReleaseNotesDigest(plain);
    expect(digest.hasStructuredSections).toBe(false);
    expect(digest.features).toEqual([]);
    expect(digest.fixes).toEqual([]);
    expect(digest.improvements).toEqual([]);
    expect(digest.fallbackLines).toEqual([
      'Release 0.2.1 focuses on reliability.',
      'Keeps undo snapshots intact across external edits',
      'Polishes light/dark theme contrast',
    ]);
  });

  it('returns empty digest for blank input', () => {
    expect(parseReleaseNotesDigest('')).toEqual({
      features: [],
      fixes: [],
      improvements: [],
      fallbackLines: [],
      hasStructuredSections: false,
    });
    expect(parseReleaseNotesDigest('   \n\t  ')).toEqual({
      features: [],
      fixes: [],
      improvements: [],
      fallbackLines: [],
      hasStructuredSections: false,
    });
  });

  it('handles promoted ## English / ## 简体中文 headings, maps Refinements, falls back to English when Chinese is missing, and never leaks language headers', () => {
    const promotedBilingual = `
<!-- beread-meta: {"build": 42} -->

## English

### New features
- Release channel switching across Stable, Preview, and Beta.

### Refinements
- Tighter credential redaction in diagnostics logs.

### Bug fixes
- Settings scrollbars hide automatically while idle.

## 简体中文

### 新功能
- 支持在 Stable、Preview 与 Beta 更新渠道间切换。

### 优化改进
- 诊断日志扩展凭据与路径脱敏规则。

### 问题修复
- 设置页面滚动条在静止时自动隐藏。
`;

    const zhDigest = parseReleaseNotes(promotedBilingual);
    expect(zhDigest.hasStructuredSections).toBe(true);
    expect(zhDigest.features).toEqual([
      '支持在 Stable、Preview 与 Beta 更新渠道间切换。',
    ]);
    expect(zhDigest.improvements).toEqual([
      '诊断日志扩展凭据与路径脱敏规则。',
    ]);
    expect(zhDigest.fixes).toEqual(['设置页面滚动条在静止时自动隐藏。']);
    expect(zhDigest.fallbackLines).toEqual([]);

    const enDigest = parseReleaseNotes(promotedBilingual, 'en');
    expect(enDigest.hasStructuredSections).toBe(true);
    expect(enDigest.features).toEqual([
      'Release channel switching across Stable, Preview, and Beta.',
    ]);
    expect(enDigest.improvements).toEqual([
      'Tighter credential redaction in diagnostics logs.',
    ]);
    expect(enDigest.fixes).toEqual([
      'Settings scrollbars hide automatically while idle.',
    ]);

    // Falls back gracefully to English when 简体中文 is absent or empty
    const englishOnlyWithEmptyZh = `
### English

#### New features
- One-click redacted diagnostics export.

#### Refinements
- Faster startup log housekeeping.

### 简体中文
`;
    const fallbackEn = parseReleaseNotes(englishOnlyWithEmptyZh);
    expect(fallbackEn.hasStructuredSections).toBe(true);
    expect(fallbackEn.features).toEqual(['One-click redacted diagnostics export.']);
    expect(fallbackEn.improvements).toEqual(['Faster startup log housekeeping.']);
    expect(fallbackEn.fallbackLines).toEqual([]);

    // Empty bilingual headers never leak "English" or "简体中文" into output
    const emptyHeaders = `
### English

### 简体中文
`;
    expect(parseReleaseNotes(emptyHeaders)).toEqual({
      features: [],
      fixes: [],
      improvements: [],
      fallbackLines: [],
      hasStructuredSections: false,
    });
  });
});

describe('formatBytes', () => {
  it('handles zero, negative, and non-finite inputs safely', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-128)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });

  it('formats byte, kilobyte, megabyte, and gigabyte ranges', () => {
    expect(formatBytes(1)).toBe('1 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(Math.round(12.4 * 1024))).toBe('12.4 KB');
    expect(formatBytes(Math.round(3.2 * 1024 * 1024))).toBe('3.2 MB');
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB');
  });

  it('promotes rounding boundary near 1024 KB to MB', () => {
    expect(formatBytes(1024 * 1024 - 1)).toBe('1.0 MB');
  });
});

describe('formatCheckTimestamp', () => {
  const now = new Date(2026, 10, 24, 14, 30, 0);

  it('handles null and invalid timestamps', () => {
    expect(formatCheckTimestamp(null, now)).toBe('从未检查');
    expect(formatCheckTimestamp('not-a-date', now)).toBe('从未检查');
  });

  it('formats recent, same-day, yesterday, and older dates in Chinese', () => {
    const justNow = new Date(now.getTime() - 20_000).toISOString();
    expect(formatCheckTimestamp(justNow, now)).toBe('刚刚');

    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
    expect(formatCheckTimestamp(fiveMinAgo, now)).toBe('5 分钟前');

    const earlierToday = new Date(2026, 10, 24, 9, 5, 0).toISOString();
    expect(formatCheckTimestamp(earlierToday, now)).toBe('今天 09:05');

    const yesterday = new Date(2026, 10, 23, 21, 15, 0).toISOString();
    expect(formatCheckTimestamp(yesterday, now)).toBe('昨天 21:15');

    const lastYear = new Date(2025, 4, 3, 12, 0, 0).toISOString();
    expect(formatCheckTimestamp(lastYear, now)).toBe('2025-05-03');
  });
});
