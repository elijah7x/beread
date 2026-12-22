import { t } from '../i18n';

export interface ReleaseNotesDigest {
  features: string[];
  fixes: string[];
  improvements: string[];
  fallbackLines: string[];
  hasStructuredSections: boolean;
}

type LangKey = 'zh' | 'en';
type BucketCategory = 'features' | 'fixes' | 'improvements';
type SectionCategory = BucketCategory | 'ignored';

interface ParsedHeading {
  level: number;
  title: string;
}

interface DigestBucket {
  hasNonEmptyLine: boolean;
  features: string[];
  fixes: string[];
  improvements: string[];
  fallbackCandidates: string[];
  currentCategory: SectionCategory | null;
  ignoredHeadingLevel: number | null;
}

const ENGLISH_HEADING_RE = /^(?:english(?:\s+release\s+notes|\s+notes)?|en)$/i;
const CHINESE_HEADING_RE =
  /^(?:简体中文|中文|中文（简体）|中文\(简体\)|更新说明(?:\s*[（(]中文[）)])?|zh(?:-cn)?)$/i;

const CATEGORY_HEADING_PATTERNS: ReadonlyArray<[SectionCategory, RegExp]> = [
  [
    'ignored',
    /^(?:thanks|thank\s+you|acknowledgements?|acknowledgments?|contributors?|new\s+contributors?|credits?|致谢|鸣谢|感谢|贡献者|特别感谢)(?:\s*[:：!！].*)?$/i,
  ],
  [
    'features',
    /^(?:new\s+features?|features?|added|highlights?|what'?s\s+new|新功能|新增功能|新增|功能新增|亮点)$/i,
  ],
  [
    'fixes',
    /^(?:bug\s*fixes?|bug\s+fix|fixes|fix|fixed|resolved|问题修复|缺陷修复|修复|bug\s*修复|已知问题修复)$/i,
  ],
  [
    'improvements',
    /^(?:refinements?|improvements?|improved|changed|changes|enhancements?|performance|polish|refactor|other\s+changes|优化改进|优化与改进|优化与体验|体验优化|功能优化|优化|改进|变更|调整|性能提升)$/i,
  ],
];

const HORIZONTAL_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const HTML_COMMENT_LINE_RE = /^<!--[\s\S]*-->$/;
const BULLET_LINE_RE = /^\s*(?:[-*+•]|\d+[.)])\s+(.+)$/;
const FULL_CHANGELOG_RE = /^\*{0,2}full\s+changelog\*{0,2}\s*:/i;

function normalizeHeadingTitle(rawTitle: string): string {
  return rawTitle
    .replace(/^[*_`\s]+|[*_`\s]+$/g, '')
    .replace(
      /^[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D\s\-–—•·]+/gu,
      ''
    )
    .replace(/[:：\s!！]+$/g, '')
    .trim();
}

function parseHeadingLine(trimmed: string): ParsedHeading | null {
  const mdMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
  if (mdMatch) {
    const title = normalizeHeadingTitle(mdMatch[2]);
    return title ? { level: mdMatch[1].length, title } : null;
  }

  const boldMatch = trimmed.match(/^\*\*(.+?)\*\*\s*[:：]?$/);
  if (boldMatch) {
    const title = normalizeHeadingTitle(boldMatch[1]);
    return title ? { level: 7, title } : null;
  }

  return null;
}

function detectLanguageTitle(title: string): LangKey | null {
  if (CHINESE_HEADING_RE.test(title)) return 'zh';
  if (ENGLISH_HEADING_RE.test(title)) return 'en';
  return null;
}

function classifyHeading(title: string): SectionCategory | null {
  for (const [category, re] of CATEGORY_HEADING_PATTERNS) {
    if (re.test(title)) return category;
  }
  return null;
}

function createBucket(): DigestBucket {
  return {
    hasNonEmptyLine: false,
    features: [],
    fixes: [],
    improvements: [],
    fallbackCandidates: [],
    currentCategory: null,
    ignoredHeadingLevel: null,
  };
}

function emptyDigest(): ReleaseNotesDigest {
  return {
    features: [],
    fixes: [],
    improvements: [],
    fallbackLines: [],
    hasStructuredSections: false,
  };
}

function feedBucketLine(
  bucket: DigestBucket,
  trimmed: string,
  heading: ParsedHeading | null
): void {
  if (!trimmed) return;
  bucket.hasNonEmptyLine = true;
  if (HORIZONTAL_RULE_RE.test(trimmed) || HTML_COMMENT_LINE_RE.test(trimmed)) {
    return;
  }

  if (heading) {
    if (bucket.ignoredHeadingLevel !== null) {
      if (heading.level > bucket.ignoredHeadingLevel) return;
      bucket.ignoredHeadingLevel = null;
    }
    if (detectLanguageTitle(heading.title)) {
      bucket.currentCategory = null;
      return;
    }
    const category = classifyHeading(heading.title);
    bucket.currentCategory = category;
    if (category === 'ignored') {
      bucket.ignoredHeadingLevel = heading.level;
    }
    return;
  }

  const category = bucket.currentCategory;
  if (bucket.ignoredHeadingLevel !== null || category === 'ignored') {
    return;
  }
  if (FULL_CHANGELOG_RE.test(trimmed)) return;

  const bulletMatch = trimmed.match(BULLET_LINE_RE);
  if (bulletMatch) {
    const item = bulletMatch[1].trim();
    if (!item) return;
    if (category) {
      bucket[category].push(item);
    } else {
      bucket.fallbackCandidates.push(item);
    }
    return;
  }

  bucket.fallbackCandidates.push(trimmed);
}

function finalizeBucket(bucket: DigestBucket): ReleaseNotesDigest {
  const { features, fixes, improvements, fallbackCandidates } = bucket;
  const hasStructuredSections =
    features.length > 0 || fixes.length > 0 || improvements.length > 0;
  return {
    features,
    fixes,
    improvements,
    fallbackLines: hasStructuredSections ? [] : fallbackCandidates,
    hasStructuredSections,
  };
}

export function parseReleaseNotes(
  rawBody: string,
  preferLang: LangKey = 'zh'
): ReleaseNotesDigest {
  if (!rawBody || !rawBody.trim()) return emptyDigest();

  const allBucket = createBucket();
  const langBuckets: Record<LangKey, DigestBucket> = {
    zh: createBucket(),
    en: createBucket(),
  };
  const found: Record<LangKey, boolean> = { zh: false, en: false };

  let currentLang: LangKey | null = null;
  let currentLangLevel = 0;

  for (const rawLine of rawBody.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    const heading = trimmed ? parseHeadingLine(trimmed) : null;

    if (heading) {
      const lang = heading.level <= 3 ? detectLanguageTitle(heading.title) : null;
      if (lang) {
        currentLang = lang;
        currentLangLevel = heading.level;
        found[lang] = true;
        continue;
      }
      if (currentLang && heading.level < currentLangLevel) {
        currentLang = null;
        currentLangLevel = 0;
      }
    }

    if (!found.zh && !found.en) {
      feedBucketLine(allBucket, trimmed, heading);
    }
    if (currentLang) {
      feedBucketLine(langBuckets[currentLang], trimmed, heading);
    }
  }

  if (!found.zh && !found.en) {
    return finalizeBucket(allBucket);
  }

  const fallbackLang: LangKey = preferLang === 'zh' ? 'en' : 'zh';
  if (found[preferLang] && langBuckets[preferLang].hasNonEmptyLine) {
    return finalizeBucket(langBuckets[preferLang]);
  }
  if (found[fallbackLang] && langBuckets[fallbackLang].hasNonEmptyLine) {
    return finalizeBucket(langBuckets[fallbackLang]);
  }
  return emptyDigest();
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  let formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  if (Number(formatted) >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
    formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  }
  return `${formatted} ${units[unitIndex]}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const SHORT_MONTHS_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatCheckTimestamp(
  iso: string | null,
  now: Date = new Date()
): string {
  if (!iso || !iso.trim()) return t('从未检查', 'Never checked');

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return t('从未检查', 'Never checked');

  const diffMs = now.getTime() - date.getTime();
  if (diffMs >= -60_000 && diffMs < 60_000) return t('刚刚', 'Just now');
  if (diffMs >= 60_000 && diffMs < 60 * 60_000) {
    const mins = Math.floor(diffMs / 60_000);
    return t(
      '{mins} 分钟前',
      mins === 1 ? '{mins} min ago' : '{mins} mins ago',
      { mins }
    );
  }

  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (isSameLocalDay(date, now)) {
    return t('今天 {time}', 'Today {time}', { time: hhmm });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDay(date, yesterday)) {
    return t('昨天 {time}', 'Yesterday {time}', { time: hhmm });
  }

  if (date.getFullYear() === now.getFullYear()) {
    return t('{month} 月 {day} 日 {time}', '{monthEn} {day}, {time}', {
      month: date.getMonth() + 1,
      monthEn: SHORT_MONTHS_EN[date.getMonth()],
      day: date.getDate(),
      time: hhmm,
    });
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
