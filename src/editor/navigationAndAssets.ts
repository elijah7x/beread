import type { ContextChip, HtmlBlockSlice, TreeNode } from '../types';
import { resolveWikilinkTarget, slugifyHeading } from '../utils/markdownLink';
import { resolveLocalAssetUrl } from '../services/bridge';
import { utf8ByteLength } from '../html_blocks/offsetMapper';
import { LruCache } from './richMedia';

const DIRECT_ASSET_SCHEME_RE = /^(?:https?:\/\/|data:|blob:|asset:|tauri:)/i;
const DEFAULT_HTML_BLOCK_EXCERPT_LIMIT = 8000;
const NOTE_EMBED_CONTENT_CACHE_MAX = 128;

interface NoteEmbedContentEntry {
  content: string;
  revision: number;
}

const noteEmbedContentCache = new LruCache<string, NoteEmbedContentEntry>(
  NOTE_EMBED_CONTENT_CACHE_MAX
);

export function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function decodeHashHeadingSlug(rawHref: string): string {
  const hashIdx = rawHref.indexOf('#');
  const decodedHash =
    hashIdx !== -1 ? safeDecodeUriComponent(rawHref.slice(hashIdx + 1)) : '';
  return decodedHash ? slugifyHeading(decodedHash) : '';
}

export function resolveVaultWikilinkAsset(
  rawTarget: string,
  tree: TreeNode[],
  baseFilePath: string,
  vaultPath: string
): string {
  const cleaned = rawTarget.trim();
  if (!cleaned) return '';
  if (DIRECT_ASSET_SCHEME_RE.test(cleaned)) return cleaned;

  if (tree.length > 0) {
    const resolved = resolveWikilinkTarget(
      cleaned,
      '',
      tree,
      baseFilePath,
      vaultPath
    );
    if (resolved.exists && resolved.path) {
      return resolveLocalAssetUrl(resolved.path, baseFilePath, vaultPath);
    }
  }

  const normalizedTarget = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
  const trimmedVault = vaultPath.trim().replace(/\/+$/, '');
  const fallbackSrc =
    !trimmedVault ||
    normalizedTarget.startsWith('assets/') ||
    cleaned.startsWith('/') ||
    cleaned.startsWith('../')
      ? cleaned
      : `${trimmedVault}/assets/${normalizedTarget}`;
  return resolveLocalAssetUrl(fallbackSrc, baseFilePath, vaultPath);
}

export function formatHtmlBlockExcerpt(
  rawHtml: string,
  maxChars = DEFAULT_HTML_BLOCK_EXCERPT_LIMIT
): string {
  return rawHtml.length <= maxChars
    ? rawHtml
    : `${rawHtml.slice(0, maxChars)}\n<!-- ... truncated ... -->`;
}

export function buildHtmlBlockChip(
  activeFilePath: string,
  slice: HtmlBlockSlice,
  focusedNodeText?: string | null
): ContextChip {
  const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
  return {
    id: `html_block:${activeFilePath}:${slice.startLine}-${slice.endLine}:${slice.blockId}`,
    kind: 'html_block',
    label: `${fileName} L${slice.startLine}-${slice.endLine}`,
    path: activeFilePath,
    startLine: slice.startLine,
    endLine: slice.endLine,
    excerpt: formatHtmlBlockExcerpt(slice.rawHtml),
    rawHtmlByteLen: utf8ByteLength(slice.rawHtml),
    ...(focusedNodeText ? { focusedNodeText } : {}),
  };
}

export function getCachedNoteEmbedContent(
  resolvedPath: string,
  revision?: number
): string | undefined {
  if (!resolvedPath) return undefined;
  const entry = noteEmbedContentCache.get(resolvedPath);
  if (!entry || entry.revision !== (revision ?? 0)) {
    return undefined;
  }
  return entry.content;
}

export function setCachedNoteEmbedContent(
  resolvedPath: string,
  content: string,
  revision?: number
): void {
  if (!resolvedPath) return;
  noteEmbedContentCache.set(resolvedPath, {
    content,
    revision: revision ?? 0,
  });
}

export function clearNoteEmbedContentCache(): void {
  noteEmbedContentCache.clear();
}
