import type { PageWidth } from '../types';

export interface FrontmatterMeta {
  width?: PageWidth;
  title?: string;
}

export interface FrontmatterSummaryMeta extends FrontmatterMeta {
  hasFrontmatter: boolean;
  keys: string[];
  aliases: string[];
}

export const FRONTMATTER_RE =
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

const ALLOWED_WIDTHS = new Set<PageWidth>(['standard', 'wide', 'full']);

const YAML_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const YAML_BLOCK_SCALAR_HEADER_RE = /^[|>][+-]?\d*[ \t]*(?:#.*)?$/;
const YAML_TOP_LEVEL_SEQ_RE = /^-(?:[ \t]|$)/;
const YAML_NON_STRING_KEYWORDS = new Set([
  'null',
  '~',
  'true',
  'false',
  '.nan',
  '.inf',
  '+.inf',
  '-.inf',
]);

function stripUnquotedInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 35 /* # */ && i > 0) {
      const prev = raw.charCodeAt(i - 1);
      if (prev === 32 || prev === 9) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

/** Returns the index of the closing quote matching `str[start]` (`"` or `'`), or -1. */
function scanQuotedEnd(str: string, start: number): number {
  const quote = str.charCodeAt(start);
  if (quote === 34 /* " */) {
    for (let i = start + 1; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      if (ch === 92 /* \ */) {
        i += 1;
        continue;
      }
      if (ch === 34) {
        return i;
      }
    }
    return -1;
  }
  if (quote === 39 /* ' */) {
    for (let i = start + 1; i < str.length; i++) {
      if (str.charCodeAt(i) === 39) {
        if (i + 1 < str.length && str.charCodeAt(i + 1) === 39) {
          i += 1;
          continue;
        }
        return i;
      }
    }
    return -1;
  }
  return -1;
}

function parseDoubleQuotedYamlString(raw: string): string | null {
  const endIdx = scanQuotedEnd(raw, 0);
  if (endIdx === -1) {
    return null;
  }
  const trailing = raw.slice(endIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) {
    return null;
  }
  const quotedSlice = raw.slice(0, endIdx + 1);
  try {
    const parsed: unknown = JSON.parse(quotedSlice);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    // Fallback for YAML-specific escapes not valid in strict JSON (e.g. \', \ ).
    const inner = raw.slice(1, endIdx);
    return inner.replace(/\\(.)/g, (_m, ch: string) => {
      switch (ch) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case '"':
          return '"';
        case '\\':
          return '\\';
        default:
          return ch;
      }
    });
  }
}

function parseSingleQuotedYamlString(raw: string): string | null {
  const endIdx = scanQuotedEnd(raw, 0);
  if (endIdx === -1) {
    return null;
  }
  const trailing = raw.slice(endIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) {
    return null;
  }
  return raw.slice(1, endIdx).replace(/''/g, "'");
}

function parseYamlStringScalar(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('"')) {
    return parseDoubleQuotedYamlString(trimmed);
  }
  if (trimmed.startsWith("'")) {
    return parseSingleQuotedYamlString(trimmed);
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{') || trimmed.startsWith('#')) {
    return null;
  }
  const value = stripUnquotedInlineComment(trimmed);
  if (!value) {
    return null;
  }
  if (
    YAML_NON_STRING_KEYWORDS.has(value.toLowerCase()) ||
    YAML_NUMBER_RE.test(value)
  ) {
    return null;
  }
  return value;
}

function consumeYamlBlockScalar(
  lines: string[],
  startIndex: number,
  rawRest: string,
  collectValue = true
): { value: string; lastIndex: number } | null {
  const header = rawRest.trim();
  if (!YAML_BLOCK_SCALAR_HEADER_RE.test(header)) {
    return null;
  }

  const folded = header.startsWith('>');
  const blockLines: string[] | null = collectValue ? [] : null;
  let baseIndent = -1;
  let idx = startIndex;

  while (idx + 1 < lines.length) {
    const nextLine = lines[idx + 1];
    if (nextLine.trim().length === 0) {
      blockLines?.push('');
      idx += 1;
      continue;
    }
    const indentMatch = nextLine.match(/^([ \t]+)/);
    if (!indentMatch) {
      break;
    }
    const indentLen = indentMatch[1].length;
    if (baseIndent === -1) {
      baseIndent = indentLen;
    }
    if (indentLen < baseIndent) {
      break;
    }
    blockLines?.push(nextLine.slice(baseIndent));
    idx += 1;
  }

  const value = blockLines
    ? (folded ? blockLines.join(' ') : blockLines.join('\n')).trim()
    : '';
  return { value, lastIndex: idx };
}

/**
 * Extract presentation metadata (`beread_width`, `title`) from leading YAML frontmatter.
 */
export function extractFrontmatterMeta(markdown: string): FrontmatterMeta {
  const match = markdown.match(FRONTMATTER_RE);
  if (!match || !match[1]) {
    return {};
  }

  const { width, title } = parseFrontmatterBody(match[1], 'meta');
  const meta: FrontmatterMeta = {};
  if (width) {
    meta.width = width;
  }
  if (title) {
    meta.title = title;
  }
  return meta;
}

function parseYamlAliasItem(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('"')) {
    const parsed = parseDoubleQuotedYamlString(trimmed);
    const cleaned = parsed?.trim();
    return cleaned ? cleaned : null;
  }
  if (trimmed.startsWith("'")) {
    const parsed = parseSingleQuotedYamlString(trimmed);
    const cleaned = parsed?.trim();
    return cleaned ? cleaned : null;
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{') || trimmed.startsWith('#')) {
    return null;
  }
  const value = stripUnquotedInlineComment(trimmed).trim();
  if (!value) {
    return null;
  }
  const lower = value.toLowerCase();
  if (lower === 'null' || lower === '~') {
    return null;
  }
  return value;
}

function parseYamlFlowStringArray(rawValue: string): string[] {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('[')) {
    return [];
  }

  // Locate the matching closing `]` outside single/double quotes and nested brackets.
  let closeIdx = -1;
  let depth = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      const end = scanQuotedEnd(trimmed, i);
      if (end === -1) {
        return [];
      }
      i = end;
      continue;
    }
    if (ch === 91 /* [ */) {
      depth += 1;
    } else if (ch === 93 /* ] */) {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }

  if (closeIdx === -1) {
    return [];
  }

  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) {
    return [];
  }

  const inner = trimmed.slice(1, closeIdx);
  const items: string[] = [];
  let tokenStart = 0;
  let nestedDepth = 0;

  const flushToken = (endIdx: number) => {
    const parsed = parseYamlAliasItem(inner.slice(tokenStart, endIdx));
    if (parsed) {
      items.push(parsed);
    }
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charCodeAt(i);
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      const end = scanQuotedEnd(inner, i);
      if (end === -1) {
        break;
      }
      i = end;
      continue;
    }
    if (ch === 91 /* [ */ || ch === 123 /* { */) {
      nestedDepth += 1;
    } else if (ch === 93 /* ] */ || ch === 125 /* } */) {
      if (nestedDepth > 0) nestedDepth -= 1;
    } else if (ch === 44 /* , */ && nestedDepth === 0) {
      flushToken(i);
      tokenStart = i + 1;
    }
  }
  flushToken(inner.length);

  return items;
}

function matchTopLevelYamlKey(
  line: string
): { key: string; rest: string } | null {
  if (!line) return null;
  const firstCh = line.charCodeAt(0);
  if (
    firstCh === 32 ||
    firstCh === 9 ||
    firstCh === 35 /* # */ ||
    firstCh === 45 /* - */ ||
    firstCh === 91 /* [ */ ||
    firstCh === 123 /* { */ ||
    firstCh === 63 /* ? */
  ) {
    return null;
  }

  if (firstCh === 34 /* " */ || firstCh === 39 /* ' */) {
    const endIdx = scanQuotedEnd(line, 0);
    if (endIdx === -1) return null;
    const colonMatch = line
      .slice(endIdx + 1)
      .match(/^[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/);
    if (!colonMatch) return null;
    const quotedKey = line.slice(0, endIdx + 1);
    const parsedKey =
      firstCh === 34
        ? parseDoubleQuotedYamlString(quotedKey)
        : parseSingleQuotedYamlString(quotedKey);
    const trimmedKey = parsedKey?.trim();
    if (!trimmedKey) return null;
    return { key: trimmedKey, rest: colonMatch[1] ?? '' };
  }

  // Unquoted YAML mapping key: find first `:` followed by whitespace or EOL.
  for (let i = 1; i < line.length; i++) {
    if (line.charCodeAt(i) === 58 /* : */) {
      const isAtEnd = i + 1 === line.length;
      const nextCh = isAtEnd ? 0 : line.charCodeAt(i + 1);
      if (isAtEnd || nextCh === 32 || nextCh === 9) {
        const key = line.slice(0, i).trim();
        if (!key || key.includes('#')) {
          return null;
        }
        return {
          key,
          rest: isAtEnd ? '' : line.slice(i + 1).replace(/^[ \t]+/, ''),
        };
      }
    }
  }
  return null;
}

type FrontmatterParseMode = 'keys' | 'meta' | 'summary';

function parseFrontmatterBody(
  body: string,
  mode: FrontmatterParseMode
): Omit<FrontmatterSummaryMeta, 'hasFrontmatter'> {
  if (!body) {
    return { keys: [], aliases: [] };
  }

  const collectKeys = mode !== 'meta';
  const includeMeta = mode !== 'keys';
  const includeAliases = mode === 'summary';

  const lines = body.split(/\r?\n/);
  const keys: string[] = [];
  const seenKeys = collectKeys ? new Set<string>() : null;
  const aliases: string[] = [];
  const seenAliases = includeAliases ? new Set<string>() : null;
  const addAlias = (candidate: string | null) => {
    if (!candidate || !seenAliases || seenAliases.has(candidate)) return;
    seenAliases.add(candidate);
    aliases.push(candidate);
  };

  let sawContent = false;
  let width: PageWidth | undefined;
  let title: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!sawContent) {
      sawContent = true;
      if (YAML_TOP_LEVEL_SEQ_RE.test(line)) {
        return { keys: [], aliases: [] };
      }
    }

    const matched = matchTopLevelYamlKey(line);
    if (!matched) {
      continue;
    }

    const { key, rest } = matched;
    if (seenKeys && !seenKeys.has(key)) {
      seenKeys.add(key);
      keys.push(key);
    }

    const restTrimmed = rest.trim();
    const keyLower = includeAliases ? key.toLowerCase() : '';
    const isAliasKey =
      includeAliases && (keyLower === 'aliases' || keyLower === 'alias');
    const isMetaKey = includeMeta && (key === 'beread_width' || key === 'title');

    // Skip indented block scalar lines so nested content is not mistaken for keys.
    const blockScalar = consumeYamlBlockScalar(
      lines,
      i,
      restTrimmed,
      isMetaKey || isAliasKey
    );
    if (blockScalar !== null) {
      i = blockScalar.lastIndex;
      if (blockScalar.value.length > 0) {
        if (
          isMetaKey &&
          key === 'beread_width' &&
          ALLOWED_WIDTHS.has(blockScalar.value as PageWidth)
        ) {
          width = blockScalar.value as PageWidth;
        } else if (isMetaKey && key === 'title') {
          title = blockScalar.value;
        } else if (isAliasKey) {
          addAlias(blockScalar.value);
        }
      }
      continue;
    }

    if (!includeMeta) {
      continue;
    }

    if (isAliasKey) {
      if (restTrimmed.startsWith('[')) {
        for (const item of parseYamlFlowStringArray(restTrimmed)) {
          addAlias(item);
        }
      } else if (restTrimmed.length > 0 && !restTrimmed.startsWith('#')) {
        addAlias(parseYamlAliasItem(restTrimmed));
      } else {
        // Indented (or zero-indent) block sequence under `aliases:` / `alias:`
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          const nextTrimmed = nextLine.trim();
          if (!nextTrimmed || nextTrimmed.startsWith('#')) {
            i += 1;
            continue;
          }
          const seqMatch = nextLine.match(/^[ \t]*-[ \t]+(.*)$/);
          if (seqMatch) {
            addAlias(parseYamlAliasItem(seqMatch[1]));
            i += 1;
            continue;
          }
          if (nextLine.charCodeAt(0) === 32 || nextLine.charCodeAt(0) === 9) {
            i += 1;
            continue;
          }
          break;
        }
      }
      continue;
    }

    if (isMetaKey) {
      const parsed = parseYamlStringScalar(rest);
      if (parsed !== null) {
        if (key === 'beread_width' && ALLOWED_WIDTHS.has(parsed as PageWidth)) {
          width = parsed as PageWidth;
        } else if (key === 'title' && parsed.trim().length > 0) {
          title = parsed.trim();
        }
      }
    }
  }

  const meta: Omit<FrontmatterSummaryMeta, 'hasFrontmatter'> = {
    keys,
    aliases,
  };
  if (width) {
    meta.width = width;
  }
  if (title) {
    meta.title = title;
  }
  return meta;
}

/**
 * Extract ordered, unique top-level YAML key names from a frontmatter body
 * (excluding the opening and closing `---` lines).
 */
export function extractFrontmatterKeys(yamlBody: string): string[] {
  return parseFrontmatterBody(yamlBody, 'keys').keys;
}

/**
 * Summarize leading YAML frontmatter metadata (`width`, `title`, ordered unique
 * top-level `keys`, and `aliases` parsed from `aliases` / `alias`) without
 * pulling in heavy YAML/Markdown dependencies.
 */
export function summarizeFrontmatterMeta(
  content: string
): FrontmatterSummaryMeta {
  const match = content.match(FRONTMATTER_RE);
  if (!match) {
    return { hasFrontmatter: false, keys: [], aliases: [] };
  }
  const body = match[1] ?? '';
  if (!body) {
    return { hasFrontmatter: true, keys: [], aliases: [] };
  }
  return { hasFrontmatter: true, ...parseFrontmatterBody(body, 'summary') };
}
