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

function parentDirSegments(filePath: string): string[] {
  const lastSlash = filePath.lastIndexOf('/');
  return lastSlash > 0
    ? filePath.slice(0, lastSlash).split('/').filter(Boolean)
    : [];
}

function formatNormalizedPosixPath(
  baseParts: string[],
  relParts: string[]
): string | null {
  const resolved = normalizeSegments(baseParts, relParts);
  return resolved.length > 0 ? `/${resolved.join('/')}` : null;
}

export function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function extractPathBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIdx = normalized.lastIndexOf('/');
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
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
  const match = rawUrl.trim().match(SAFE_LOCAL_FILE_URL_RE);
  if (!match) return null;
  const pathPart = match[1].split('#')[0].split('?')[0];
  if (!pathPart) return null;
  return formatNormalizedPosixPath([], safeDecodeUriSegment(pathPart).split('/'));
}

/**
 * Returns true if the path (ignoring `#hash` and `?query`) has a Markdown extension.
 */
export function isMarkdownFilePath(filePath: string): boolean {
  const pathOnly = filePath.trim().split('#')[0].split('?')[0];
  return MARKDOWN_EXT_RE.test(pathOnly);
}

/**
 * Resolves an already URI-decoded relative, absolute POSIX, or `file:///`
 * Markdown path against the active file and vault root without decoding `%`
 * sequences again. A leading `/` means the vault root unless the path is already
 * inside the vault or under a macOS root such as `/Users`. When `activeFilePath` is
 * an absolute POSIX path, `..` segments resolve naturally against its directory
 * without clamping at `vaultPath` so cross-vault links like
 * `../../OtherVault/note.md` resolve to their real absolute path.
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
    return formatNormalizedPosixPath([], filePosix.split('/'));
  }

  const normalizedVault = vaultPath.replace(/\/+$/, '');
  const relParts = decoded.split('/');

  if (decoded.startsWith('/')) {
    const resolvedAbs = normalizeSegments([], relParts);
    if (resolvedAbs.length === 0) return null;
    const absPath = `/${resolvedAbs.join('/')}`;
    // "/Folder/Note.md" means "from the vault root" (Obsidian and AI links) unless
    // the path is already inside the vault or a real macOS path.
    if (
      !normalizedVault ||
      absPath.toLowerCase().startsWith(`${normalizedVault.toLowerCase()}/`) ||
      isFilesystemRootPath(absPath, normalizedVault)
    ) {
      return absPath;
    }
    const vaultParts = normalizedVault.split('/').filter(Boolean);
    return `/${[...vaultParts, ...resolvedAbs].join('/')}`;
  }

  const baseDirParts = parentDirSegments(activeFilePath);
  if (!activeFilePath.startsWith('/') && normalizedVault) {
    const resolvedRel = normalizeSegments(baseDirParts, relParts);
    if (resolvedRel.length === 0) return null;
    const vaultParts = normalizedVault.split('/').filter(Boolean);
    return `/${[...vaultParts, ...resolvedRel].join('/')}`;
  }

  return formatNormalizedPosixPath(baseDirParts, relParts);
}

/**
 * Resolves a relative, absolute POSIX, or local `file:///` Markdown link
 * against the active file and vault root. Absolute POSIX paths stay absolute;
 * only relative paths are joined. When `activeFilePath` is absolute, `../`
 * traverses naturally to support cross-vault links.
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

  return resolveDecodedMarkdownPath(
    safeDecodeUriSegment(pathOnly),
    activeFilePath,
    vaultPath
  );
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
 * clean plain text suitable for outline labels and heading slug generation.
 */
export function stripInlineMarkdownForSlug(
  raw: string,
  options?: { stripClosingHashes?: boolean }
): string {
  let text =
    options?.stripClosingHashes === false
      ? raw.trim()
      : raw.trim().replace(/[ \t]+#+[ \t]*$/, '').trim();
  if (!text) return '';

  // 1. Protect inline code spans (CommonMark exact backtick-count matching,
  //    keeping `\` literal inside code spans) and backslash-escaped punctuation
  //    (leaving `\|` for wikilink alias splitting before unescaping remaining `\|`).
  const placeholders: string[] = [];
  const putPlaceholder = (value: string): string => {
    const token = `\u0000SLG${placeholders.length}\u0000`;
    placeholders.push(value);
    return token;
  };

  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (/[\\`*_{}[\]()#+\-.!~<>]/.test(next)) {
        out += putPlaceholder(next);
        i += 2;
        continue;
      }
    }
    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === '`') {
        tickEnd++;
      }
      const tickLen = tickEnd - i;
      let search = tickEnd;
      let closeStart = -1;
      while (search < text.length) {
        const idx = text.indexOf('`', search);
        if (idx === -1) break;
        let end = idx;
        while (end < text.length && text[end] === '`') {
          end++;
        }
        if (end - idx === tickLen) {
          closeStart = idx;
          break;
        }
        search = end;
      }
      if (closeStart !== -1) {
        const inner = text.slice(tickEnd, closeStart);
        const cleaned =
          inner.length >= 2 &&
          inner.startsWith(' ') &&
          inner.endsWith(' ') &&
          /[^ ]/.test(inner)
            ? inner.slice(1, -1)
            : inner;
        out += putPlaceholder(cleaned);
        i = closeStart + tickLen;
        continue;
      }
      out += text.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }
    out += ch;
    i++;
  }
  text = out;

  // 2. Strip Obsidian comments and HTML comments.
  text = text.replace(/%%[\s\S]*?%%/g, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');

  // 3. Unwrap autolinks before stripping inline HTML tags.
  text = text.replace(/<((?:https?|mailto):[^>\s]+)>/gi, '$1');
  text = text.replace(/<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/g, '$1');

  // 4. Strip inline HTML tags.
  text = text.replace(
    /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^<>])*?)?\/?>/g,
    ''
  );

  // 5. Images: ![alt](url) / ![alt][ref] -> alt (allowing one level of balanced parens in URLs).
  text = text.replace(/!\[([^\]]*)\]\((?:[^()]*|\([^()]*\))*\)/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');

  // 6. Wikilinks & embeds: [[target|alias]] -> alias, [[target]] -> target
  text = text.replace(/!?\[\[([^\]]+)\]\]/g, (_match, inner: string) => {
    const unescaped = inner.replace(/\\\|/g, '|');
    const pipeIdx = unescaped.indexOf('|');
    if (pipeIdx !== -1) {
      const alias = unescaped.slice(pipeIdx + 1).trim();
      return alias.length > 0 ? alias : unescaped.slice(0, pipeIdx).trim();
    }
    return unescaped.trim();
  });
  text = text.replace(/\\\|/g, '|');

  // 7. Inline and reference Markdown links: [label](url) / [label][ref] -> label
  text = text.replace(/\[([^\]]+)\]\((?:[^()]*|\([^()]*\))*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // 8. Strip nested bold/italic/strikethrough/highlight markers.
  for (let pass = 0; pass < 4; pass++) {
    const prev = text;
    text = text.replace(/~~([^~]+?)~~/g, '$1');
    text = text.replace(/==([^=]+?)==/g, '$1');
    text = text.replace(/\*\*\*(?!\s)((?:(?!\*\*\*).)+?)(?<!\s)\*\*\*/g, '$1');
    text = text.replace(/\*\*(?!\s)((?:(?!\*\*).)+?)(?<!\s)\*\*/g, '$1');
    text = text.replace(/(?<!\*)\*(?!\s|\*)([^*]+?)(?<!\s|\*)\*(?!\*)/g, '$1');
    text = text.replace(
      /(^|[^\p{L}\p{N}])___(?!\s)((?:(?!___).)+?)(?<!\s)___(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    text = text.replace(
      /(^|[^\p{L}\p{N}])__(?!\s)((?:(?!__).)+?)(?<!\s)__(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    text = text.replace(
      /(^|[^\p{L}\p{N}])_(?!\s|_)([^_]+?)(?<!\s|_)_(?=[^\p{L}\p{N}]|$)/gu,
      '$1$2'
    );
    if (text === prev) break;
  }

  // 9. Restore inline code spans and escaped punctuation.
  text = text.replace(/\u0000SLG(\d+)\u0000/g, (_match, idxStr: string) => {
    const idx = Number(idxStr);
    return placeholders[idx] ?? '';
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
  return stripMarkdownExt(extractPathBasename(target));
}

const KNOWN_ATTACHMENT_EXTS: ReadonlySet<string> = new Set([
  // Images
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'avif',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'heic',
  'heif',
  'jfif',
  // Video
  'mp4',
  'mov',
  'webm',
  'm4v',
  'mkv',
  'avi',
  'ogv',
  '3gp',
  // Audio
  'mp3',
  'wav',
  'm4a',
  'ogg',
  'flac',
  'aac',
  'opus',
  'weba',
  'aiff',
  'aif',
  'wma',
  // Documents, canvas, diagrams, office, archives
  'pdf',
  'canvas',
  'excalidraw',
  'drawio',
  'epub',
  'djvu',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
  'rtf',
  'csv',
  'tsv',
  'zip',
  'tar',
  'gz',
  'tgz',
  '7z',
  'rar',
  'bz2',
  'xz',
  'psd',
  'eps',
  'sketch',
  'fig',
  'xd',
]);

function hasExplicitNonMarkdownExt(target: string): boolean {
  const lastSeg = extractPathBasename(target);
  if (MARKDOWN_EXT_RE.test(lastSeg)) {
    return false;
  }
  const dotIdx = lastSeg.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === lastSeg.length - 1) {
    return false;
  }
  const ext = lastSeg.slice(dotIdx + 1).toLowerCase();
  return KNOWN_ATTACHMENT_EXTS.has(ext);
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

/** Files of the open vault, so links like "/Users/Note.md" can be checked against it. */
let openVault: { path: string; tree: TreeNode[] } = { path: '', tree: [] };

export function setOpenVaultTree(vaultPath: string, tree: TreeNode[]): void {
  openVault = { path: vaultPath.replace(/\/+$/, ''), tree };
}

// Nothing real sits directly in /Users or /private, so "/Users/Note.md" is a vault link.
const FILESYSTEM_PATH_RE =
  /^\/(?:tmp|(?:Users|Volumes|private|var|Applications|System)\/[^/]+)\//;

/**
 * Whether a link or image path starting with "/" is a real macOS path rather
 * than a path from the vault root. A file that exists there in the open vault
 * wins, e.g. in a vault folder named "Users" or "tmp".
 */
export function isFilesystemRootPath(path: string, vaultPath: string): boolean {
  if (!FILESYSTEM_PATH_RE.test(path)) return false;
  if (openVault.tree.length === 0 || openVault.path !== vaultPath) return true;
  const relPath = normalizePosixPath(path).slice(1).toLowerCase();
  return !getVaultTreeIndex(openVault.tree, vaultPath).byLowerRelPath.has(relPath);
}

interface VaultTreeIndex {
  files: FlatTreeFile[];
  byLowerPath: Map<string, FlatTreeFile[]>;
  byLowerRelPath: Map<string, FlatTreeFile[]>;
  byLowerRelPathNoExt: Map<string, FlatTreeFile[]>;
  byLowerBasename: Map<string, FlatTreeFile[]>;
  byLowerBasenameNoExt: Map<string, FlatTreeFile[]>;
  markdownCandidates: WikilinkCandidate[];
}

function pushBucket(
  map: Map<string, FlatTreeFile[]>,
  key: string,
  file: FlatTreeFile
): void {
  const lower = key.toLowerCase();
  let bucket = map.get(lower);
  if (!bucket) {
    bucket = [];
    map.set(lower, bucket);
  }
  bucket.push(file);
}

function findInBucket(
  map: Map<string, FlatTreeFile[]>,
  key: string,
  pickField: (file: FlatTreeFile) => string
): FlatTreeFile | undefined {
  const bucket = map.get(key.toLowerCase());
  if (!bucket || bucket.length === 0) return undefined;
  if (bucket.length === 1) return bucket[0];
  return bucket.find((file) => pickField(file) === key) ?? bucket[0];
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
  const byLowerPath = new Map<string, FlatTreeFile[]>();
  const byLowerRelPath = new Map<string, FlatTreeFile[]>();
  const byLowerRelPathNoExt = new Map<string, FlatTreeFile[]>();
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

      pushBucket(byLowerPath, normalizedPath, file);
      pushBucket(byLowerRelPath, relPath, file);
      pushBucket(byLowerRelPathNoExt, relPathNoExt, file);
      pushBucket(byLowerBasename, basename, file);
      pushBucket(byLowerBasenameNoExt, basenameNoExt, file);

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
    byLowerPath,
    byLowerRelPath,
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
      const match = findInBucket(
        index.byLowerPath,
        normalizedResolved,
        (file) => file.normalizedPath
      );
      if (match) {
        return {
          path: match.node.path,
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
    const match = explicitNonMd
      ? findInBucket(index.byLowerRelPath, relQuery, (file) => file.relPath)
      : findInBucket(
          index.byLowerRelPathNoExt,
          stripMarkdownExt(relQuery),
          (file) => file.relPathNoExt
        );
    if (match) {
      return {
        path: match.node.path,
        headingSlug,
        exists: true,
        suggestedCreateRelPath: '',
      };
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
    const relHit = resolveRelativeAgainstActive();
    if (relHit) return relHit;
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

      const activeDirLower = activeDir.toLowerCase();
      const matches = [...bucket];
      matches.sort((a, b) => {
        const aSameDir =
          activeDirLower !== '' && a.dirPath.toLowerCase() === activeDirLower
            ? 0
            : 1;
        const bSameDir =
          activeDirLower !== '' && b.dirPath.toLowerCase() === activeDirLower
            ? 0
            : 1;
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
