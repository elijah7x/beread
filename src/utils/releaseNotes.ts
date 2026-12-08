export interface ReleaseNotesDigest {
  features: string[];
  fixes: string[];
  improvements: string[];
  fallbackLines: string[];
  hasStructuredSections: boolean;
}

type LangKey = 'zh' | 'en';
type SectionCategory = 'features' | 'fixes' | 'improvements' | 'ignored';

interface ParsedHeading {
  level: number;
  title: string;
}

const ENGLISH_HEADING_RE = /^(?:english(?:\s+release\s+notes|\s+notes)?|en)$/i;
const CHINESE_HEADING_RE =
  /^(?:简体中文|中文|中文（简体）|中文\(简体\)|更新说明(?:\s*[（(]中文[）)])?|zh(?:-cn)?)$/i;

const THANKS_HEADING_RE =
  /^(?:thanks|thank\s+you|acknowledgements?|acknowledgments?|contributors?|new\s+contributors?|credits?|致谢|鸣谢|感谢|贡献者|特别感谢)(?:\s*[:：!！].*)?$/i;

const FEATURES_HEADING_RE =
  /^(?:new\s+features?|features?|added|highlights?|what'?s\s+new|新功能|新增功能|新增|功能新增|亮点)$/i;

const FIXES_HEADING_RE =
  /^(?:bug\s*fixes?|bug\s+fix|fixes|fix|fixed|resolved|问题修复|缺陷修复|修复|bug\s*修复|已知问题修复)$/i;

const IMPROVEMENTS_HEADING_RE =
  /^(?:refinements?|improvements?|improved|changed|changes|enhancements?|performance|polish|refactor|other\s+changes|优化改进|优化与改进|优化与体验|体验优化|功能优化|优化|改进|变更|调整|性能提升)$/i;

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

function parseHeadingLine(line: string): ParsedHeading | null {
  const trimmed = line.trim();
  const mdMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
  if (mdMatch) {
    const title = normalizeHeadingTitle(mdMatch[2]);
    if (!title) return null;
    return { level: mdMatch[1].length, title };
  }

  const boldMatch = trimmed.match(/^\*\*(.+?)\*\*\s*[:：]?$/);
  if (boldMatch) {
    const title = normalizeHeadingTitle(boldMatch[1]);
    if (!title) return null;
    return { level: 7, title };
  }

  return null;
}

function detectLanguageHeading(heading: ParsedHeading): LangKey | null {
  if (heading.level > 3) return null;
  if (CHINESE_HEADING_RE.test(heading.title)) return 'zh';
  if (ENGLISH_HEADING_RE.test(heading.title)) return 'en';
  return null;
}

function classifyHeading(title: string): SectionCategory | null {
  if (THANKS_HEADING_RE.test(title)) return 'ignored';
  if (FEATURES_HEADING_RE.test(title)) return 'features';
  if (FIXES_HEADING_RE.test(title)) return 'fixes';
  if (IMPROVEMENTS_HEADING_RE.test(title)) return 'improvements';
  return null;
}

function extractPreferredLanguageBody(
  normalizedText: string,
  preferLang: LangKey
): string {
  const lines = normalizedText.split('\n');
  const sections: Record<LangKey, string[]> = { zh: [], en: [] };
  const found: Record<LangKey, boolean> = { zh: false, en: false };

  let currentLang: LangKey | null = null;
  let currentLangLevel = 0;

  for (const line of lines) {
    const heading = parseHeadingLine(line);
    if (heading) {
      const lang = detectLanguageHeading(heading);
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

    if (currentLang) {
      sections[currentLang].push(line);
    }
  }

  if (!found.zh && !found.en) {
    return normalizedText;
  }

  const fallbackLang: LangKey = preferLang === 'zh' ? 'en' : 'zh';
  const preferredContent = sections[preferLang].join('\n').trim();
  if (found[preferLang] && preferredContent.length > 0) {
    return preferredContent;
  }

  const fallbackContent = sections[fallbackLang].join('\n').trim();
  if (found[fallbackLang] && fallbackContent.length > 0) {
    return fallbackContent;
  }

  return '';
}

export function parseReleaseNotes(
  rawBody: string,
  preferLang: LangKey = 'zh'
): ReleaseNotesDigest {
  const empty: ReleaseNotesDigest = {
    features: [],
    fixes: [],
    improvements: [],
    fallbackLines: [],
    hasStructuredSections: false,
  };

  if (!rawBody || !rawBody.trim()) {
    return empty;
  }

  const normalized = rawBody.replace(/\r\n?/g, '\n');
  const selectedBody = extractPreferredLanguageBody(normalized, preferLang);
  if (!selectedBody.trim()) {
    return empty;
  }
  const lines = selectedBody.split('\n');

  const features: string[] = [];
  const fixes: string[] = [];
  const improvements: string[] = [];
  const fallbackCandidates: string[] = [];

  let currentCategory: SectionCategory | null = null;
  let ignoredHeadingLevel: number | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (HORIZONTAL_RULE_RE.test(trimmed)) continue;
    if (HTML_COMMENT_LINE_RE.test(trimmed)) continue;

    const heading = parseHeadingLine(trimmed);
    if (heading) {
      if (ignoredHeadingLevel !== null) {
        if (heading.level > ignoredHeadingLevel) {
          continue;
        }
        ignoredHeadingLevel = null;
      }

      if (CHINESE_HEADING_RE.test(heading.title) || ENGLISH_HEADING_RE.test(heading.title)) {
        currentCategory = null;
        continue;
      }

      const category = classifyHeading(heading.title);
      if (category === 'ignored') {
        currentCategory = 'ignored';
        ignoredHeadingLevel = heading.level;
        continue;
      }

      currentCategory = category;
      continue;
    }

    if (ignoredHeadingLevel !== null || currentCategory === 'ignored') {
      continue;
    }

    if (FULL_CHANGELOG_RE.test(trimmed)) {
      continue;
    }

    const bulletMatch = rawLine.match(BULLET_LINE_RE);
    if (bulletMatch) {
      const item = bulletMatch[1].trim();
      if (!item) continue;

      if (currentCategory === 'features') {
        features.push(item);
      } else if (currentCategory === 'fixes') {
        fixes.push(item);
      } else if (currentCategory === 'improvements') {
        improvements.push(item);
      } else {
        fallbackCandidates.push(item);
      }
      continue;
    }

    fallbackCandidates.push(trimmed);
  }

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

export const parseReleaseNotesDigest = parseReleaseNotes;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }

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

export function formatCheckTimestamp(
  iso: string | null,
  now: Date = new Date()
): string {
  if (!iso || !iso.trim()) {
    return '从未检查';
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '从未检查';
  }

  const diffMs = now.getTime() - date.getTime();
  if (diffMs >= -60_000 && diffMs < 60_000) {
    return '刚刚';
  }
  if (diffMs >= 60_000 && diffMs < 60 * 60_000) {
    const minutes = Math.floor(diffMs / 60_000);
    return `${minutes} 分钟前`;
  }

  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (isSameLocalDay(date, now)) {
    return `今天 ${hhmm}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDay(date, yesterday)) {
    return `昨天 ${hhmm}`;
  }

  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${hhmm}`;
  }

  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
