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
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

const ALLOWED_WIDTHS = new Set<PageWidth>(['standard', 'wide', 'full']);

const YAML_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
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

function parseDoubleQuotedYamlString(raw: string): string | null {
  let endIdx = -1;
  let escaped = false;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === 92 /* \ */) {
      escaped = true;
      continue;
    }
    if (ch === 34 /* " */) {
      endIdx = i;
      break;
    }
  }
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
  let out = '';
  let endIdx = -1;
  for (let i = 1; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 39 /* ' */) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 39) {
        out += "'";
        i += 1;
        continue;
      }
      endIdx = i;
      break;
    }
    out += raw[i];
  }
  if (endIdx === -1) {
    return null;
  }
  const trailing = raw.slice(endIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) {
    return null;
  }
  return out;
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

/**
 * Minimal zero-dependency YAML parser for top-level string scalars in
 * frontmatter (`title`, `beread_width`) so store initialization does not pull
 * in `yaml`, `markdown-it`, `dompurify`, or `highlight.js`.
 */
function parseMinimalFrontmatterScalars(body: string): Record<string, string> {
  const lines = body.split(/\r?\n/);
  const result: Record<string, string> = {};
  let sawContent = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!sawContent) {
      sawContent = true;
      // Top-level YAML sequence is not a mapping object.
      if (/^-(?:[ \t]|$)/.test(line)) {
        return {};
      }
    }
    // Only inspect top-level (unindented) mapping keys.
    if (line.charCodeAt(0) === 32 || line.charCodeAt(0) === 9) {
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1];
    const rawRest = match[2];

    // Minimal support for block scalars (`|` / `>`).
    if (/^[|>][+-]?\d*[ \t]*(?:#.*)?$/.test(rawRest.trim())) {
      const folded = rawRest.trim().startsWith('>');
      const blockLines: string[] = [];
      let baseIndent = -1;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim().length === 0) {
          blockLines.push('');
          i += 1;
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
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      const joined = (folded ? blockLines.join(' ') : blockLines.join('\n')).trim();
      if (joined.length > 0) {
        result[key] = joined;
      }
      continue;
    }

    const parsed = parseYamlStringScalar(rawRest);
    if (parsed !== null) {
      result[key] = parsed;
    }
  }

  return result;
}

/**
 * Extract presentation metadata (`beread_width`, `title`) from leading YAML frontmatter.
 */
export function extractFrontmatterMeta(markdown: string): FrontmatterMeta {
  const match = markdown.match(FRONTMATTER_RE);
  if (!match || !match[1]) {
    return {};
  }

  const record = parseMinimalFrontmatterScalars(match[1]);
  const meta: FrontmatterMeta = {};

  const rawWidth = record.beread_width;
  if (rawWidth && ALLOWED_WIDTHS.has(rawWidth as PageWidth)) {
    meta.width = rawWidth as PageWidth;
  }

  const rawTitle = record.title;
  if (rawTitle && rawTitle.trim().length > 0) {
    meta.title = rawTitle.trim();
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
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === 39 /* ' */) {
        if (i + 1 < trimmed.length && trimmed.charCodeAt(i + 1) === 39) {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inDouble = true;
    } else if (ch === 39 /* ' */) {
      inSingle = true;
    } else if (ch === 91 /* [ */) {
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
  inDouble = false;
  inSingle = false;
  escaped = false;
  let nestedDepth = 0;

  const flushToken = (endIdx: number) => {
    const parsed = parseYamlAliasItem(inner.slice(tokenStart, endIdx));
    if (parsed) {
      items.push(parsed);
    }
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charCodeAt(i);
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === 39 /* ' */) {
        if (i + 1 < inner.length && inner.charCodeAt(i + 1) === 39) {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inDouble = true;
    } else if (ch === 39 /* ' */) {
      inSingle = true;
    } else if (ch === 91 /* [ */ || ch === 123 /* { */) {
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

  if (firstCh === 34 /* " */) {
    let escaped = false;
    for (let i = 1; i < line.length; i++) {
      const ch = line.charCodeAt(i);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === 92 /* \ */) {
        escaped = true;
        continue;
      }
      if (ch === 34 /* " */) {
        const after = line.slice(i + 1);
        const colonMatch = after.match(/^[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/);
        if (!colonMatch) return null;
        const parsedKey = parseDoubleQuotedYamlString(line.slice(0, i + 1));
        const trimmedKey = parsedKey?.trim();
        if (!trimmedKey) return null;
        return { key: trimmedKey, rest: colonMatch[1] ?? '' };
      }
    }
    return null;
  }

  if (firstCh === 39 /* ' */) {
    for (let i = 1; i < line.length; i++) {
      if (line.charCodeAt(i) === 39 /* ' */) {
        if (i + 1 < line.length && line.charCodeAt(i + 1) === 39) {
          i += 1;
          continue;
        }
        const after = line.slice(i + 1);
        const colonMatch = after.match(/^[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/);
        if (!colonMatch) return null;
        const parsedKey = parseSingleQuotedYamlString(line.slice(0, i + 1));
        const trimmedKey = parsedKey?.trim();
        if (!trimmedKey) return null;
        return { key: trimmedKey, rest: colonMatch[1] ?? '' };
      }
    }
    return null;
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

/**
 * Extract ordered, unique top-level YAML key names from a frontmatter body
 * (excluding the opening and closing `---` lines).
 */
export function extractFrontmatterKeys(yamlBody: string): string[] {
  if (!yamlBody) {
    return [];
  }
  const lines = yamlBody.split(/\r?\n/);
  const keys: string[] = [];
  const seen = new Set<string>();
  let sawContent = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!sawContent) {
      sawContent = true;
      if (/^-(?:[ \t]|$)/.test(line)) {
        return [];
      }
    }
    const matched = matchTopLevelYamlKey(line);
    if (!matched) {
      continue;
    }
    if (!seen.has(matched.key)) {
      seen.add(matched.key);
      keys.push(matched.key);
    }
    // Skip indented block scalar lines so nested content is not mistaken for keys.
    if (/^[|>][+-]?\d*[ \t]*(?:#.*)?$/.test(matched.rest.trim())) {
      let baseIndent = -1;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim().length === 0) {
          i += 1;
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
        i += 1;
      }
    }
  }

  return keys;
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

  const lines = body.split(/\r?\n/);
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  const addAlias = (candidate: string | null) => {
    if (!candidate) return;
    if (!seenAliases.has(candidate)) {
      seenAliases.add(candidate);
      aliases.push(candidate);
    }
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
      if (/^-(?:[ \t]|$)/.test(line)) {
        return { hasFrontmatter: true, keys: [], aliases: [] };
      }
    }

    const matched = matchTopLevelYamlKey(line);
    if (!matched) {
      continue;
    }

    const { key, rest } = matched;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      keys.push(key);
    }

    const restTrimmed = rest.trim();
    const keyLower = key.toLowerCase();

    // Block scalar (`|` / `>`)
    if (/^[|>][+-]?\d*[ \t]*(?:#.*)?$/.test(restTrimmed)) {
      const folded = restTrimmed.startsWith('>');
      const blockLines: string[] = [];
      let baseIndent = -1;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim().length === 0) {
          blockLines.push('');
          i += 1;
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
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      const joined = (folded ? blockLines.join(' ') : blockLines.join('\n')).trim();
      if (joined.length > 0) {
        if (key === 'beread_width' && ALLOWED_WIDTHS.has(joined as PageWidth)) {
          width = joined as PageWidth;
        } else if (key === 'title') {
          title = joined;
        } else if (keyLower === 'aliases' || keyLower === 'alias') {
          addAlias(joined);
        }
      }
      continue;
    }

    if (keyLower === 'aliases' || keyLower === 'alias') {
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

    if (key === 'beread_width' || key === 'title') {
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

  const meta: FrontmatterSummaryMeta = {
    hasFrontmatter: true,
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
