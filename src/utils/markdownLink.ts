import type { TreeNode } from '../types';
import { normalizePosixPath, toVaultRelativePath } from './vaultPath';

function normalizeSegments(baseParts: string[], relParts: string[]): string[] {
  const stack = [...baseParts];
  for (const seg of relParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack;
}

const SAFE_LOCAL_FILE_URL_RE =
  /^file:\/\/(?:localhost)?(\/[^\u0000-\u001f\u007f]*)$/i;

/**
 * Returns true if `rawUrl` is a local `file:///...` or `file://localhost/...`
 * URL without control characters (rejects remote hosts like `file://host/...`).
 */
export function isSafeLocalFileUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  return SAFE_LOCAL_FILE_URL_RE.test(trimmed);
}

/**
 * Decodes a local `file:///...` or `file://localhost/...` URL into a normalized
 * POSIX path (stripping query/hash fragments). Rejects remote hosts and control chars.
 */
export function decodeFileUrlToPosixPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const match = trimmed.match(SAFE_LOCAL_FILE_URL_RE);
  if (!match) return null;
  const pathPart = match[1].split('#')[0].split('?')[0];
  if (!pathPart) return null;
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }
  const normalized = normalizeSegments([], decoded.split('/'));
  if (normalized.length === 0) return null;
  return `/${normalized.join('/')}`;
}

/**
 * Returns true if the path (ignoring `#hash` and `?query`) has a Markdown extension.
 */
export function isMarkdownFilePath(filePath: string): boolean {
  const pathOnly = filePath.trim().split('#')[0].split('?')[0];
  return MARKDOWN_EXT_RE.test(pathOnly);
}

/**
 * Resolves an already URI-decoded relative, vault-root-relative, or `file:///`
 * Markdown path against the active file and vault root without decoding `%`
 * sequences again. When `activeFilePath` is an absolute POSIX path, `..`
 * segments resolve naturally against its directory without clamping at
 * `vaultPath` so cross-vault links like `../../OtherVault/note.md` resolve to
 * their real absolute path.
 */
export function resolveDecodedMarkdownPath(
  decodedPath: string,
  activeFilePath: string,
  vaultPath: string
): string | null {
  const decoded = decodedPath.trim();
  if (!decoded || decoded.startsWith('//') || decoded.startsWith('/\\')) {
    return null;
  }

  const fileUrlMatch = decoded.match(SAFE_LOCAL_FILE_URL_RE);
  if (fileUrlMatch) {
    const filePosix = fileUrlMatch[1].split('#')[0].split('?')[0];
    const resolvedFile = normalizeSegments([], filePosix.split('/'));
    if (resolvedFile.length === 0) return null;
    return `/${resolvedFile.join('/')}`;
  }

  const normalizedVault = vaultPath.replace(/\/+$/, '');

  if (decoded.startsWith('/')) {
    if (normalizedVault) {
      const vaultParts = normalizedVault.split('/').filter(Boolean);
      const relToVault = decoded.startsWith(`${normalizedVault}/`)
        ? decoded.slice(normalizedVault.length + 1)
        : decoded.slice(1);
      const resolvedRel = normalizeSegments([], relToVault.split('/'));
      if (resolvedRel.length === 0) return null;
      return `/${[...vaultParts, ...resolvedRel].join('/')}`;
    }
    const resolvedAbs = normalizeSegments([], decoded.split('/'));
    if (resolvedAbs.length === 0) return null;
    return `/${resolvedAbs.join('/')}`;
  }

  if (activeFilePath.startsWith('/')) {
    const lastSlash = activeFilePath.lastIndexOf('/');
    const baseDir = lastSlash > 0 ? activeFilePath.slice(0, lastSlash) : '';
    const resolved = normalizeSegments(
      baseDir.split('/').filter(Boolean),
      decoded.split('/')
    );
    if (resolved.length === 0) return null;
    return `/${resolved.join('/')}`;
  }

  if (normalizedVault) {
    const vaultParts = normalizedVault.split('/').filter(Boolean);
    const fullActive = activeFilePath
      ? `${normalizedVault}/${activeFilePath}`
      : normalizedVault;
    const lastSlash = fullActive.lastIndexOf('/');
    const activeDir =
      lastSlash > 0 ? fullActive.slice(0, lastSlash) : normalizedVault;

    if (
      activeDir === normalizedVault ||
      activeDir.startsWith(`${normalizedVault}/`)
    ) {
      const activeRelDir =
        activeDir === normalizedVault
          ? ''
          : activeDir.slice(normalizedVault.length + 1);
      const baseRelParts = activeRelDir
        ? activeRelDir.split('/').filter(Boolean)
        : [];
      const resolvedRel = normalizeSegments(baseRelParts, decoded.split('/'));
      if (resolvedRel.length === 0) return null;
      return `/${[...vaultParts, ...resolvedRel].join('/')}`;
    }
  }

  const lastSlash = activeFilePath.lastIndexOf('/');
  const baseDir = lastSlash > 0 ? activeFilePath.slice(0, lastSlash) : '';
  const resolved = normalizeSegments(
    baseDir.split('/').filter(Boolean),
    decoded.split('/')
  );
  if (resolved.length === 0) return null;
  return `/${resolved.join('/')}`;
}

/**
 * Resolves a relative, vault-root-relative, or local `file:///` Markdown link
 * against the active file and vault root. When `activeFilePath` is absolute,
 * `../` traverses naturally to support cross-vault links.
 */
export function resolveRelativeMarkdownLink(
  rawHref: string,
  activeFilePath: string,
  vaultPath: string
): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return null;
  }
  if (isSafeLocalFileUrl(trimmed)) {
    return decodeFileUrlToPosixPath(trimmed);
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) {
    return null;
  }
  const pathOnly = trimmed.split('#')[0].split('?')[0];
  if (!pathOnly) return null;

  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    decoded = pathOnly;
  }

  return resolveDecodedMarkdownPath(decoded, activeFilePath, vaultPath);
}

/**
 * Returns true if `href` points to a local Markdown note (`.md`, `.markdown`,
 * or `.mdx`), supporting relative paths as well as vault-root `/...` paths
 * while excluding protocol-relative `//...` and external scheme URLs.
 */
export function isRelativeMarkdownLink(href: string): boolean {
  const trimmed = href.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)
  ) {
    return false;
  }
  const pathOnly = trimmed.split('#')[0].split('?')[0];
  return MARKDOWN_EXT_RE.test(pathOnly);
}

/**
 * Strips inline Markdown syntax and HTML tags from raw heading text to produce
 * clean plain text suitable for heading slug generation.
 */
export function stripInlineMarkdownForSlug(raw: string): string {
  let text = raw.trim().replace(/[ \t]+#+[ \t]*$/, '').trim();
  if (!text) return '';

  // Protect inline code spans so tags/markers inside backticks stay intact.
  const codeSpans: string[] = [];
  text = text.replace(
    /(`+)([\s\S]*?)\1/g,
    (_match, _ticks: string, inner: string) => {
      const cleaned =
        inner.length >= 2 &&
        inner.startsWith(' ') &&
        inner.endsWith(' ') &&
        /[^ ]/.test(inner)
          ? inner.slice(1, -1)
          : inner;
      const token = `\u0000CODE${codeSpans.length}\u0000`;
      codeSpans.push(cleaned);
      return token;
    }
  );

  // Strip HTML comments and HTML tags.
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*?)?\/?>/g, '');

  // Markdown images: ![alt](url) / ![alt][ref] -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');

  // Wikilinks & embeds: [[target|alias]] -> alias, [[target]] -> target
  text = text.replace(/!?\[\[([^\]]+)\]\]/g, (_match, inner: string) => {
    const unescaped = inner.replace(/\\\|/g, '|');
    const pipeIdx = unescaped.indexOf('|');
    if (pipeIdx !== -1) {
      const alias = unescaped.slice(pipeIdx + 1).trim();
      if (alias.length > 0) return alias;
      return unescaped.slice(0, pipeIdx).trim();
    }
    return unescaped.trim();
  });

  // Inline and reference Markdown links: [label](url) / [label][ref] -> label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // Strip nested emphasis, strikethrough, and highlight markers.
  for (let pass = 0; pass < 3; pass++) {
    const prev = text;
    text = text.replace(/~~([^~]+?)~~/g, '$1');
    text = text.replace(/==([^=]+?)==/g, '$1');
    text = text.replace(/\*\*\*([^*]+?)\*\*\*/g, '$1');
    text = text.replace(/\*\*([^*]+?)\*\*/g, '$1');
    text = text.replace(/\*([^*]+?)\*/g, '$1');
    text = text.replace(
      /(^|[^\p{L}\p{N}])___([^_]+?)___(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    text = text.replace(
      /(^|[^\p{L}\p{N}])__([^_]+?)__(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    text = text.replace(
      /(^|[^\p{L}\p{N}])_([^_]+?)_(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    if (text === prev) break;
  }

  // Unescape backslash-escaped Markdown punctuation.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1');

  // Restore inline code spans without surrounding backticks.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_match, idxStr: string) => {
    const idx = Number(idxStr);
    return codeSpans[idx] ?? '';
  });

  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Generates an NFC-normalized, Unicode/CJK-preserving GitHub-style heading slug.
 */
export function slugifyHeading(text: string): string {
  return text
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface HeadingSlugger {
  (text: string): string;
  clone: () => HeadingSlugger;
}

function buildHeadingSlugger(
  initialSeen?: ReadonlySet<string>,
  initialCounts?: ReadonlyMap<string, number>
): HeadingSlugger {
  const seen = new Set<string>(initialSeen);
  const counts = new Map<string, number>(initialCounts);

  const nextSlug = ((text: string): string => {
    const base = slugifyHeading(text) || 'section';
    if (!seen.has(base)) {
      seen.add(base);
      counts.set(base, 0);
      return base;
    }

    let suffix = (counts.get(base) ?? 0) + 1;
    let candidate = `${base}-${suffix}`;
    while (seen.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    counts.set(base, suffix);
    seen.add(candidate);
    return candidate;
  }) as HeadingSlugger;

  nextSlug.clone = () => buildHeadingSlugger(seen, counts);

  return nextSlug;
}

/**
 * Creates a stateful heading slugger that disambiguates duplicate headings
 * by appending `-1`, `-2`, ... (avoiding collisions with explicit suffixes).
 */
export function createHeadingSlugger(): HeadingSlugger {
  return buildHeadingSlugger();
}

export interface ParsedWikilink {
  raw: string;
  target: string;
  heading: string;
  alias: string;
  displayText: string;
  isEmbed: boolean;
}

export interface ResolvedWikilink {
  path: string | null;
  headingSlug: string;
  exists: boolean;
  suggestedCreateRelPath: string;
}

export interface WikilinkCandidate {
  name: string;
  displayTitle: string;
  relPath: string;
  path: string;
}

const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;

function stripMarkdownExt(name: string): string {
  const stripped = name.replace(MARKDOWN_EXT_RE, '');
  return stripped.length > 0 ? stripped : name;
}

function basenameWithoutMd(target: string): string {
  const normalized = target.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normalized.lastIndexOf('/');
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  return stripMarkdownExt(base);
}

function hasExplicitNonMarkdownExt(target: string): boolean {
  const normalized = target.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normalized.lastIndexOf('/');
  const lastSeg = slash === -1 ? normalized : normalized.slice(slash + 1);
  if (MARKDOWN_EXT_RE.test(lastSeg)) {
    return false;
  }
  const dotIdx = lastSeg.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === lastSeg.length - 1) {
    return false;
  }
  const ext = lastSeg.slice(dotIdx + 1);
  return /^[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(ext);
}

/**
 * Parses the inner payload of a `[[...]]` or `![[...]]` wikilink.
 */
export function parseWikilinkInner(
  inner: string,
  isEmbed = false
): ParsedWikilink | null {
  if (
    !inner ||
    /[\r\n]/.test(inner) ||
    inner.includes('[[') ||
    inner.includes(']]')
  ) {
    return null;
  }

  const unescaped = inner.replace(/\\\|/g, '|');
  const pipeIdx = unescaped.indexOf('|');
  const linkPart = (
    pipeIdx === -1 ? unescaped : unescaped.slice(0, pipeIdx)
  ).trim();
  const alias = pipeIdx === -1 ? '' : unescaped.slice(pipeIdx + 1).trim();

  const hashIdx = linkPart.indexOf('#');
  const target = (
    hashIdx === -1 ? linkPart : linkPart.slice(0, hashIdx)
  ).trim();
  const heading = hashIdx === -1 ? '' : linkPart.slice(hashIdx + 1).trim();

  if (!target && !heading) {
    return null;
  }

  let displayText: string;
  if (alias.length > 0) {
    displayText = alias;
  } else if (target && heading) {
    displayText = `${basenameWithoutMd(target)}#${heading}`;
  } else if (target) {
    displayText = basenameWithoutMd(target);
  } else {
    displayText = `#${heading}`;
  }

  return {
    raw: `${isEmbed ? '!' : ''}[[${inner}]]`,
    target,
    heading,
    alias,
    displayText,
    isEmbed,
  };
}

/**
 * Scans a single line for `[[...]]` and `![[...]]` wikilinks, skipping inline
 * backtick code spans and backslash-escaped `\[[` or `\![[` sequences.
 */
export function findWikilinksInLine(
  lineText: string
): Array<ParsedWikilink & { from: number; to: number }> {
  const results: Array<ParsedWikilink & { from: number; to: number }> = [];
  const len = lineText.length;
  let i = 0;

  while (i < len) {
    const ch = lineText.charCodeAt(i);

    // Backslash escapes: skip escaped `\![[`, `\[[`, or single escaped char.
    if (ch === 0x5c /* \ */) {
      if (lineText.startsWith('\\![[', i)) {
        i += 4;
      } else if (lineText.startsWith('\\[[', i)) {
        i += 3;
      } else {
        i += i + 1 < len ? 2 : 1;
      }
      continue;
    }

    // Backtick inline code spans (CommonMark matching backtick run length).
    if (ch === 0x60 /* ` */) {
      let tickEnd = i + 1;
      while (tickEnd < len && lineText.charCodeAt(tickEnd) === 0x60) {
        tickEnd++;
      }
      const tickCount = tickEnd - i;
      let scan = tickEnd;
      let matchedClose = -1;
      while (scan < len) {
        if (lineText.charCodeAt(scan) === 0x60) {
          let closeEnd = scan + 1;
          while (closeEnd < len && lineText.charCodeAt(closeEnd) === 0x60) {
            closeEnd++;
          }
          if (closeEnd - scan === tickCount) {
            matchedClose = closeEnd;
            break;
          }
          scan = closeEnd;
          continue;
        }
        scan++;
      }
      i = matchedClose !== -1 ? matchedClose : tickEnd;
      continue;
    }

    // Check `![[` embed or `[[` wikilink.
    let isEmbed = false;
    let contentStart = -1;

    if (
      ch === 0x21 /* ! */ &&
      i + 2 < len &&
      lineText.charCodeAt(i + 1) === 0x5b /* [ */ &&
      lineText.charCodeAt(i + 2) === 0x5b /* [ */
    ) {
      isEmbed = true;
      contentStart = i + 3;
    } else if (
      ch === 0x5b /* [ */ &&
      i + 1 < len &&
      lineText.charCodeAt(i + 1) === 0x5b /* [ */
    ) {
      contentStart = i + 2;
    }

    if (contentStart !== -1) {
      const closeIdx = lineText.indexOf(']]', contentStart);
      if (closeIdx === -1) {
        break;
      }
      const inner = lineText.slice(contentStart, closeIdx);
      const parsed = parseWikilinkInner(inner, isEmbed);
      if (parsed) {
        results.push({
          ...parsed,
          from: i,
          to: closeIdx + 2,
        });
        i = closeIdx + 2;
        continue;
      }
      i = contentStart;
      continue;
    }

    i++;
  }

  return results;
}

interface FlatTreeFile {
  node: TreeNode;
  normalizedPath: string;
  relPath: string;
  relPathNoExt: string;
  basename: string;
  basenameNoExt: string;
  dirPath: string;
}

interface VaultTreeIndex {
  files: FlatTreeFile[];
  byExactPath: Map<string, FlatTreeFile>;
  byLowerPath: Map<string, FlatTreeFile>;
  byExactRelPath: Map<string, FlatTreeFile>;
  byLowerRelPath: Map<string, FlatTreeFile>;
  byExactRelPathNoExt: Map<string, FlatTreeFile>;
  byLowerRelPathNoExt: Map<string, FlatTreeFile>;
  byLowerBasename: Map<string, FlatTreeFile[]>;
  byLowerBasenameNoExt: Map<string, FlatTreeFile[]>;
  markdownCandidates: WikilinkCandidate[];
}

const NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

const vaultTreeIndexCache = new WeakMap<
  TreeNode[],
  Map<string, VaultTreeIndex>
>();

function countPathDepth(relPath: string): number {
  let depth = 1;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath.charCodeAt(i) === 0x2f /* / */) {
      depth += 1;
    }
  }
  return depth;
}

function getParentDir(path: string): string {
  const normalized = normalizePosixPath(path);
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return '';
  if (slash === 0) return '/';
  return normalized.slice(0, slash);
}

function buildVaultTreeIndex(
  tree: TreeNode[],
  vaultPath: string
): VaultTreeIndex {
  const files: FlatTreeFile[] = [];
  const byExactPath = new Map<string, FlatTreeFile>();
  const byLowerPath = new Map<string, FlatTreeFile>();
  const byExactRelPath = new Map<string, FlatTreeFile>();
  const byLowerRelPath = new Map<string, FlatTreeFile>();
  const byExactRelPathNoExt = new Map<string, FlatTreeFile>();
  const byLowerRelPathNoExt = new Map<string, FlatTreeFile>();
  const byLowerBasename = new Map<string, FlatTreeFile[]>();
  const byLowerBasenameNoExt = new Map<string, FlatTreeFile[]>();

  const rawMdEntries: Array<{
    displayTitle: string;
    relPath: string;
    relPathNoExt: string;
    path: string;
    depth: number;
  }> = [];
  const titleCounts = new Map<string, number>();

  const visit = (nodes: TreeNode[]) => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node.isDir) {
        if (node.children && node.children.length > 0) {
          visit(node.children);
        }
        continue;
      }
      const normalizedPath = normalizePosixPath(node.path);
      const relPath =
        toVaultRelativePath(normalizedPath, vaultPath) || node.name;
      const slash = relPath.lastIndexOf('/');
      const basename = slash === -1 ? relPath : relPath.slice(slash + 1);
      const relPathNoExt = stripMarkdownExt(relPath);
      const basenameNoExt = stripMarkdownExt(basename);
      const file: FlatTreeFile = {
        node,
        normalizedPath,
        relPath,
        relPathNoExt,
        basename,
        basenameNoExt,
        dirPath: getParentDir(normalizedPath),
      };
      files.push(file);

      if (!byExactPath.has(normalizedPath)) {
        byExactPath.set(normalizedPath, file);
      }
      const lowerPath = normalizedPath.toLowerCase();
      if (!byLowerPath.has(lowerPath)) {
        byLowerPath.set(lowerPath, file);
      }

      if (!byExactRelPath.has(relPath)) {
        byExactRelPath.set(relPath, file);
      }
      const lowerRelPath = relPath.toLowerCase();
      if (!byLowerRelPath.has(lowerRelPath)) {
        byLowerRelPath.set(lowerRelPath, file);
      }

      if (!byExactRelPathNoExt.has(relPathNoExt)) {
        byExactRelPathNoExt.set(relPathNoExt, file);
      }
      const lowerRelPathNoExt = relPathNoExt.toLowerCase();
      if (!byLowerRelPathNoExt.has(lowerRelPathNoExt)) {
        byLowerRelPathNoExt.set(lowerRelPathNoExt, file);
      }

      const lowerBase = basename.toLowerCase();
      let baseBucket = byLowerBasename.get(lowerBase);
      if (!baseBucket) {
        baseBucket = [];
        byLowerBasename.set(lowerBase, baseBucket);
      }
      baseBucket.push(file);

      const lowerBaseNoExt = basenameNoExt.toLowerCase();
      let baseNoExtBucket = byLowerBasenameNoExt.get(lowerBaseNoExt);
      if (!baseNoExtBucket) {
        baseNoExtBucket = [];
        byLowerBasenameNoExt.set(lowerBaseNoExt, baseNoExtBucket);
      }
      baseNoExtBucket.push(file);

      const isMd =
        node.isMarkdown === true ||
        (node.isMarkdown === undefined && MARKDOWN_EXT_RE.test(node.name));
      if (isMd) {
        const displayTitle = stripMarkdownExt(node.name);
        const titleKey = displayTitle.toLowerCase();
        titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
        rawMdEntries.push({
          displayTitle,
          relPath,
          relPathNoExt,
          path: node.path,
          depth: countPathDepth(relPath),
        });
      }
    }
  };

  visit(tree);

  const sortableCandidates = rawMdEntries.map((entry) => {
    const isDuplicate =
      (titleCounts.get(entry.displayTitle.toLowerCase()) ?? 0) > 1;
    return {
      depth: entry.depth,
      candidate: {
        name: isDuplicate ? entry.relPathNoExt : entry.displayTitle,
        displayTitle: entry.displayTitle,
        relPath: entry.relPath,
        path: entry.path,
      },
    };
  });

  sortableCandidates.sort((a, b) => {
    if (a.depth !== b.depth) {
      return a.depth - b.depth;
    }
    const titleCmp = NAME_COLLATOR.compare(
      a.candidate.displayTitle,
      b.candidate.displayTitle
    );
    if (titleCmp !== 0) {
      return titleCmp;
    }
    return NAME_COLLATOR.compare(a.candidate.relPath, b.candidate.relPath);
  });

  const markdownCandidates: WikilinkCandidate[] = sortableCandidates.map(
    (item) => item.candidate
  );

  return {
    files,
    byExactPath,
    byLowerPath,
    byExactRelPath,
    byLowerRelPath,
    byExactRelPathNoExt,
    byLowerRelPathNoExt,
    byLowerBasename,
    byLowerBasenameNoExt,
    markdownCandidates,
  };
}

function getVaultTreeIndex(
  tree: TreeNode[],
  vaultPath: string
): VaultTreeIndex {
  let byVault = vaultTreeIndexCache.get(tree);
  if (!byVault) {
    byVault = new Map<string, VaultTreeIndex>();
    vaultTreeIndexCache.set(tree, byVault);
  }
  let cached = byVault.get(vaultPath);
  if (!cached) {
    cached = buildVaultTreeIndex(tree, vaultPath);
    byVault.set(vaultPath, cached);
  }
  return cached;
}

function ensureMdSuffix(relPath: string): string {
  if (MARKDOWN_EXT_RE.test(relPath)) {
    return relPath;
  }
  return `${relPath}.md`;
}

/**
 * Resolves a wikilink target and optional heading against the current vault tree.
 */
export function resolveWikilinkTarget(
  target: string,
  heading: string,
  tree: TreeNode[],
  activeFilePath: string,
  vaultPath: string
): ResolvedWikilink {
  const headingSlug = heading ? slugifyHeading(heading) : '';
  const trimmedTarget = target.trim();

  if (!trimmedTarget) {
    return {
      path: activeFilePath || null,
      headingSlug,
      exists: Boolean(activeFilePath),
      suggestedCreateRelPath: '',
    };
  }

  const targetClean = trimmedTarget.replace(/\\/g, '/');
  const explicitNonMd = hasExplicitNonMarkdownExt(targetClean);
  const index = getVaultTreeIndex(tree, vaultPath);
  const { byExactPath, byLowerPath } = index;

  const isExplicitRelative =
    targetClean.startsWith('./') || targetClean.startsWith('../');

  const resolveRelativeAgainstActive = (): ResolvedWikilink | null => {
    const candidateTargets = [targetClean];
    if (!explicitNonMd && !MARKDOWN_EXT_RE.test(targetClean)) {
      candidateTargets.push(
        `${targetClean}.md`,
        `${targetClean}.markdown`,
        `${targetClean}.mdx`
      );
    }

    for (const candidate of candidateTargets) {
      const resolved = resolveRelativeMarkdownLink(
        candidate,
        activeFilePath,
        vaultPath
      );
      if (!resolved) continue;
      const normalizedResolved = normalizePosixPath(resolved);
      const exactMatch = byExactPath.get(normalizedResolved);
      if (exactMatch) {
        return {
          path: exactMatch.node.path,
          headingSlug,
          exists: true,
          suggestedCreateRelPath: '',
        };
      }
      const ciMatch = byLowerPath.get(normalizedResolved.toLowerCase());
      if (ciMatch) {
        return {
          path: ciMatch.node.path,
          headingSlug,
          exists: true,
          suggestedCreateRelPath: '',
        };
      }
    }
    return null;
  };

  const resolveVaultRelative = (): ResolvedWikilink | null => {
    const relQuery = targetClean.replace(/^\/+/, '').replace(/^\.\//, '');
    if (explicitNonMd) {
      const ciRel =
        index.byExactRelPath.get(relQuery) ??
        index.byLowerRelPath.get(relQuery.toLowerCase());
      if (ciRel) {
        return {
          path: ciRel.node.path,
          headingSlug,
          exists: true,
          suggestedCreateRelPath: '',
        };
      }
    } else {
      const relQueryNoExt = stripMarkdownExt(relQuery);
      const relQueryLower = relQueryNoExt.toLowerCase();
      const ciRel =
        index.byExactRelPathNoExt.get(relQueryNoExt) ??
        index.byLowerRelPathNoExt.get(relQueryLower);
      if (ciRel) {
        return {
          path: ciRel.node.path,
          headingSlug,
          exists: true,
          suggestedCreateRelPath: '',
        };
      }
    }
    return null;
  };

  // Priority 1 & 2: Explicit `./` or `../` resolves relative to active note first;
  // bare slash paths (e.g. `a/note` emitted by `[[` autocomplete) resolve vault-root-relative
  // first so `a/note` from `a/current.md` never accidentally opens `a/a/note.md`.
  if (isExplicitRelative) {
    const relHit = resolveRelativeAgainstActive();
    if (relHit) return relHit;
  } else if (targetClean.includes('/')) {
    const vaultRelHit = resolveVaultRelative();
    if (vaultRelHit) return vaultRelHit;
    if (!targetClean.startsWith('/')) {
      const relHit = resolveRelativeAgainstActive();
      if (relHit) return relHit;
    }
  }

  // Priority 3: Basename match across tree files
  if (!targetClean.includes('/')) {
    const targetKey = explicitNonMd
      ? targetClean
      : stripMarkdownExt(targetClean);
    const bucket = explicitNonMd
      ? index.byLowerBasename.get(targetKey.toLowerCase())
      : index.byLowerBasenameNoExt.get(targetKey.toLowerCase());

    if (bucket && bucket.length > 0) {
      if (bucket.length === 1) {
        return {
          path: bucket[0].node.path,
          headingSlug,
          exists: true,
          suggestedCreateRelPath: '',
        };
      }

      const activeDir = activeFilePath
        ? getParentDir(
            activeFilePath.startsWith('/') || !vaultPath
              ? activeFilePath
              : `${normalizePosixPath(vaultPath)}/${activeFilePath}`
          )
        : '';

      const matches = [...bucket];
      matches.sort((a, b) => {
        const aSameDir = activeDir !== '' && a.dirPath === activeDir ? 0 : 1;
        const bSameDir = activeDir !== '' && b.dirPath === activeDir ? 0 : 1;
        if (aSameDir !== bSameDir) return aSameDir - bSameDir;

        if (a.relPath.length !== b.relPath.length) {
          return a.relPath.length - b.relPath.length;
        }

        const aExact =
          (explicitNonMd ? a.basename : a.basenameNoExt) === targetKey ? 0 : 1;
        const bExact =
          (explicitNonMd ? b.basename : b.basenameNoExt) === targetKey ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;

        return NAME_COLLATOR.compare(a.relPath, b.relPath);
      });

      return {
        path: matches[0].node.path,
        headingSlug,
        exists: true,
        suggestedCreateRelPath: '',
      };
    }
  }

  // No match found: compute suggestedCreateRelPath
  let suggestedCreateRelPath: string;
  if (targetClean.includes('/')) {
    if (targetClean.startsWith('./') || targetClean.startsWith('../')) {
      const resolvedAbs = resolveRelativeMarkdownLink(
        targetClean,
        activeFilePath,
        vaultPath
      );
      const rel = resolvedAbs
        ? toVaultRelativePath(resolvedAbs, vaultPath)
        : targetClean.replace(/^(?:\.\.?\/)+/, '');
      suggestedCreateRelPath = ensureMdSuffix(rel.replace(/^\/+/, ''));
    } else {
      suggestedCreateRelPath = ensureMdSuffix(targetClean.replace(/^\/+/, ''));
    }
  } else {
    const activeRelPath = activeFilePath
      ? toVaultRelativePath(activeFilePath, vaultPath)
      : '';
    const lastSlash = activeRelPath.lastIndexOf('/');
    const activeRelDir =
      lastSlash > 0 ? activeRelPath.slice(0, lastSlash) : '';
    const fileName = ensureMdSuffix(targetClean);
    suggestedCreateRelPath = activeRelDir
      ? `${activeRelDir}/${fileName}`
      : fileName;
  }

  return {
    path: null,
    headingSlug,
    exists: false,
    suggestedCreateRelPath,
  };
}

/**
 * Collects all Markdown files in the vault tree formatted for `[[` autocomplete.
 */
export function collectVaultMarkdownCandidates(
  tree: TreeNode[],
  vaultPath: string
): WikilinkCandidate[] {
  return getVaultTreeIndex(tree, vaultPath).markdownCandidates;
}
