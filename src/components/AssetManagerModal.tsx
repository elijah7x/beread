import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../styles/settings.css';
import { FRONTMATTER_RE } from '../editor/frontmatter';
import { classifyMediaKind as classifyRichMediaKind, type MediaKind } from '../editor/richMedia';
import { isFrontmatterSegment, segmentMarkdownDocument } from '../html_blocks/detector';
import { t as translate, useI18n } from '../i18n';
import * as bridge from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { TreeNode, VaultAssetEntry } from '../types';
import { displayFileName } from '../utils/fileName';
import {
  extractPathBasename,
  findWikilinksInLine,
  isMarkdownFilePath,
  resolveDecodedMarkdownPath,
  safeDecodeUriSegment,
} from '../utils/markdownLink';
import { formatBytes } from '../utils/releaseNotes';
import { isPathWithinVault, normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
import { CloseIcon, OpenFolderIcon, SearchIcon, TrashIcon } from './ChromeIcons';

export interface AssetManagerModalProps { open: boolean; onClose: () => void }
export interface MovedAssetRecord { oldAsset: VaultAssetEntry; newAbsPath: string; newRelPath: string; newName: string }
export interface DocumentRegion {
  kind: 'frontmatter' | 'prose' | 'code_block' | 'html_render' | 'uncertain_code_block';
  start: number;
  end: number;
  bodyStart?: number;
  bodyEnd?: number;
}
export interface ParsedMarkdownLinkSpan {
  fullStart: number;
  fullEnd: number;
  destStart: number;
  destEnd: number;
  angleBracket: boolean;
  rawPath: string;
  suffix: string;
  extendedUncertainRaw?: string;
}
export interface ParsedSrcsetCandidate {
  url: string;
  start: number;
  end: number;
  fallbackUrl?: string;
  fallbackStart?: number;
  fallbackEnd?: number;
}
export interface ParsedCssUrlSpan {
  rawUrl: string;
  innerStart: number;
  innerEnd: number;
  quote: '"' | "'" | '&quot;' | '&#39;' | '';
}

type AssetFilterTab = 'all' | 'scattered' | 'unused';
type AssetMediaKind = MediaKind | 'file';
interface NoteReference { notePath: string; noteName: string; noteRelPath: string }
interface AnalyzedAssetItem {
  asset: VaultAssetEntry;
  kind: AssetMediaKind;
  kindLabel: string;
  refs: NoteReference[];
  uncertainUnused?: boolean;
}
interface TextRange { start: number; end: number }
interface TextEdit extends TextRange { replacement: string }
interface LineSpan extends TextRange { text: string }
interface RewriteRule extends TextRange { format: (notePath: string, moved: MovedAssetRecord) => string }
interface ExtractedAssetRef {
  rawTarget: string;
  allowShortestName: boolean;
  fallbackTarget?: string;
  rewrite?: RewriteRule;
  fallbackRewrite?: RewriteRule;
}
interface ParsedFrontmatterScalar {
  valueStart: number;
  valueEnd: number;
  rawValue: string;
  decodedValue: string;
  quote: '"' | "'" | '';
}

export const ASSET_READ_CONCURRENCY = 6;

function getMediaKindLabel(kind: AssetMediaKind): string {
  switch (kind) {
    case 'image':
      return translate('图片', 'Image');
    case 'video':
      return translate('视频', 'Video');
    case 'audio':
      return translate('音频', 'Audio');
    case 'pdf':
      return 'PDF';
    case 'file':
    default:
      return translate('文件', 'File');
  }
}
const EXTRA_VIDEO_EXT_RE = /\.(?:mkv|avi|3gp)$/i;
const EXTRA_AUDIO_EXT_RE = /\.(?:opus|weba|aiff?)$/i;
const EXTERNAL_URL_RE = /^(?:https?:|mailto:|data:|blob:|javascript:|tauri:|asset:|#|\/\/)/i;
const FRONTMATTER_UNCLOSED_OPEN_RE = /^(?:\uFEFF)?---[ \t]*\r?\n/;
const HTML_SINGLE_URL_REWRITE_ATTRS = new Set(['src', 'poster', 'href', 'xlink:href']);
const HTML_SCAN_ONLY_URL_ATTRS = new Set([
  'data-src', 'data-poster', 'data-href', 'data-bg', 'data-background', 'data-url', 'content',
]);
const YAML_NEEDS_QUOTE_RE = /^[\s!&*?|>'"%@`[\]{},#-]|[\s]$|:\s|\s#|[\r\n]/;
const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
};
const H_WS_RE = /[ \t]*/y;
const WS_ONE_NL_RE = /[ \t]*(?:\r?\n[ \t]*)?/y;
const HTML_WS_RE = /\s*/y;
const HTML_FULL_OPEN_TAG_RE = /<[a-zA-Z][a-zA-Z0-9:-]*(?=[\s>]|\/?>)(?:"[^"]*"|'[^']*'|[^>"'])*>/y;
const HTML_ATTR_RE = /([^\s=/>"'<\u0000]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s><\u0000"'][^\s><\u0000]*)))?/y;
const ANGLE_DEST_RE = /<(?:\\[^\r\n]|[^<>\r\n\\])+>/y;
const QUOTED_TITLE_RE = /(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*')[ \t]*/y;
const CSS_QUOTED_URL_RE = /"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|&quot;([\s\S]*?)&quot;|&#39;([\s\S]*?)&#39;/iy;
const YAML_DQ_RE = /"(?:\\[\s\S]|[^"\\])*"/y;
const YAML_SQ_RE = /'(?:''|[^'])*'/y;
const TICK_RUN_RE = /`+/y;
const HR_LINE_RE = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function skipRe(text: string, pos: number, re: RegExp): number {
  re.lastIndex = pos;
  return pos + (re.exec(text)?.[0].length ?? 0);
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++;
        results[current] = await worker(items[current], current);
      }
    })
  );
  return results;
}

const normalizeAssetKey = (v: string): string => v.normalize('NFC').toLowerCase();
const normalizePathNfc = (v: string): string => normalizePosixPath(v).normalize('NFC');
const normalizeRelKey = (v: string): string => v.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC').toLowerCase();
const formatErr = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const maskSpanPreservingNewlines = (slice: string): string => slice.replace(/[^\r\n]/g, '\u0000');
const unescapeMarkdownDest = (raw: string): string => raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~ ])/g, '$1');

function getParentDir(filePath: string): string {
  const normalized = normalizePosixPath(filePath);
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

function classifyMediaKind(fileName: string): { kind: AssetMediaKind; label: string } {
  const dot = fileName.lastIndexOf('.');
  const kind: AssetMediaKind =
    dot <= 0 || dot >= fileName.length - 1
      ? 'file'
      : classifyRichMediaKind(fileName) ??
        (/\.jfif$/i.test(fileName) ? 'image' : EXTRA_VIDEO_EXT_RE.test(fileName) ? 'video' : EXTRA_AUDIO_EXT_RE.test(fileName) ? 'audio' : 'file');
  return { kind, label: getMediaKindLabel(kind) };
}

const isSupportedAttachmentFileName = (fileName: string): boolean => classifyMediaKind(fileName).kind !== 'file';

export function safeDecodeUriPath(raw: string): string {
  const whole = safeDecodeUriSegment(raw);
  return whole !== raw || !/%[0-9a-fA-F]{2}/.test(raw)
    ? whole
    : raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => safeDecodeUriSegment(seq));
}

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#39|#(\d+)|#x([0-9a-fA-F]+));/gi,
    (match, name: string, dec?: string, hex?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const code = Number.parseInt(dec ?? hex!, dec !== undefined ? 10 : 16);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match;
    }
  );
}

function escapeHtmlAttrValue(value: string, quote: '"' | "'" | ''): string {
  const escaped = value.replace(/&/g, '&amp;');
  if (quote === '"') return escaped.replace(/"/g, '&quot;');
  return quote === "'" ? escaped.replace(/'/g, '&#39;') : escaped;
}

function hasBalancedParens(value: string): boolean {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    if (ch === 0x28) depth += 1;
    else if (ch === 0x29 && --depth < 0) return false;
  }
  return depth === 0;
}

function encodeMarkdownDestPath(relPath: string, angleBracket: boolean): string {
  if (angleBracket) return relPath.replace(/</g, '%3C').replace(/>/g, '%3E');
  const encoded = relPath.replace(/ /g, '%20').replace(/\t/g, '%09');
  return hasBalancedParens(encoded) ? encoded : encoded.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function encodeCssUrlPath(relPath: string, quote: ParsedCssUrlSpan['quote']): string {
  if (quote === '') {
    return relPath.replace(/[ \t()"']/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  }
  if (quote === '"' || quote === "'") return relPath.replace(/\\/g, '\\\\').replaceAll(quote, `\\${quote}`);
  return escapeHtmlAttrValue(relPath, quote === '&quot;' ? '"' : "'");
}

function resolveDecodedPathToAbs(decodedTarget: string, notePath: string, vaultRoot: string): string | null {
  const trimmed = decodedTarget.trim();
  if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  const fileUrlMatch = normalized.match(/^file:\/\/(?:localhost)?(\/.*)$/i);
  if (fileUrlMatch) return normalizePosixPath(fileUrlMatch[1]);
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(normalized)) return null;
  if (normalized.startsWith('/') && vaultRoot && isPathWithinVault(normalized, vaultRoot)) {
    return normalizePosixPath(normalized);
  }
  return resolveDecodedMarkdownPath(normalized, notePath, vaultRoot);
}

function expandTargetVariants(rawTarget: string): string[] {
  const trimmed = rawTarget.trim();
  if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) return [];
  const withoutSuffix = trimmed.split(/[?#]/)[0]?.trim() ?? '';
  const bases = [
    ...(withoutSuffix ? [withoutSuffix] : []),
    ...(trimmed !== withoutSuffix && /[?#]/.test(trimmed) ? [trimmed] : []),
  ];
  const variants = new Set<string>();
  const add = (c: string) => { const cleaned = c.trim(); if (cleaned) variants.add(cleaned); };
  for (const base of bases) {
    add(safeDecodeUriPath(base));
    if (base.includes('\\')) {
      const unescaped = unescapeMarkdownDest(base);
      add(safeDecodeUriPath(unescaped));
      if (unescaped.includes('%')) add(unescaped);
    }
    if (base.includes('%')) add(base);
  }
  return Array.from(variants);
}

function computeRelativeLinkPath(fromFilePath: string, toAbsPath: string): string {
  const fromParts = getParentDir(fromFilePath).split('/').filter(Boolean);
  const toParts = normalizePosixPath(toAbsPath).split('/').filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common].normalize('NFC') === toParts[common].normalize('NFC')) {
    common += 1;
  }
  const up = fromParts.length - common;
  const down = toParts.slice(common).join('/');
  return up === 0 ? `./${down}` : `${'../'.repeat(up)}${down}`;
}

function splitUrlAndSuffix(rawUrl: string): { path: string; suffix: string } | null {
  const m = rawUrl.match(/^([^?#]+)([?#].*)?$/);
  return m ? { path: m[1], suffix: m[2] ?? '' } : null;
}

function isEscapedAt(text: string, index: number): boolean {
  let count = 0;
  for (let pos = index - 1; pos >= 0 && text.charCodeAt(pos) === 0x5c; pos -= 1) count += 1;
  return (count & 1) === 1;
}

function scanLinesWithOffsets(text: string, baseOffset = 0): LineSpan[] {
  const lines: LineSpan[] = [];
  for (const m of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    if (!m[0]) break;
    const start = baseOffset + (m.index ?? 0);
    lines.push({ start, end: start + m[0].length, text: m[1] });
  }
  return lines;
}

function advanceTabCols(ws: string, col = 0): number {
  for (let i = 0; i < ws.length; i += 1) {
    const ch = ws.charCodeAt(i);
    if (ch === 0x20) col += 1;
    else if (ch === 0x09) col += 4 - (col % 4);
    else break;
  }
  return col;
}

const measureLeadingIndent = (lineText: string): number => advanceTabCols(lineText);

function stripBlockquotePrefix(lineText: string): { depth: number; rest: string } {
  const m = /^(?: {0,3}>[ \t]?)+/.exec(lineText);
  return m ? { depth: m[0].split('>').length - 1, rest: lineText.slice(m[0].length) } : { depth: 0, rest: lineText };
}

function parseListMarkerContentIndent(lineText: string, baseIndent: number): number | null {
  const indent = measureLeadingIndent(lineText);
  if (indent > baseIndent + 3) return null;
  const rest = lineText.replace(/^[ \t]+/, '');
  const m = rest && !HR_LINE_RE.test(rest) ? rest.match(/^([-+*]|\d{1,9}[.)])([ \t]+|$)/) : null;
  if (!m) return null;
  const colAfterMarker = indent + m[1].length;
  const extra = advanceTabCols(m[2], colAfterMarker) - colAfterMarker;
  return colAfterMarker + (m[2].length === 0 || extra > 4 ? 1 : extra);
}

export function analyzeDocumentRegions(content: string): {
  regions: DocumentRegion[];
  unclosedFrontmatterRange: TextRange | null;
} {
  const regions: DocumentRegion[] = [];
  if (!content) return { regions, unclosedFrontmatterRange: null };

  const pushSpan = (kind: DocumentRegion['kind'], start: number, end: number, extra?: { bodyStart?: number; bodyEnd?: number }) => {
    if (end <= start) return;
    const prev = regions[regions.length - 1];
    if (!extra && prev && prev.kind === kind && prev.end === start && prev.bodyStart === undefined) {
      prev.end = end;
      return;
    }
    regions.push({ kind, start, end, ...extra });
  };

  let unclosedFrontmatterRange: TextRange | null = null;
  const segments = segmentMarkdownDocument(content);
  const allLines = scanLinesWithOffsets(content);

  if (!(segments.length > 0 && isFrontmatterSegment(segments[0])) && FRONTMATTER_UNCLOSED_OPEN_RE.test(content)) {
    const openEnd = content.indexOf('\n') + 1;
    let scanPos = openEnd;
    let sawYamlLine = false;
    for (let idx = 1; idx < allLines.length && !/^[ \t]*$/.test(allLines[idx].text); idx += 1) {
      if (/^[A-Za-z0-9_'"-]+\s*:|^[ \t]+(?:-\s|\S)/.test(allLines[idx].text)) sawYamlLine = true;
      scanPos = allLines[idx].end;
    }
    if (sawYamlLine && scanPos > openEnd) unclosedFrontmatterRange = { start: openEnd, end: scanPos };
  }

  let cursor = 0;
  let activeListIndent = 0;

  const scanMarkdownSegment = (segStart: number, segEnd: number) => {
    let inFence: { char: '`' | '~'; len: number; isHtmlRender: boolean; start: number; bodyStart: number; quoteDepth: number; maxCloseIndent: number } | null = null;
    let prevAllowsIndented = segStart === 0 || content[segStart - 1] === '\n' || content[segStart - 1] === '\r';
    let inIndentedCode = false;

    for (const line of scanLinesWithOffsets(content.slice(segStart, segEnd), segStart)) {
      const stripped = stripBlockquotePrefix(line.text);
      const trimmedLeft = stripped.rest.replace(/^[ \t]+/, '');
      if (inFence) {
        if (
          stripped.depth >= inFence.quoteDepth &&
          measureLeadingIndent(stripped.rest) <= inFence.maxCloseIndent &&
          trimmedLeft.startsWith(inFence.char.repeat(inFence.len)) &&
          trimmedLeft.replace(/[ \t]+$/, '').replaceAll(inFence.char, '') === ''
        ) {
          pushSpan(
            inFence.isHtmlRender ? 'html_render' : 'code_block',
            inFence.start,
            line.end,
            inFence.isHtmlRender ? { bodyStart: inFence.bodyStart, bodyEnd: line.start } : undefined
          );
          inFence = null;
          prevAllowsIndented = true;
          inIndentedCode = false;
        }
        continue;
      }

      if (!trimmedLeft) {
        pushSpan('prose', line.start, line.end);
        prevAllowsIndented = true;
        if (stripped.depth === 0) inIndentedCode = false;
        continue;
      }

      const indent = measureLeadingIndent(stripped.rest);
      const codeThreshold = stripped.depth > 0 ? 4 : activeListIndent + 4;
      if ((prevAllowsIndented || inIndentedCode) && indent >= codeThreshold) {
        pushSpan('code_block', line.start, line.end);
        inIndentedCode = prevAllowsIndented = true;
        continue;
      }
      inIndentedCode = false;

      const maxFenceIndent = stripped.depth > 0 ? 3 : activeListIndent + 3;
      const fenceMatch = indent <= maxFenceIndent ? trimmedLeft.match(/^(`{3,}|~{3,})(.*)$/) : null;
      if (fenceMatch && (fenceMatch[1][0] !== '`' || !fenceMatch[2].includes('`'))) {
        inFence = {
          char: fenceMatch[1][0] as '`' | '~',
          len: fenceMatch[1].length,
          isHtmlRender: /^html\s+render(?:\s|$)/i.test(fenceMatch[2].trim()),
          start: line.start,
          bodyStart: line.end,
          quoteDepth: stripped.depth,
          maxCloseIndent: maxFenceIndent,
        };
        continue;
      }

      pushSpan('prose', line.start, line.end);
      if (stripped.depth === 0) {
        if (indent < activeListIndent) activeListIndent = indent;
        const nextList = parseListMarkerContentIndent(stripped.rest, activeListIndent);
        if (nextList !== null) activeListIndent = nextList;
      }
      prevAllowsIndented = /^#{1,6}(?:[ \t]|$)/.test(trimmedLeft) || HR_LINE_RE.test(trimmedLeft);
    }

    if (inFence) {
      pushSpan('uncertain_code_block', inFence.start, segEnd, { bodyStart: inFence.bodyStart, bodyEnd: segEnd });
    }
  };

  for (const seg of segments) {
    if (isFrontmatterSegment(seg)) {
      const fmMatch = FRONTMATTER_RE.exec(content);
      if (fmMatch) {
        const openEnd = content.indexOf('\n') + 1;
        pushSpan('frontmatter', 0, fmMatch[0].length, { bodyStart: openEnd, bodyEnd: openEnd + (fmMatch[1] ?? '').length });
        cursor = fmMatch[0].length;
        continue;
      }
    }
    if (seg.kind === 'html' && seg.slice.isFencedRender) {
      const sLine = allLines[seg.slice.startLine - 1];
      const isEmptyFence =
        seg.slice.rawHtml === '' &&
        Boolean(sLine && /^ {0,3}(?:`{3,}|~{3,})\s*html\s+render(?:\s|$)/i.test(sLine.text));
      const openLine = allLines[Math.max(0, isEmptyFence ? seg.slice.startLine - 1 : seg.slice.startLine - 2)];
      if (openLine) {
        const closeLine = allLines[seg.slice.endLine];
        const regionEnd = closeLine ? closeLine.end : content.length;
        if (openLine.start > cursor) pushSpan('prose', cursor, openLine.start);
        pushSpan('html_render', openLine.start, regionEnd, {
          bodyStart: openLine.end,
          bodyEnd: closeLine ? closeLine.start : content.length,
        });
        cursor = regionEnd;
      }
      continue;
    }

    const segText = seg.kind === 'html' ? seg.slice.rawHtml : seg.content;
    const startLineIdx = Math.max(0, (seg.kind === 'html' ? seg.slice.startLine : seg.startLine) - 1);
    const found = segText ? content.indexOf(segText, Math.max(cursor, allLines[startLineIdx]?.start ?? 0)) : -1;
    if (found === -1) continue;
    const segEnd = found + segText.length;
    if (found > cursor) pushSpan('prose', cursor, found);
    if (seg.kind === 'html') pushSpan('prose', found, segEnd);
    else scanMarkdownSegment(found, segEnd);
    cursor = segEnd;
  }

  if (cursor < content.length) pushSpan('prose', cursor, content.length);
  return { regions, unclosedFrontmatterRange };
}

export function findInlineCodeSpans(text: string): TextRange[] {
  const spans: TextRange[] = [];
  const jumpRe = /[\\<`]/g;
  const len = text.length;
  let i = 0;

  while (i < len) {
    jumpRe.lastIndex = i;
    const hit = jumpRe.exec(text);
    if (!hit) break;
    i = hit.index;
    const ch = text.charCodeAt(i);
    if (ch === 0x5c) {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (ch === 0x3c) {
      if (text.startsWith('<!--', i)) {
        const closeComment = text.indexOf('-->', i + 4);
        i = closeComment === -1 ? len : closeComment + 3;
        continue;
      }
      HTML_FULL_OPEN_TAG_RE.lastIndex = i;
      const tagMatch = HTML_FULL_OPEN_TAG_RE.exec(text);
      if (!tagMatch) {
        i += 1;
        continue;
      }
      const tagEnd = i + tagMatch[0].length;
      const rawTag = /^<(style|script)(?=[\s>])/i.exec(tagMatch[0]);
      if (rawTag) {
        const closeMatch = new RegExp(`</${rawTag[1]}\\s*>`, 'i').exec(text.slice(tagEnd));
        i = closeMatch ? tagEnd + closeMatch.index + closeMatch[0].length : len;
      } else {
        i = tagEnd;
      }
      continue;
    }

    const tickEnd = skipRe(text, i, TICK_RUN_RE);
    const tickCount = tickEnd - i;
    const paraBreak = text.slice(tickEnd).search(/\n[ \t\r]*\n/);
    const limit = paraBreak === -1 ? len : tickEnd + paraBreak;
    let scan = tickEnd;
    let matchedClose = -1;
    while (scan < limit) {
      const idx = text.indexOf('`', scan);
      if (idx === -1 || idx >= limit) break;
      const closeEnd = skipRe(text, idx, TICK_RUN_RE);
      if (closeEnd - idx === tickCount) { matchedClose = closeEnd; break; }
      scan = closeEnd;
    }
    if (matchedClose !== -1) { spans.push({ start: i, end: matchedClose }); i = matchedClose; }
    else i = tickEnd;
  }
  return spans;
}

export function maskInlineCode(text: string): string {
  return applyTextEdits(
    text,
    findInlineCodeSpans(text).map((s) => ({ ...s, replacement: maskSpanPreservingNewlines(text.slice(s.start, s.end)) }))
  );
}

export function maskMarkdownCodeRegions(content: string): string {
  return analyzeDocumentRegions(content)
    .regions.map((r) => {
      const slice = content.slice(r.start, r.end);
      if (r.kind === 'code_block' || r.kind === 'uncertain_code_block') return maskSpanPreservingNewlines(slice);
      return r.kind === 'prose' ? maskInlineCode(slice) : slice;
    })
    .join('');
}

function scanAngleBracketDest(text: string, openPos: number, limit: number): number {
  ANGLE_DEST_RE.lastIndex = openPos;
  const m = ANGLE_DEST_RE.exec(text);
  return m && openPos + m[0].length <= limit ? openPos + m[0].length - 1 : -1;
}

function pushParsedLinkSpan(
  out: ParsedMarkdownLinkSpan[],
  baseOffset: number,
  span: Omit<ParsedMarkdownLinkSpan, 'rawPath' | 'suffix'> & { rawDest: string }
): void {
  const split = splitUrlAndSuffix(span.rawDest);
  if (!split) return;
  out.push({
    fullStart: baseOffset + span.fullStart,
    fullEnd: baseOffset + span.fullEnd,
    destStart: baseOffset + span.destStart,
    destEnd: baseOffset + span.destEnd,
    angleBracket: span.angleBracket,
    rawPath: split.path,
    suffix: split.suffix,
    ...(span.extendedUncertainRaw ? { extendedUncertainRaw: span.extendedUncertainRaw } : {}),
  });
}

function matchOptionalTitleBeforeClose(text: string, startPos: number, requireClosingParen: boolean): number {
  const len = text.length;
  if (startPos >= len) return -1;
  const opener = text.charCodeAt(startPos);
  let pos = -1;

  if (opener === 0x22 || opener === 0x27) {
    pos = skipRe(text, startPos, QUOTED_TITLE_RE);
    if (pos === startPos) return -1;
  } else if (opener === 0x28) {
    let depth = 1;
    for (pos = startPos + 1; pos < len && depth > 0; pos += 1) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x0a || ch === 0x0d) return -1;
      if (ch === 0x5c) pos += 1;
      else if (ch === 0x28) depth += 1;
      else if (ch === 0x29) depth -= 1;
    }
    if (depth !== 0) return -1;
    pos = skipRe(text, pos, H_WS_RE);
  } else return -1;

  if (requireClosingParen) return pos < len && text.charCodeAt(pos) === 0x29 ? pos : -1;
  return pos === len || text.charCodeAt(pos) === 0x0a || text.charCodeAt(pos) === 0x0d ? pos : -1;
}

const matchCloseParenOrTitle = (text: string, pos: number): number =>
  pos < text.length && text.charCodeAt(pos) === 0x29 ? pos : matchOptionalTitleBeforeClose(text, pos, true);

export function extractMarkdownInlineLinks(
  maskedText: string,
  baseOffset = 0
): { links: ParsedMarkdownLinkSpan[]; uncertainRanges: TextRange[] } {
  const links: ParsedMarkdownLinkSpan[] = [];
  const uncertainRanges: TextRange[] = [];
  const len = maskedText.length;

  const openStack: number[] = [];
  const bracketPairs: Array<{ open: number; close: number }> = [];
  for (let i = 0; i < len; i += 1) {
    const ch = maskedText.charCodeAt(i);
    if (ch === 0x5c) i += 1;
    else if (ch === 0x0a) {
      let after = i + 1;
      while (after < len && /[ \t\r]/.test(maskedText[after])) after += 1;
      if (after < len && maskedText.charCodeAt(after) === 0x0a) openStack.length = 0;
    } else if (ch === 0x5b) openStack.push(i);
    else if (ch === 0x5d) {
      const open = openStack.pop();
      if (open !== undefined) bracketPairs.push({ open, close: i });
    }
  }

  for (const pair of bracketPairs) {
    if (pair.close + 1 >= len || maskedText.charCodeAt(pair.close + 1) !== 0x28) continue;
    if (pair.open + 1 < len && maskedText.charCodeAt(pair.open + 1) === 0x5b && pair.close > 0 && maskedText.charCodeAt(pair.close - 1) === 0x5d) {
      continue;
    }
    const fullStart = pair.open > 0 && maskedText.charCodeAt(pair.open - 1) === 0x21 && !isEscapedAt(maskedText, pair.open - 1)
      ? pair.open - 1
      : pair.open;
    const pos = skipRe(maskedText, pair.close + 2, WS_ONE_NL_RE);
    const nl = maskedText.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    if (pos >= len) { uncertainRanges.push({ start: baseOffset + pair.close + 2, end: baseOffset + len }); continue; }

    if (maskedText.charCodeAt(pos) === 0x3c) {
      const gtPos = scanAngleBracketDest(maskedText, pos, lineEnd);
      const closeParen = gtPos === -1 ? -1 : matchCloseParenOrTitle(maskedText, skipRe(maskedText, gtPos + 1, WS_ONE_NL_RE));
      if (closeParen === -1) uncertainRanges.push({ start: baseOffset + pos, end: baseOffset + lineEnd });
      else pushParsedLinkSpan(links, baseOffset, { fullStart, fullEnd: closeParen + 1, destStart: pos + 1, destEnd: gtPos, angleBracket: true, rawDest: maskedText.slice(pos + 1, gtPos) });
      continue;
    }

    let scan = pos;
    let parenDepth = 1;
    let destEnd = -1;
    let closeParen = -1;
    while (scan < lineEnd) {
      const ch = maskedText.charCodeAt(scan);
      if (ch === 0x0d || ch === 0x0a || ch === 0x00) break;
      if (ch === 0x5c) scan += scan + 1 < lineEnd ? 2 : 1;
      else if (ch === 0x28) { parenDepth += 1; scan += 1; }
      else if (ch === 0x29) {
        if (--parenDepth === 0) { destEnd = closeParen = scan; break; }
        scan += 1;
      } else if ((ch === 0x20 || ch === 0x09) && parenDepth === 1) {
        const wsEnd = Math.min(lineEnd, skipRe(maskedText, scan, H_WS_RE));
        const cand = matchCloseParenOrTitle(maskedText, wsEnd);
        if (cand !== -1) { destEnd = scan; closeParen = cand; break; }
        scan = wsEnd;
      } else scan += 1;
    }

    if (closeParen === -1 && parenDepth === 1 && scan > pos && scan < len) {
      const nextPos = skipRe(maskedText, scan, WS_ONE_NL_RE);
      const cand = nextPos > scan ? matchCloseParenOrTitle(maskedText, nextPos) : -1;
      if (cand !== -1) { destEnd = scan; closeParen = cand; }
    }
    if (closeParen === -1 || destEnd <= pos) {
      uncertainRanges.push({ start: baseOffset + pos, end: baseOffset + lineEnd });
      continue;
    }

    const rawDest = maskedText.slice(pos, destEnd).trimEnd();
    let extendedUncertainRaw: string | undefined;
    if (closeParen + 1 < lineEnd && !/\s/.test(maskedText[closeParen + 1])) {
      const laterParen = maskedText.indexOf(')', closeParen + 1);
      if (laterParen !== -1 && laterParen < lineEnd) extendedUncertainRaw = maskedText.slice(pos, laterParen);
    }
    pushParsedLinkSpan(links, baseOffset, { fullStart, fullEnd: closeParen + 1, destStart: pos, destEnd: pos + rawDest.length, angleBracket: false, rawDest, extendedUncertainRaw });
  }
  return { links, uncertainRanges };
}

function extractMarkdownRefDefs(
  maskedText: string,
  baseOffset = 0
): { defs: ParsedMarkdownLinkSpan[]; uncertainRanges: TextRange[] } {
  const defs: ParsedMarkdownLinkSpan[] = [];
  const uncertainRanges: TextRange[] = [];
  const refDefRe = /^([ \t]{0,3}\[[^\]\r\n\u0000]+\]:[ \t]*(?:\r?\n[ \t]+)?)([^\r\n]+)$/gm;

  let m: RegExpExecArray | null;
  while ((m = refDefRe.exec(maskedText)) !== null) {
    const rest = m[2];
    const restStart = m.index + m[1].length;
    const lead = rest.length - rest.trimStart().length;
    const trimmed = rest.slice(lead);
    if (!trimmed || trimmed.includes('\u0000')) continue;

    if (trimmed.startsWith('<')) {
      const gtPos = scanAngleBracketDest(trimmed, 0, trimmed.length);
      if (gtPos === -1) uncertainRanges.push({ start: baseOffset + restStart, end: baseOffset + restStart + rest.length });
      else pushParsedLinkSpan(defs, baseOffset, { fullStart: m.index, fullEnd: m.index + m[0].length, destStart: restStart + lead + 1, destEnd: restStart + lead + gtPos, angleBracket: true, rawDest: trimmed.slice(1, gtPos) });
      continue;
    }

    let destEnd = trimmed.length;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed.charCodeAt(i);
      if (ch === 0x5c) i += 1;
      else if (ch === 0x20 || ch === 0x09) {
        const wsEnd = skipRe(trimmed, i, H_WS_RE);
        if (wsEnd >= trimmed.length || matchOptionalTitleBeforeClose(trimmed, wsEnd, false) !== -1) { destEnd = i; break; }
        i = wsEnd - 1;
      }
    }
    const rawDest = trimmed.slice(0, destEnd).trimEnd();
    pushParsedLinkSpan(defs, baseOffset, { fullStart: m.index, fullEnd: m.index + m[0].length, destStart: restStart + lead, destEnd: restStart + lead + rawDest.length, angleBracket: false, rawDest });
  }
  return { defs, uncertainRanges };
}

function extractWikilinks(
  maskedText: string,
  baseOffset = 0
): { wikilinks: Array<{ targetStart: number; targetEnd: number; rawTarget: string }>; uncertainRanges: TextRange[] } {
  const wikilinks: Array<{ targetStart: number; targetEnd: number; rawTarget: string }> = [];
  const uncertainRanges: TextRange[] = [];
  if (!maskedText.includes('[[')) return { wikilinks, uncertainRanges };

  for (const line of scanLinesWithOffsets(maskedText, baseOffset)) {
    if (!line.text.includes('[[')) continue;
    const found = findWikilinksInLine(line.text);
    for (const w of found) {
      const contentStart = w.from + (w.isEmbed ? 3 : 2);
      const inner = line.text.slice(contentStart, w.to - 2);
      if (inner.includes('\u0000')) continue;
      let rawTarget = w.target;
      if (inner.includes('\\|')) {
        let pipeIdx = -1;
        for (let k = 0; k < inner.length; k += 1) {
          if (inner.charCodeAt(k) === 0x7c && !isEscapedAt(inner, k)) { pipeIdx = k; break; }
        }
        rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).split('#')[0].trim();
      }
      if (!rawTarget) continue;
      const leadWs = inner.length - inner.trimStart().length;
      wikilinks.push({ targetStart: line.start + contentStart + leadWs, targetEnd: line.start + contentStart + leadWs + rawTarget.length, rawTarget });
    }

    for (let search = found.length > 0 ? found[found.length - 1].to : 0; search < line.text.length;) {
      const openIdx = line.text.indexOf('[[', search);
      if (openIdx === -1) break;
      const escaped =
        isEscapedAt(line.text, openIdx) ||
        (openIdx > 0 && line.text.charCodeAt(openIdx - 1) === 0x21 && isEscapedAt(line.text, openIdx - 1));
      if (!escaped && line.text.indexOf(']]', openIdx + 2) === -1) {
        uncertainRanges.push({ start: line.start + openIdx + 2, end: line.end });
        break;
      }
      search = openIdx + 2;
    }
  }
  return { wikilinks, uncertainRanges };
}

export function parseSrcsetAttribute(rawValue: string): ParsedSrcsetCandidate[] {
  const candidates: ParsedSrcsetCandidate[] = [];
  const len = rawValue.length;
  let pos = 0;
  while (pos < len) {
    while (pos < len && /[\s,]/.test(rawValue[pos])) pos += 1;
    if (pos >= len) break;
    const urlStart = pos;
    while (pos < len && !/\s/.test(rawValue[pos])) pos += 1;
    let urlEnd = pos;
    let endedWithComma = false;
    while (urlEnd > urlStart && rawValue.charCodeAt(urlEnd - 1) === 0x2c) { urlEnd -= 1; endedWithComma = true; }
    const url = rawValue.slice(urlStart, urlEnd);
    let fallbackUrl: string | undefined;
    let fallbackStart: number | undefined;
    let fallbackEnd: number | undefined;

    if (!endedWithComma) {
      const descStart = pos;
      for (let parenDepth = 0; pos < len; pos += 1) {
        const ch = rawValue.charCodeAt(pos);
        if (ch === 0x28) parenDepth += 1;
        else if (ch === 0x29 && parenDepth > 0) parenDepth -= 1;
        else if (ch === 0x2c && parenDepth === 0) break;
      }
      const stripped = rawValue.slice(urlStart, pos).trimEnd().replace(/[ \t]+(?:\d+(?:\.\d+)?[wx])$/i, '');
      if (stripped && stripped !== url && pos > descStart) {
        fallbackUrl = stripped;
        fallbackStart = urlStart;
        fallbackEnd = urlStart + stripped.length;
      }
      if (pos < len && rawValue.charCodeAt(pos) === 0x2c) pos += 1;
    }
    if (url) candidates.push({ url, start: urlStart, end: urlEnd, fallbackUrl, fallbackStart, fallbackEnd });
  }
  return candidates;
}

export function extractCssUrlRanges(
  cssText: string,
  baseOffset = 0
): { urls: ParsedCssUrlSpan[]; uncertainRanges: TextRange[] } {
  const urls: ParsedCssUrlSpan[] = [];
  const uncertainRanges: TextRange[] = [];
  const tokenRe = /\/\*|url\(/gi;
  const len = cssText.length;
  let i = 0;

  while (i < len) {
    tokenRe.lastIndex = i;
    const hit = tokenRe.exec(cssText);
    if (!hit) break;
    i = hit.index;
    if (hit[0] === '/*') {
      const closeComment = cssText.indexOf('*/', i + 2);
      if (closeComment === -1) { uncertainRanges.push({ start: baseOffset + i, end: baseOffset + len }); break; }
      i = closeComment + 2;
      continue;
    }
    if (i > 0 && /[A-Za-z0-9_-]/.test(cssText[i - 1])) { i += 4; continue; }

    const pos = skipRe(cssText, i + 4, HTML_WS_RE);
    if (pos >= len) { uncertainRanges.push({ start: baseOffset + i, end: baseOffset + len }); break; }

    let quote: ParsedCssUrlSpan['quote'] = '';
    let innerStart = pos;
    let innerEnd = -1;
    let afterQuote = -1;

    CSS_QUOTED_URL_RE.lastIndex = pos;
    const qm = CSS_QUOTED_URL_RE.exec(cssText);
    if (qm) {
      quote = qm[1] !== undefined ? '"' : qm[2] !== undefined ? "'" : qm[3] !== undefined ? '&quot;' : '&#39;';
      const qLen = quote.length;
      innerStart = pos + qLen;
      afterQuote = pos + qm[0].length;
      innerEnd = afterQuote - qLen;
    } else if (!/^(?:["']|&quot;|&#39;)/i.test(cssText.slice(pos, pos + 6))) {
      for (let scan = pos, depth = 1; scan < len; scan += 1) {
        const sc = cssText.charCodeAt(scan);
        if (sc === 0x5c) scan += 1;
        else if (sc === 0x28) depth += 1;
        else if (sc === 0x29 && --depth === 0) { innerEnd = afterQuote = scan; break; }
      }
      while (innerEnd > innerStart && /\s/.test(cssText[innerEnd - 1])) innerEnd -= 1;
    }

    if (innerEnd === -1 || afterQuote === -1) {
      uncertainRanges.push({ start: baseOffset + i, end: baseOffset + len });
      i += 4;
      continue;
    }
    const closeParen = skipRe(cssText, afterQuote, HTML_WS_RE);
    if (closeParen >= len || cssText.charCodeAt(closeParen) !== 0x29) {
      uncertainRanges.push({ start: baseOffset + i, end: baseOffset + Math.min(len, afterQuote + 64) });
      i = afterQuote;
      continue;
    }
    const rawUrl = cssText.slice(innerStart, innerEnd);
    if (rawUrl) urls.push({ rawUrl, innerStart: baseOffset + innerStart, innerEnd: baseOffset + innerEnd, quote });
    i = closeParen + 1;
  }
  return { urls, uncertainRanges };
}

const YAML_LEAD_WS_OR_COMMENT_RE = /(?:[ \t\r\n]|#[^\r\n]*)*/y;

function parseYamlFlow(
  text: string,
  openPos: number,
  baseOffset: number
): { end: number; scalars: ParsedFrontmatterScalar[]; uncertainRanges: TextRange[] } | null {
  const openCh = text.charCodeAt(openPos);
  const closeCh = openCh === 0x5b ? 0x5d : 0x7d;
  const bounds: Array<{ s: number; e: number }> = [];
  let depth = 0;
  let tokStart = openPos + 1;
  // A quote only opens a quoted value at its start; "it's" is plain text.
  let atTokenStart = true;
  let closePos = -1;

  for (let i = openPos + 1; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (atTokenStart && (ch === 0x22 || ch === 0x27)) {
      const end = skipRe(text, i, ch === 0x22 ? YAML_DQ_RE : YAML_SQ_RE);
      if (end === i) return null;
      i = end - 1;
      atTokenStart = false;
      continue;
    }
    if (ch === 0x23 && (i === openPos + 1 || /\s/.test(text[i - 1]))) {
      while (i + 1 < text.length && text.charCodeAt(i + 1) !== 0x0a && text.charCodeAt(i + 1) !== 0x0d) i += 1;
      continue;
    }
    if (ch === 0x5b || ch === 0x7b) { depth += 1; atTokenStart = true; }
    else if (ch === closeCh && depth === 0) { bounds.push({ s: tokStart, e: i }); closePos = i; break; }
    else if ((ch === 0x5d || ch === 0x7d) && depth > 0) { depth -= 1; atTokenStart = false; }
    else if (ch === 0x2c && depth === 0) { bounds.push({ s: tokStart, e: i }); tokStart = i + 1; atTokenStart = true; }
    else if (ch === 0x2c || ch === 0x3a) atTokenStart = true;
    else if (!/\s/.test(text[i])) atTokenStart = false;
  }
  if (closePos === -1) return null;

  const scalars: ParsedFrontmatterScalar[] = [];
  const uncertainRanges: TextRange[] = [];
  for (const { s, e } of bounds) {
    let itemRaw = text.slice(s, e);
    let itemOff = baseOffset + s;
    const lead = skipRe(itemRaw, 0, YAML_LEAD_WS_OR_COMMENT_RE);
    itemRaw = itemRaw.slice(lead);
    itemOff += lead;
    if (openCh === 0x7b) {
      const km = /^(?:(?:"(?:\\.|[^"])*"|'(?:''|[^'])*')\s*:|[^:"']*?:(?=\s|$))/.exec(itemRaw);
      if (km) { itemRaw = itemRaw.slice(km[0].length); itemOff += km[0].length; }
    }
    const sub = parseYamlScalarSpan(itemRaw, itemOff);
    scalars.push(...sub.scalars);
    uncertainRanges.push(...sub.uncertainRanges);
  }
  return { end: closePos + 1, scalars, uncertainRanges };
}

function parseYamlScalarSpan(
  text: string,
  baseOffset: number
): { scalars: ParsedFrontmatterScalar[]; uncertainRanges: TextRange[] } {
  const scalars: ParsedFrontmatterScalar[] = [];
  const uncertainRanges: TextRange[] = [];
  const lead = skipRe(text, 0, YAML_LEAD_WS_OR_COMMENT_RE);
  const trimmed = text.slice(lead);
  if (!trimmed) return { scalars, uncertainRanges };
  const startOff = baseOffset + lead;

  if (trimmed[0] === '[' || trimmed[0] === '{') {
    const flow = parseYamlFlow(trimmed, 0, startOff);
    if (!flow) { uncertainRanges.push({ start: startOff, end: startOff + trimmed.length }); return { scalars, uncertainRanges }; }
    return { scalars: flow.scalars, uncertainRanges: flow.uncertainRanges };
  }

  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0] as '"' | "'";
    const end = skipRe(trimmed, 0, quote === '"' ? YAML_DQ_RE : YAML_SQ_RE);
    if (end === 0) { uncertainRanges.push({ start: startOff, end: startOff + trimmed.length }); return { scalars, uncertainRanges }; }
    const rawValue = trimmed.slice(1, end - 1);
    let decodedValue = rawValue;
    if (quote === '"') {
      try { const parsed: unknown = JSON.parse(trimmed.slice(0, end)); if (typeof parsed === 'string') decodedValue = parsed; }
      catch { decodedValue = rawValue.replace(/\\(.)/g, '$1'); }
    } else decodedValue = rawValue.replace(/''/g, "'");
    scalars.push({ valueStart: startOff + 1, valueEnd: startOff + end - 1, rawValue, decodedValue, quote });
    return { scalars, uncertainRanges };
  }

  const rawValue = trimmed.replace(/[ \t]#[\s\S]*$/, '').trimEnd();
  if (rawValue) scalars.push({ valueStart: startOff, valueEnd: startOff + rawValue.length, rawValue, decodedValue: rawValue, quote: '' });
  return { scalars, uncertainRanges };
}

function extractFrontmatterScalars(
  frontmatterBody: string,
  bodyBaseOffset: number
): { scalars: ParsedFrontmatterScalar[]; blockScalarLines: LineSpan[]; uncertainRanges: TextRange[] } {
  const scalars: ParsedFrontmatterScalar[] = [];
  const blockScalarLines: LineSpan[] = [];
  const uncertainRanges: TextRange[] = [];
  let inBlockScalar = false;
  let blockParentIndent = -1;
  let flowEnd = 0;

  const consumeValue = (valText: string, valOffset: number, indent: number) => {
    if (/^[|>][+-]?\d*[ \t]*(?:#.*)?$/.test(valText.trim())) {
      inBlockScalar = true;
      blockParentIndent = indent;
      return;
    }
    const lead = valText.length - valText.trimStart().length;
    if (valText[lead] === '[' || valText[lead] === '{') {
      const flowStart = valOffset + lead;
      const flow = parseYamlFlow(frontmatterBody, flowStart - bodyBaseOffset, bodyBaseOffset);
      if (!flow) {
        // Never closes: keep reading the following lines, but treat everything after it as possible references.
        uncertainRanges.push({ start: flowStart, end: bodyBaseOffset + frontmatterBody.length });
        return;
      }
      scalars.push(...flow.scalars);
      uncertainRanges.push(...flow.uncertainRanges);
      flowEnd = bodyBaseOffset + flow.end;
      const rest = frontmatterBody.slice(flow.end).split(/\r?\n/, 1)[0];
      if (rest.trim() && !rest.trim().startsWith('#')) uncertainRanges.push({ start: flowEnd, end: flowEnd + rest.length });
      return;
    }
    const parsed = parseYamlScalarSpan(valText, valOffset);
    scalars.push(...parsed.scalars);
    uncertainRanges.push(...parsed.uncertainRanges);
  };

  for (const line of scanLinesWithOffsets(frontmatterBody, bodyBaseOffset)) {
    if (line.start < flowEnd) continue;
    const trimmed = line.text.trim();
    if (!trimmed) continue;
    const indent = measureLeadingIndent(line.text);
    if (inBlockScalar) {
      if (indent > blockParentIndent) { blockScalarLines.push(line); continue; }
      inBlockScalar = false;
      blockParentIndent = -1;
    }
    if (trimmed.startsWith('#')) continue;

    const seqMatch = line.text.match(/^([ \t]*-[ \t]+)(.*)$/);
    if (seqMatch) {
      const valuePart = seqMatch[2];
      const valueOffset = line.start + seqMatch[1].length;
      const nestedMap = !/^https?:/i.test(valuePart)
        ? valuePart.match(/^((?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+|$))(.*)$/)
        : null;
      consumeValue(nestedMap ? nestedMap[2] : valuePart, valueOffset + (nestedMap ? nestedMap[1].length : 0), indent);
      continue;
    }
    const mapMatch = line.text.match(/^([ \t]*(?:"(?:\\.|[^"])*"|'(?:''|[^'])*'|[^:#\r\n]+?)[ \t]*:(?:[ \t]+|$))(.*)$/);
    if (mapMatch) consumeValue(mapMatch[2], line.start + mapMatch[1].length, indent);
    else uncertainRanges.push({ start: line.start, end: line.end });
  }
  return { scalars, blockScalarLines, uncertainRanges };
}

function collectDocumentAssetRefs(content: string): { refs: ExtractedAssetRef[]; uncertainRanges: TextRange[] } {
  const refs: ExtractedAssetRef[] = [];
  const uncertainRanges: TextRange[] = [];
  if (!content) return { refs, uncertainRanges };

  const pushMarkdownLink = (link: ParsedMarkdownLinkSpan, allowRewrite = true) => {
    refs.push({
      rawTarget: link.rawPath,
      allowShortestName: false,
      fallbackTarget: link.extendedUncertainRaw,
      rewrite: allowRewrite
        ? {
            start: link.destStart,
            end: link.destEnd,
            format: (notePath, moved) =>
              `${encodeMarkdownDestPath(computeRelativeLinkPath(notePath, moved.newAbsPath), link.angleBracket)}${link.suffix}`,
          }
        : undefined,
    });
  };

  const pushWikilink = (w: { targetStart: number; targetEnd: number; rawTarget: string }, allowRewrite = true) => {
    refs.push({
      rawTarget: w.rawTarget,
      allowShortestName: true,
      rewrite: allowRewrite ? { start: w.targetStart, end: w.targetEnd, format: (_n, moved) => moved.newRelPath } : undefined,
    });
  };

  const makeHtmlUrlRewrite = (
    start: number,
    end: number,
    decoded: string,
    quote: '"' | "'" | '',
    escapeComma: boolean
  ): RewriteRule | undefined => {
    const split = splitUrlAndSuffix(decoded);
    if (!split) return undefined;
    return {
      start,
      end,
      format: (notePath, moved) => {
        let nextRel = computeRelativeLinkPath(notePath, moved.newAbsPath).replace(/ /g, '%20').replace(/\t/g, '%09');
        if (escapeComma) nextRel = nextRel.replace(/,/g, '%2C');
        return escapeHtmlAttrValue(`${nextRel}${split.suffix}`, quote);
      },
    };
  };

  const pushCss = (cssText: string, cssOffset: number, canRewrite: boolean) => {
    const css = extractCssUrlRanges(cssText, cssOffset);
    uncertainRanges.push(...css.uncertainRanges);
    for (const u of css.urls) {
      const decoded = decodeHtmlEntities(u.rawUrl);
      const split = splitUrlAndSuffix(decoded);
      refs.push({
        rawTarget: decoded,
        allowShortestName: false,
        rewrite:
          canRewrite && split
            ? {
                start: u.innerStart,
                end: u.innerEnd,
                format: (notePath, moved) =>
                  encodeCssUrlPath(`${computeRelativeLinkPath(notePath, moved.newAbsPath)}${split.suffix}`, u.quote),
              }
            : undefined,
      });
    }
  };

  const pushHtmlAndCss = (maskedText: string, baseOffset: number, allowRewrite = true) => {
    const tagRe = /<!--|<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s>]|\/?>|$)/g;
    const len = maskedText.length;
    let i = 0;

    while (i < len) {
      tagRe.lastIndex = i;
      const m = tagRe.exec(maskedText);
      if (!m) break;
      const lt = m.index;
      if (m[0] === '<!--') {
        const closeComment = maskedText.indexOf('-->', lt + 4);
        if (closeComment === -1) { uncertainRanges.push({ start: baseOffset + lt, end: baseOffset + len }); break; }
        i = closeComment + 3;
        continue;
      }

      const tagName = m[1].toLowerCase();
      let pos = lt + m[0].length;
      let tagClosed = false;
      let selfClosing = false;
      let malformedTag = pos >= len;
      const tagAttrs: Array<{ name: string; value: string; valueStart: number; valueEnd: number; quote: '"' | "'" | '' }> = [];

      while (pos < len) {
        pos = skipRe(maskedText, pos, HTML_WS_RE);
        if (pos >= len) { malformedTag = true; break; }
        const ch = maskedText.charCodeAt(pos);
        if (ch === 0x3e) { tagClosed = true; pos += 1; break; }
        if (ch === 0x2f) {
          if (pos + 1 < len && maskedText.charCodeAt(pos + 1) === 0x3e) { tagClosed = selfClosing = true; pos += 2; break; }
          pos += 1;
          continue;
        }
        if (ch === 0x3c || ch === 0x00) { malformedTag = true; break; }

        HTML_ATTR_RE.lastIndex = pos;
        const am = HTML_ATTR_RE.exec(maskedText);
        if (!am) { pos += 1; continue; }
        const attrName = am[1].toLowerCase();
        const matchEnd = pos + am[0].length;
        if (am[2] !== undefined || am[3] !== undefined || am[4] !== undefined) {
          const quote: '"' | "'" | '' = am[2] !== undefined ? '"' : am[3] !== undefined ? "'" : '';
          const value = am[2] ?? am[3] ?? am[4]!;
          const valEnd = quote ? matchEnd - 1 : matchEnd;
          if (!value.includes('\u0000')) {
            tagAttrs.push({ name: attrName, value, valueStart: baseOffset + valEnd - value.length, valueEnd: baseOffset + valEnd, quote });
          }
          pos = matchEnd;
        } else {
          pos = skipRe(maskedText, matchEnd, HTML_WS_RE);
          if (pos < len && maskedText.charCodeAt(pos) === 0x3d) {
            pos = skipRe(maskedText, pos + 1, HTML_WS_RE);
            if (pos >= len) { malformedTag = true; break; }
            const q = maskedText[pos];
            if (q === '"' || q === "'") {
              malformedTag = true;
              const val = maskedText.slice(pos + 1);
              if (!val.includes('\u0000')) {
                tagAttrs.push({ name: attrName, value: val, valueStart: baseOffset + pos + 1, valueEnd: baseOffset + len, quote: q });
              }
              pos = len;
              break;
            }
          }
        }
      }

      if (malformedTag || !tagClosed) {
        const nl = maskedText.indexOf('\n', lt);
        uncertainRanges.push({ start: baseOffset + lt, end: baseOffset + Math.max(pos, nl === -1 ? len : nl) });
      }

      const canRewrite = allowRewrite && tagClosed && !malformedTag;
      for (const attr of tagAttrs) {
        const isRewriteSingle = HTML_SINGLE_URL_REWRITE_ATTRS.has(attr.name) || (tagName === 'object' && attr.name === 'data');
        if (isRewriteSingle || HTML_SCAN_ONLY_URL_ATTRS.has(attr.name)) {
          const decoded = decodeHtmlEntities(attr.value);
          refs.push({
            rawTarget: decoded,
            allowShortestName: false,
            rewrite: canRewrite && isRewriteSingle ? makeHtmlUrlRewrite(attr.valueStart, attr.valueEnd, decoded, attr.quote, false) : undefined,
          });
        } else if (attr.name === 'srcset') {
          for (const c of parseSrcsetAttribute(attr.value)) {
            const pDec = decodeHtmlEntities(c.url);
            const fDec = c.fallbackUrl ? decodeHtmlEntities(c.fallbackUrl) : undefined;
            refs.push({
              rawTarget: pDec,
              allowShortestName: false,
              fallbackTarget: fDec,
              rewrite: canRewrite ? makeHtmlUrlRewrite(attr.valueStart + c.start, attr.valueStart + c.end, pDec, attr.quote, true) : undefined,
              fallbackRewrite:
                canRewrite && fDec && c.fallbackStart !== undefined && c.fallbackEnd !== undefined
                  ? makeHtmlUrlRewrite(attr.valueStart + c.fallbackStart, attr.valueStart + c.fallbackEnd, fDec, attr.quote, true)
                  : undefined,
            });
          }
        } else if (attr.name === 'style') pushCss(attr.value, attr.valueStart, canRewrite);
      }

      if (tagName === 'style' && tagClosed && !selfClosing) {
        const closeStyle = /<\/style\s*>/i.exec(maskedText.slice(pos));
        if (closeStyle) {
          pushCss(maskedText.slice(pos, pos + closeStyle.index), baseOffset + pos, allowRewrite);
          i = pos + closeStyle.index + closeStyle[0].length;
          continue;
        }
        pushCss(maskedText.slice(pos), baseOffset + pos, false);
        uncertainRanges.push({ start: baseOffset + pos, end: baseOffset + len });
        break;
      }
      i = tagClosed ? pos : lt + 1;
    }
  };

  const pushFrontmatter = (fmText: string, fmBase: number, allowRewrite: boolean) => {
    const fm = extractFrontmatterScalars(fmText, fmBase);
    uncertainRanges.push(...fm.uncertainRanges);

    for (const s of fm.scalars) {
      if (s.rawValue.includes('[[')) {
        const wiki = extractWikilinks(s.rawValue, s.valueStart);
        uncertainRanges.push(...wiki.uncertainRanges);
        for (const w of wiki.wikilinks) pushWikilink(w, allowRewrite);
        if (wiki.wikilinks.length > 0) continue;
      }
      if (s.rawValue.includes('](')) {
        const md = extractMarkdownInlineLinks(s.rawValue, s.valueStart);
        uncertainRanges.push(...md.uncertainRanges);
        for (const l of md.links) pushMarkdownLink(l, allowRewrite);
        if (md.links.length > 0) continue;
      }
      const split = splitUrlAndSuffix(s.decodedValue);
      refs.push({
        rawTarget: s.decodedValue,
        allowShortestName: true,
        rewrite:
          allowRewrite && split
            ? {
                start: s.valueStart,
                end: s.valueEnd,
                format: (notePath, moved) => {
                  const nextPath = /^\.{1,2}[\\/]/.test(split.path)
                    ? computeRelativeLinkPath(notePath, moved.newAbsPath)
                    : split.path.startsWith('/') ? `/${moved.newRelPath}` : moved.newRelPath;
                  const nextVal = `${nextPath}${split.suffix}`;
                  if (s.quote === '"') return nextVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                  if (s.quote === "'") return nextVal.replace(/'/g, "''");
                  return YAML_NEEDS_QUOTE_RE.test(nextVal) ? `"${nextVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : nextVal;
                },
              }
            : undefined,
      });
    }

    for (const blockLine of fm.blockScalarLines) {
      const masked = maskInlineCode(blockLine.text);
      const md = extractMarkdownInlineLinks(masked, blockLine.start);
      uncertainRanges.push(...md.uncertainRanges);
      for (const l of md.links) pushMarkdownLink(l, allowRewrite);
      const wiki = extractWikilinks(masked, blockLine.start);
      uncertainRanges.push(...wiki.uncertainRanges);
      for (const w of wiki.wikilinks) pushWikilink(w, allowRewrite);
      pushHtmlAndCss(masked, blockLine.start, allowRewrite);
      const trimmedLine = blockLine.text.trim();
      if (trimmedLine) refs.push({ rawTarget: trimmedLine, allowShortestName: true });
    }
  };

  const { regions, unclosedFrontmatterRange } = analyzeDocumentRegions(content);
  if (unclosedFrontmatterRange) {
    uncertainRanges.push(unclosedFrontmatterRange);
    pushFrontmatter(content.slice(unclosedFrontmatterRange.start, unclosedFrontmatterRange.end), unclosedFrontmatterRange.start, false);
  }
  for (const r of regions) {
    if (r.kind === 'code_block') continue;
    const bStart = r.bodyStart ?? r.start;
    const bEnd = r.bodyEnd ?? r.end;
    if (r.kind === 'uncertain_code_block') uncertainRanges.push({ start: bStart, end: bEnd });
    else if (r.kind === 'frontmatter') { if (bEnd > bStart) pushFrontmatter(content.slice(bStart, bEnd), bStart, true); }
    else if (r.kind === 'html_render') { if (bEnd > bStart) pushHtmlAndCss(content.slice(bStart, bEnd), bStart); }
    else {
      const maskedProse = maskInlineCode(content.slice(r.start, r.end));
      const inlineLinks = extractMarkdownInlineLinks(maskedProse, r.start);
      const refDefs = extractMarkdownRefDefs(maskedProse, r.start);
      const wiki = extractWikilinks(maskedProse, r.start);
      uncertainRanges.push(...inlineLinks.uncertainRanges, ...refDefs.uncertainRanges, ...wiki.uncertainRanges);
      for (const link of inlineLinks.links) pushMarkdownLink(link);
      for (const def of refDefs.defs) pushMarkdownLink(def);
      for (const w of wiki.wikilinks) pushWikilink(w);
      pushHtmlAndCss(maskedProse, r.start);
    }
  }
  return { refs, uncertainRanges };
}

const collectMarkdownFiles = (nodes: TreeNode[]): TreeNode[] =>
  nodes.flatMap((n) => (n.isDir ? (n.children?.length ? collectMarkdownFiles(n.children) : []) : n.isMarkdown || isMarkdownFilePath(n.name) ? [n] : []));

interface AssetLookupIndex<T> {
  absSize: number;
  relMap: Map<string, T>;
  relSize: number;
  baseMap: Map<string, T[]>;
  baseSize: number;
  absByNfc: Map<string, T>;
  absByLower: Map<string, T[]>;
  relByLower: Map<string, T[]>;
  baseByLower: Map<string, T[]>;
  allEntries: Array<{ item: T; absPosix: string; relLower: string; baseLower: string }>;
}

const lookupIndexCache = new WeakMap<Map<string, unknown>, AssetLookupIndex<unknown>>();

function pushUnique<T>(map: Map<string, T[]>, key: string, item: T): void {
  const bucket = map.get(key);
  if (bucket) { if (!bucket.includes(item)) bucket.push(item); }
  else map.set(key, [item]);
}

function getAssetLookupIndex<T>(
  byAbsPath: Map<string, T>,
  byRelPath: Map<string, T>,
  byBaseName: Map<string, T[]>,
  extractMeta: (item: T) => { absPath: string; relPath: string; name: string }
): AssetLookupIndex<T> {
  const cached = lookupIndexCache.get(byAbsPath as Map<string, unknown>) as AssetLookupIndex<T> | undefined;
  if (
    cached && cached.absSize === byAbsPath.size && cached.relMap === byRelPath &&
    cached.relSize === byRelPath.size && cached.baseMap === byBaseName && cached.baseSize === byBaseName.size
  ) {
    return cached;
  }

  const absByNfc = new Map<string, T>();
  const absByLower = new Map<string, T[]>();
  const relByLower = new Map<string, T[]>();
  const baseByLower = new Map<string, T[]>();
  const allEntries: AssetLookupIndex<T>['allEntries'] = [];

  for (const [key, item] of byAbsPath.entries()) {
    const meta = extractMeta(item);
    const absPosix = normalizePosixPath(meta.absPath || key);
    const nfc = absPosix.normalize('NFC');
    if (!absByNfc.has(nfc)) absByNfc.set(nfc, item);
    const keyNfc = normalizePathNfc(key);
    if (!absByNfc.has(keyNfc)) absByNfc.set(keyNfc, item);
    pushUnique(absByLower, nfc.toLowerCase(), item);
    allEntries.push({ item, absPosix, relLower: normalizeRelKey(meta.relPath), baseLower: normalizeAssetKey(meta.name) });
  }
  for (const [key, item] of byRelPath.entries()) pushUnique(relByLower, normalizeRelKey(key), item);
  for (const [key, items] of byBaseName.entries()) {
    const normKey = normalizeAssetKey(key);
    for (const item of items) pushUnique(baseByLower, normKey, item);
  }

  const built: AssetLookupIndex<T> = {
    absSize: byAbsPath.size, relMap: byRelPath, relSize: byRelPath.size,
    baseMap: byBaseName, baseSize: byBaseName.size, absByNfc, absByLower, relByLower, baseByLower, allEntries,
  };
  lookupIndexCache.set(byAbsPath as Map<string, unknown>, built as AssetLookupIndex<unknown>);
  return built;
}

function buildAssetLookupMaps<T>(
  items: readonly T[],
  getMeta: (item: T) => { absPath: string; relPath: string; name: string }
): { byAbs: Map<string, T>; byRel: Map<string, T>; byBase: Map<string, T[]> } {
  const byAbs = new Map<string, T>();
  const byRel = new Map<string, T>();
  const byBase = new Map<string, T[]>();
  for (const item of items) {
    const meta = getMeta(item);
    byAbs.set(normalizePosixPath(meta.absPath), item);
    byRel.set(meta.relPath.replace(/\\/g, '/').normalize('NFC').toLowerCase(), item);
    pushUnique(byBase, normalizeAssetKey(meta.name), item);
  }
  return { byAbs, byRel, byBase };
}

function matchTargetToAssets<T>(
  rawTarget: string,
  notePath: string,
  vaultRoot: string,
  index: AssetLookupIndex<T>,
  allowShortestName: boolean,
  uniqueOptions?: { ambiguousBaseNames?: ReadonlySet<string>; getAbsPath: (item: T) => string }
): T[] {
  const unique = Boolean(uniqueOptions);
  for (const variant of expandTargetVariants(rawTarget)) {
    const resolvedAbs = resolveDecodedPathToAbs(variant, notePath, vaultRoot);
    if (resolvedAbs) {
      const nfc = resolvedAbs.normalize('NFC');
      const exactNfc = index.absByNfc.get(nfc);
      if (exactNfc) return [exactNfc];
      const lowerHits = index.absByLower.get(nfc.toLowerCase());
      if (lowerHits && (unique ? lowerHits.length === 1 : lowerHits.length > 0)) return lowerHits;
    }

    const cleaned = variant.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!cleaned) continue;
    const byRel = index.relByLower.get(normalizeAssetKey(cleaned));
    if (byRel && (unique ? byRel.length === 1 : byRel.length > 0)) return byRel;

    if (allowShortestName && !cleaned.includes('/')) {
      const nameKey = normalizeAssetKey(cleaned);
      const candidates = index.baseByLower.get(nameKey);
      if (!candidates || candidates.length === 0) continue;
      if (!uniqueOptions) return candidates;
      if (candidates.length === 1 && !uniqueOptions.ambiguousBaseNames?.has(nameKey)) return candidates;
      const noteDirNfc = normalizePathNfc(getParentDir(notePath)).toLowerCase();
      const vaultRootNfc = vaultRoot ? normalizePathNfc(vaultRoot).toLowerCase() : '';
      if (noteDirNfc && noteDirNfc !== vaultRootNfc && noteDirNfc !== `${vaultRootNfc}/assets`) {
        const localMatches = candidates.filter((c) =>
          normalizePathNfc(uniqueOptions.getAbsPath(c)).toLowerCase().startsWith(`${noteDirNfc}/`)
        );
        if (localMatches.length === 1) return localMatches;
      }
      return [];
    }
  }
  return [];
}

function containsAssetToken(haystackLowerNfc: string, needleLowerNfc: string): boolean {
  if (!needleLowerNfc || needleLowerNfc.length < 3) return false;
  const isBoundary = (ch: string | undefined) => !ch || /[\s"'`()[\]{}<>:,;=|?#!&\\/]/.test(ch);
  for (let from = 0; from <= haystackLowerNfc.length - needleLowerNfc.length;) {
    const idx = haystackLowerNfc.indexOf(needleLowerNfc, from);
    if (idx === -1) return false;
    if (isBoundary(idx > 0 ? haystackLowerNfc[idx - 1] : undefined) && isBoundary(haystackLowerNfc[idx + needleLowerNfc.length])) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

function scanUncertainTextForAssets(
  text: string,
  notePath: string,
  vaultRoot: string,
  index: AssetLookupIndex<VaultAssetEntry>,
  matchedAbsPaths: Set<string>
): void {
  if (!text.trim()) return;
  const haystacks = [
    decodeHtmlEntities(safeDecodeUriPath(text)).replace(/\\/g, '/').normalize('NFC').toLowerCase(),
    text.replace(/\\/g, '/').normalize('NFC').toLowerCase(),
  ];
  for (const e of index.allEntries) {
    if (haystacks.some((h) => containsAssetToken(h, e.relLower) || containsAssetToken(h, e.baseLower))) {
      matchedAbsPaths.add(e.absPosix);
    }
  }
  for (const m of text.matchAll(/[^\s"'<>`()[\]{};,|]+/g)) {
    if (!m[0].includes('.')) continue;
    for (const hit of matchTargetToAssets(m[0], notePath, vaultRoot, index, false)) {
      matchedAbsPaths.add(normalizePosixPath(hit.path));
    }
  }
}

export function scanNoteReferences(
  content: string,
  notePath: string,
  vaultRoot: string,
  byAbsPath: Map<string, VaultAssetEntry>,
  byRelPath: Map<string, VaultAssetEntry>,
  byBaseName: Map<string, VaultAssetEntry[]>
): Set<string> {
  const matchedAbsPaths = new Set<string>();
  if (!content) return matchedAbsPaths;
  const index = getAssetLookupIndex(byAbsPath, byRelPath, byBaseName, (a) => ({ absPath: a.path, relPath: a.relPath, name: a.name }));
  const { refs, uncertainRanges } = collectDocumentAssetRefs(content);

  for (const ref of refs) {
    let hits = matchTargetToAssets(ref.rawTarget, notePath, vaultRoot, index, ref.allowShortestName);
    if (hits.length === 0 && ref.fallbackTarget) {
      hits = matchTargetToAssets(ref.fallbackTarget, notePath, vaultRoot, index, ref.allowShortestName);
    }
    for (const hit of hits) matchedAbsPaths.add(normalizePosixPath(hit.path));
  }
  for (const range of uncertainRanges) {
    if (range.end > range.start) {
      scanUncertainTextForAssets(content.slice(range.start, range.end), notePath, vaultRoot, index, matchedAbsPaths);
    }
  }
  return matchedAbsPaths;
}

function applyTextEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (edit.start < cursor || edit.end < edit.start) continue;
    if (edit.start > cursor) parts.push(source.slice(cursor, edit.start));
    parts.push(edit.replacement);
    cursor = edit.end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join('');
}

export function rewriteNoteAssetLinks(
  content: string,
  notePath: string,
  vaultRoot: string,
  movedByOldAbs: Map<string, MovedAssetRecord>,
  movedByOldRel: Map<string, MovedAssetRecord>,
  movedByOldBaseName: Map<string, MovedAssetRecord[]>,
  ambiguousBaseNames?: ReadonlySet<string>
): string {
  if (!content || movedByOldAbs.size === 0) return content;
  const index = getAssetLookupIndex(movedByOldAbs, movedByOldRel, movedByOldBaseName, (rec) => ({
    absPath: rec.oldAsset.path, relPath: rec.oldAsset.relPath, name: rec.oldAsset.name,
  }));
  const uniqueOpts = { ambiguousBaseNames, getAbsPath: (rec: MovedAssetRecord) => rec.oldAsset.path };
  const edits: TextEdit[] = [];

  for (const ref of collectDocumentAssetRefs(content).refs) {
    const tryEdit = (target: string | undefined, rule: RewriteRule | undefined): boolean => {
      if (!target || !rule) return false;
      const hit = matchTargetToAssets(target, notePath, vaultRoot, index, ref.allowShortestName, uniqueOpts)[0];
      if (!hit) return false;
      edits.push({ start: rule.start, end: rule.end, replacement: rule.format(notePath, hit) });
      return true;
    };
    if (!tryEdit(ref.rawTarget, ref.rewrite)) tryEdit(ref.fallbackTarget, ref.fallbackRewrite);
  }
  return applyTextEdits(content, edits);
}

function allocateUniqueAssetName(originalName: string, usedNamesLower: Set<string>): string {
  const initialKey = normalizeAssetKey(originalName);
  if (!usedNamesLower.has(initialKey)) { usedNamesLower.add(initialKey); return originalName; }
  const dotIdx = originalName.lastIndexOf('.');
  const stem = dotIdx > 0 ? originalName.slice(0, dotIdx) : originalName;
  const ext = dotIdx > 0 ? originalName.slice(dotIdx) : '';
  for (let idx = 2; idx < 10_000; idx += 1) {
    const candidate = `${stem}-${idx}${ext}`;
    const key = normalizeAssetKey(candidate);
    if (!usedNamesLower.has(key)) { usedNamesLower.add(key); return candidate; }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  usedNamesLower.add(normalizeAssetKey(fallback));
  return fallback;
}

async function scanVaultAssetReferences(
  assets: VaultAssetEntry[],
  mdNodes: TreeNode[],
  vaultRoot: string
): Promise<{ refsByAssetAbs: Map<string, NoteReference[]>; unreadableNotes: string[] }> {
  const { byAbs, byRel, byBase } = buildAssetLookupMaps(assets, (a) => ({ absPath: a.path, relPath: a.relPath, name: a.name }));
  const refsByAssetAbs = new Map<string, NoteReference[]>(assets.map((a) => [normalizePosixPath(a.path), []]));
  const unreadableNotes: string[] = [];

  await runWithConcurrency(mdNodes, ASSET_READ_CONCURRENCY, async (node) => {
    const state = useVaultStore.getState();
    let noteContent: string | null = null;
    if (state.activePath === node.path) noteContent = state.content;
    else if (state.tabDocs[node.path]?.loaded) noteContent = state.tabDocs[node.path].content;
    else {
      try { noteContent = (await bridge.readDocument(node.path)).content; }
      catch { unreadableNotes.push(node.path); return; }
    }
    if (noteContent === null) { unreadableNotes.push(node.path); return; }
    if (!noteContent) return;

    const matchedAbs = scanNoteReferences(noteContent, node.path, vaultRoot, byAbs, byRel, byBase);
    if (matchedAbs.size === 0) return;
    const noteRef: NoteReference = {
      notePath: node.path,
      noteName: displayFileName(node.name),
      noteRelPath: toVaultRelativePath(node.path, vaultRoot) || node.name,
    };
    for (const assetAbs of matchedAbs) refsByAssetAbs.get(assetAbs)?.push(noteRef);
  });

  return { refsByAssetAbs, unreadableNotes };
}

async function refreshVaultTreeSafe(vaultPath: string): Promise<TreeNode[]> {
  const store = useVaultStore.getState() as unknown as { refreshTree?: () => Promise<void>; tree: TreeNode[] };
  if (typeof store.refreshTree === 'function') {
    await store.refreshTree();
    return useVaultStore.getState().tree;
  }
  if (!vaultPath) return store.tree;
  const nextTree = await bridge.listVaultTree(vaultPath);
  useVaultStore.setState({ tree: nextTree });
  return nextTree;
}

function applySyncedTabContent(notePath: string, nextContent: string, nextSha256: string): void {
  const synced = {
    content: nextContent, savedContent: nextContent, lastDiskContent: nextContent,
    sha256: nextSha256, isDirty: false, externalConflict: null,
  };
  useVaultStore.setState((state) => {
    const existingTab = state.tabDocs[notePath];
    const nextTabDocs = existingTab ? { ...state.tabDocs, [notePath]: { ...existingTab, ...synced, loaded: true } } : state.tabDocs;
    if (state.activePath === notePath) return { ...synced, tabDocs: nextTabDocs };
    return existingTab ? { tabDocs: nextTabDocs } : {};
  });
}

function getDocFlags(state: ReturnType<typeof useVaultStore.getState>, notePath: string) {
  const doc = state.activePath === notePath ? state : state.tabDocs[notePath];
  return { isDirty: Boolean(doc?.isDirty), hasConflict: Boolean(doc?.externalConflict) };
}

async function flushDirtyNoteBeforeConsolidate(notePath: string): Promise<void> {
  let state = useVaultStore.getState() as ReturnType<typeof useVaultStore.getState> & {
    saveDocumentSurgical?: (targetPath?: string) => Promise<boolean>;
  };
  const noteLabel = displayFileName(extractPathBasename(notePath) || notePath);
  const before = getDocFlags(state, notePath);
  if (before.hasConflict) {
    throw new Error(
      translate(
        '笔记「{note}」存在未解决的外部修改冲突，请先解决冲突后再归集',
        'Note "{note}" has an unresolved external edit conflict. Resolve the conflict before consolidating.',
        { note: noteLabel }
      )
    );
  }
  if (!before.isDirty) return;

  let flushed = false;
  if (typeof state.saveDocumentSurgical === 'function') flushed = await state.saveDocumentSurgical(notePath);
  else if (state.activePath === notePath) {
    await state.saveActiveDocument();
    flushed = !useVaultStore.getState().isDirty;
  }
  state = useVaultStore.getState();
  const after = getDocFlags(state, notePath);
  if (!flushed || after.isDirty || after.hasConflict) {
    throw new Error(
      translate(
        '笔记「{note}」尚未完成保存或发生外部冲突，已取消归集',
        'Note "{note}" has not finished saving or encountered an external conflict. Consolidation cancelled.',
        { note: noteLabel }
      )
    );
  }
}

type ModalBusyState = null | 'migrate' | 'clean' | { deletePath: string };

export const AssetManagerModal: React.FC<AssetManagerModalProps> = ({ open, onClose }) => {
  const { t, resolvedLocale } = useI18n();
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const selectFile = useVaultStore((s) => s.selectFile);

  const [items, setItems] = useState<AnalyzedAssetItem[]>([]);
  const [filterTab, setFilterTab] = useState<AssetFilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [busy, setBusy] = useState<ModalBusyState>(null);
  const [confirmCleanUnused, setConfirmCleanUnused] = useState(false);
  const [failedThumbPaths, setFailedThumbPaths] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  const modalRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const scanSeqRef = useRef(0);
  const unreadableNotesCountRef = useRef(0);

  const isBusy = busy !== null;
  const deletingPath = typeof busy === 'object' && busy ? busy.deletePath : null;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;

  const loadAssetsAndReferences = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    const currentVaultRoot = normalizePosixPath(useVaultStore.getState().vaultPath);
    if (!currentVaultRoot) { unreadableNotesCountRef.current = 0; setItems([]); return; }

    setIsLoading(true);
    try {
      const rawAssets = await bridge.listVaultAssets();
      if (seq !== scanSeqRef.current) return;
      const assets = rawAssets.filter((a) => isSupportedAttachmentFileName(a.name));
      const { refsByAssetAbs, unreadableNotes } = await scanVaultAssetReferences(
        assets, collectMarkdownFiles(useVaultStore.getState().tree), currentVaultRoot
      );
      if (seq !== scanSeqRef.current) return;

      unreadableNotesCountRef.current = unreadableNotes.length;
      const hasUnreadableNotes = unreadableNotes.length > 0;
      setItems(
        assets
          .map((asset) => {
            const { kind, label } = classifyMediaKind(asset.name);
            const refs = (refsByAssetAbs.get(normalizePosixPath(asset.path)) ?? []).sort((a, b) => a.noteRelPath.localeCompare(b.noteRelPath));
            return { asset, kind, kindLabel: label, refs, uncertainUnused: refs.length === 0 && hasUnreadableNotes };
          })
          .sort((a, b) => (a.asset.inRootAssets !== b.asset.inRootAssets ? (a.asset.inRootAssets ? 1 : -1) : a.asset.relPath.localeCompare(b.asset.relPath)))
      );
      if (hasUnreadableNotes) {
        setFeedback({
          kind: 'error',
          text: translate(
            '有 {count} 篇笔记无法读取，为避免误删已保留未能确认未引用的附件',
            '{count} note(s) could not be read. Assets whose usage could not be verified were preserved to prevent accidental deletion.',
            { count: unreadableNotes.length }
          ),
        });
      }
    } catch (err) {
      if (seq === scanSeqRef.current) {
        setFeedback({
          kind: 'error',
          text: translate('读取附件列表失败：{err}', 'Failed to load assets: {err}', {
            err: formatErr(err),
          }),
        });
      }
    } finally {
      if (seq === scanSeqRef.current) setIsLoading(false);
    }
  }, []);

  const refreshAndReload = async (ignoreTreeErr = false) => {
    const p = refreshVaultTreeSafe(vaultPath);
    await (ignoreTreeErr ? p.catch(() => undefined) : p);
    await loadAssetsAndReferences();
  };

  useEffect(() => {
    if (!open) return;
    setFilterTab('all');
    setSearchQuery('');
    setConfirmCleanUnused(false);
    setFeedback(null);
    setFailedThumbPaths({});
    void loadAssetsAndReferences();
    const frame = window.requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, loadAssetsAndReferences]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (isBusyRef.current || !target || modalRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.beread-context-menu')) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape' || isBusyRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const { scatteredItems, unusedItems, totalBytes } = useMemo(() => {
    const scattered: AnalyzedAssetItem[] = [];
    const unused: AnalyzedAssetItem[] = [];
    let bytes = 0;
    for (const it of items) {
      if (!it.asset.inRootAssets) scattered.push(it);
      if (it.refs.length === 0 && !it.uncertainUnused) unused.push(it);
      bytes += it.asset.sizeBytes || 0;
    }
    return { scatteredItems: scattered, unusedItems: unused, totalBytes: bytes };
  }, [items]);

  const visibleItems = useMemo(() => {
    const base = filterTab === 'scattered' ? scatteredItems : filterTab === 'unused' ? unusedItems : items;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((it) => {
      const activeKindLabel = getMediaKindLabel(it.kind);
      return (
        it.asset.name.toLowerCase().includes(q) ||
        it.asset.relPath.toLowerCase().includes(q) ||
        activeKindLabel.toLowerCase().includes(q) ||
        it.refs.some((r) => r.noteName.toLowerCase().includes(q) || r.noteRelPath.toLowerCase().includes(q))
      );
    });
  }, [items, scatteredItems, unusedItems, filterTab, searchQuery, resolvedLocale]);

  const runBusy = async (
    mode: Exclude<ModalBusyState, null>,
    errPrefix: string,
    fn: () => Promise<void>,
    opts?: { refreshOnError?: boolean; resetConfirm?: boolean }
  ) => {
    if (isBusy) return;
    setBusy(mode);
    if (opts?.resetConfirm) setConfirmCleanUnused(false);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: t('{prefix}：{err}', '{prefix}: {err}', {
          prefix: errPrefix,
          err: formatErr(err),
        }),
      });
      if (opts?.refreshOnError) await refreshAndReload(true);
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteSingle = (asset: VaultAssetEntry) =>
    runBusy({ deletePath: asset.path }, t('移入废纸篓失败', 'Failed to move to Trash'), async () => {
      await bridge.deleteVaultEntry(asset.path);
      await refreshAndReload();
      setFeedback({
        kind: 'info',
        text: t('已将「{name}」移入废纸篓', 'Moved "{name}" to Trash', {
          name: asset.name,
        }),
      });
    });

  const handleConsolidateScattered = () => {
    if (scatteredItems.length === 0 || !vaultPath) return;
    const normalizedVault = normalizePosixPath(vaultPath);
    return runBusy('migrate', t('归集附件失败', 'Failed to consolidate assets'), async () => {
      if (unreadableNotesCountRef.current > 0) {
        throw new Error(
          t(
            '有 {count} 篇笔记无法读取，为避免遗漏引用更新已取消归集',
            '{count} note(s) could not be read. Consolidation cancelled to avoid missing reference updates.',
            { count: unreadableNotesCountRef.current }
          )
        );
      }

      const usedRootNames = new Set<string>();
      const baseNameCounts = new Map<string, number>();
      for (const it of items) {
        const key = normalizeAssetKey(it.asset.name);
        if (it.asset.inRootAssets) usedRootNames.add(key);
        baseNameCounts.set(key, (baseNameCounts.get(key) ?? 0) + 1);
      }
      const ambiguousBaseNames = new Set(Array.from(baseNameCounts.entries()).filter(([, c]) => c > 1).map(([k]) => k));

      const plannedMoves: MovedAssetRecord[] = [];
      const candidateOldAssetDirs = new Set<string>();
      const affectedNotePaths = new Set<string>();
      const rootAssetsDir = `${normalizedVault}/assets`;

      for (const item of scatteredItems) {
        if (!isSupportedAttachmentFileName(item.asset.name)) continue;
        const destName = allocateUniqueAssetName(item.asset.name, usedRootNames);
        plannedMoves.push({
          oldAsset: item.asset, newAbsPath: `${rootAssetsDir}/${destName}`, newRelPath: `assets/${destName}`, newName: destName,
        });
        const parentDir = getParentDir(item.asset.path);
        if (parentDir && parentDir !== rootAssetsDir && extractPathBasename(parentDir).toLowerCase() === 'assets') {
          candidateOldAssetDirs.add(parentDir);
        }
        for (const ref of item.refs) affectedNotePaths.add(ref.notePath);
      }
      if (plannedMoves.length === 0) return;

      const affectedList = Array.from(affectedNotePaths);
      for (const notePath of affectedList) await flushDirtyNoteBeforeConsolidate(notePath);

      const preflightEntries = await runWithConcurrency(affectedList, ASSET_READ_CONCURRENCY, async (notePath) => {
        const doc = await bridge.readDocument(notePath);
        if (!doc.sha256) {
          throw new Error(
            t(
              '无法获取笔记「{note}」的磁盘校验哈希',
              'Unable to verify disk checksum for note "{note}"',
              { note: displayFileName(extractPathBasename(notePath) || notePath) }
            )
          );
        }
        return { notePath, content: doc.content, expectedSha256: doc.sha256 };
      });

      const { byAbs: movedByOldAbs, byRel: movedByOldRel, byBase: movedByOldBaseName } = buildAssetLookupMaps(
        plannedMoves,
        (rec) => ({ absPath: rec.oldAsset.path, relPath: rec.oldAsset.relPath, name: rec.oldAsset.name })
      );
      const completedMoves: Array<{ from: string; to: string }> = [];
      const completedNoteWrites: Array<{ notePath: string; prevContent: string; writtenSha256: string }> = [];
      let updatedNoteCount = 0;

      try {
        for (const rec of plannedMoves) {
          await bridge.renameVaultEntry(rec.oldAsset.path, rec.newAbsPath);
          completedMoves.push({ from: rec.oldAsset.path, to: rec.newAbsPath });
        }
        for (const entry of preflightEntries) {
          const nextContent = rewriteNoteAssetLinks(
            entry.content, entry.notePath, normalizedVault, movedByOldAbs, movedByOldRel, movedByOldBaseName, ambiguousBaseNames
          );
          if (nextContent !== entry.content) {
            const writeRes = await bridge.writeDocumentAtomic(entry.notePath, nextContent, entry.expectedSha256);
            completedNoteWrites.push({ notePath: entry.notePath, prevContent: entry.content, writtenSha256: writeRes.sha256 });
            updatedNoteCount += 1;
            applySyncedTabContent(entry.notePath, nextContent, writeRes.sha256);
          }
        }
      } catch (migErr) {
        for (const w of completedNoteWrites.reverse()) {
          await bridge.writeDocumentAtomic(w.notePath, w.prevContent, w.writtenSha256)
            .then((reverted) => applySyncedTabContent(w.notePath, w.prevContent, reverted.sha256))
            .catch(() => undefined);
        }
        for (const mv of completedMoves.reverse()) {
          await bridge.renameVaultEntry(mv.to, mv.from).catch(() => undefined);
        }
        throw migErr;
      }

      for (const oldDir of Array.from(candidateOldAssetDirs).sort((a, b) => b.length - a.length)) {
        await bridge.deleteEmptyVaultDir(oldDir).catch(() => undefined);
      }

      await refreshAndReload();
      setFeedback({
        kind: 'info',
        text: t(
          '已归集 {moved} 个附件至根目录 assets/，更新 {notes} 篇笔记引用',
          'Consolidated {moved} asset(s) into root assets/ and updated {notes} note(s)',
          { moved: plannedMoves.length, notes: updatedNoteCount }
        ),
      });
    }, { refreshOnError: true, resetConfirm: true });
  };

  const handleCleanUnused = () => {
    if (unusedItems.length === 0) return;
    return runBusy('clean', t('清理未引用附件失败', 'Failed to clean unused assets'), async () => {
      const state = useVaultStore.getState();
      const { refsByAssetAbs, unreadableNotes } = await scanVaultAssetReferences(
        items.map((it) => it.asset), collectMarkdownFiles(state.tree), normalizePosixPath(state.vaultPath)
      );
      if (unreadableNotes.length > 0) {
        setConfirmCleanUnused(false);
        await loadAssetsAndReferences();
        setFeedback({
          kind: 'error',
          text: t(
            '有 {count} 篇笔记无法读取，无法确认附件未引用，已取消清理',
            '{count} note(s) could not be read. Cleanup cancelled because unused status could not be verified.',
            { count: unreadableNotes.length }
          ),
        });
        return;
      }

      const verifiedUnused = unusedItems.filter((it) => refsByAssetAbs.get(normalizePosixPath(it.asset.path))?.length === 0);
      if (verifiedUnused.length === 0) {
        setConfirmCleanUnused(false);
        await loadAssetsAndReferences();
        setFeedback({
          kind: 'info',
          text: t(
            '重新校验后未发现可安全删除的未引用附件',
            'Re-verification found no unused assets that can be safely deleted'
          ),
        });
        return;
      }

      for (const item of verifiedUnused) await bridge.deleteVaultEntry(item.asset.path);
      setConfirmCleanUnused(false);
      await refreshAndReload();
      setFeedback({
        kind: 'info',
        text: t('已将 {count} 个未引用附件移入废纸篓', 'Moved {count} unused asset(s) to Trash', {
          count: verifiedUnused.length,
        }),
      });
    }, { refreshOnError: true });
  };

  if (!open || typeof document === 'undefined') return null;

  const filterTabs: Array<{ id: AssetFilterTab; label: string }> = [
    { id: 'all', label: t('全部 ({count})', 'All ({count})', { count: items.length }) },
    {
      id: 'scattered',
      label: t('子目录散落 ({count})', 'Scattered ({count})', { count: scatteredItems.length }),
    },
    {
      id: 'unused',
      label: t('未引用 ({count})', 'Unused ({count})', { count: unusedItems.length }),
    },
  ];

  return createPortal(
    <div
      className="beread-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('管理附件资源', 'Manage Assets')}
    >
      <div ref={modalRef} className="beread-modal">
        <div className="beread-asset-modal-header">
          <div className="beread-asset-modal-title-group">
            <h3 className="beread-asset-modal-title">
              {t('附件资源管理', 'Asset Manager')}
            </h3>
            <span className="beread-asset-modal-subtitle">
              {t('共 {count} 个文件 · {size}', '{count} files · {size}', {
                count: items.length,
                size: formatBytes(totalBytes),
              })}
            </span>
          </div>
          <button
            type="button"
            className="beread-asset-close-btn"
            aria-label={t('关闭附件资源管理', 'Close Asset Manager')}
            disabled={isBusy}
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </div>

        <div className="beread-asset-modal-toolbar">
          <div
            className="beread-asset-filter-tabs"
            role="tablist"
            aria-label={t('附件筛选', 'Filter assets')}
          >
            {filterTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filterTab === tab.id}
                className={`beread-asset-filter-tab${filterTab === tab.id ? ' is-active' : ''}`}
                onClick={() => setFilterTab(tab.id)}
              >{tab.label}</button>
            ))}
          </div>
          <div className="beread-asset-search-wrap">
            <SearchIcon size={13} className="beread-move-modal-item-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="beread-asset-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t(
                '搜索附件名、路径或引用笔记…',
                'Search asset name, path, or referencing note…'
              )}
              aria-label={t('搜索附件资源', 'Search assets')}
            />
          </div>
        </div>

        {(scatteredItems.length > 0 || unusedItems.length > 0) && (
          <div className="beread-asset-action-bar">
            {scatteredItems.length > 0 && (
              <button type="button" className="beread-mac-btn is-primary" disabled={isBusy} onClick={() => void handleConsolidateScattered()}>
                {busy === 'migrate'
                  ? t('正在归集…', 'Consolidating…')
                  : t(
                      '一键归集到根目录 assets/ ({count})',
                      'Consolidate into root assets/ ({count})',
                      { count: scatteredItems.length }
                    )}
              </button>
            )}
            {unusedItems.length > 0 && (
              <div className="beread-asset-clean-wrap">
                {confirmCleanUnused ? (
                  <div className="beread-inline-confirm">
                    <button type="button" className="beread-mac-btn is-danger-hover" disabled={isBusy} onClick={() => void handleCleanUnused()}>
                      {busy === 'clean'
                        ? t('正在清理…', 'Cleaning…')
                        : t(
                            '确认移入废纸篓 ({count})',
                            'Confirm Move to Trash ({count})',
                            { count: unusedItems.length }
                          )}
                    </button>
                    <button type="button" className="beread-mac-btn" disabled={isBusy} onClick={() => setConfirmCleanUnused(false)}>
                      {t('取消', 'Cancel')}
                    </button>
                  </div>
                ) : (
                  <button type="button" className="beread-mac-btn is-danger-hover" disabled={isBusy} onClick={() => setConfirmCleanUnused(true)}>
                    {t('清理未引用附件 ({count})', 'Clean Unused Assets ({count})', {
                      count: unusedItems.length,
                    })}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {feedback && (
          <div className={`beread-asset-feedback${feedback.kind === 'error' ? ' is-error' : ''}`} role={feedback.kind === 'error' ? 'alert' : 'status'}>
            {feedback.text}
          </div>
        )}

        <div
          className="beread-asset-list"
          role="list"
          aria-label={t('附件资源列表', 'Asset list')}
        >
          {isLoading ? (
            <div className="beread-modal-empty">
              {t('正在扫描 Vault 附件与引用关系…', 'Scanning Vault assets and references…')}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="beread-modal-empty">
              {items.length === 0
                ? t(
                    '当前 Vault 暂无图片、视频、音频或 PDF 附件',
                    'No image, video, audio, or PDF assets in this Vault'
                  )
                : t(
                    '当前筛选条件下没有匹配的附件',
                    'No assets match the current filter'
                  )}
            </div>
          ) : (
            visibleItems.map(({ asset, kind, refs, uncertainUnused }) => {
              const kindLabel = getMediaKindLabel(kind);
              const thumbUrl = kind === 'image' && !failedThumbPaths[asset.path]
                ? bridge.resolveLocalAssetUrl(asset.path, '', vaultPath)
                : null;
              return (
                <div key={asset.path} className={`beread-asset-item${deletingPath === asset.path ? ' is-deleting' : ''}`} role="listitem">
                  <div className={`beread-asset-thumb is-${kind}`}>
                    {thumbUrl ? (
                      <img src={thumbUrl} alt={asset.name} loading="lazy" onError={() => setFailedThumbPaths((p) => ({ ...p, [asset.path]: true }))} />
                    ) : (
                      <span className="beread-asset-thumb-fallback">{kindLabel}</span>
                    )}
                  </div>
                  <div className="beread-asset-info">
                    <div className="beread-asset-name-row">
                      <span className="beread-asset-name" title={asset.name}>{asset.name}</span>
                      <span className={`beread-asset-kind-badge is-${kind}`}>{kindLabel}</span>
                      {!asset.inRootAssets && (
                        <span className="beread-asset-scattered-badge">
                          {t('子目录散落', 'Scattered')}
                        </span>
                      )}
                      <span className="beread-asset-size">{formatBytes(asset.sizeBytes)}</span>
                    </div>
                    <div className="beread-asset-relpath" title={asset.relPath}>{asset.relPath}</div>
                    <div className="beread-asset-refs">
                      {refs.length === 0 ? (
                        <span className="beread-asset-unref">
                          {uncertainUnused
                            ? t(
                                '存在未读取笔记，无法确认未引用',
                                'Some notes could not be read; unused status unverified'
                              )
                            : t('未被任何笔记引用', 'Not referenced by any note')}
                        </span>
                      ) : (
                        refs.map((ref) => (
                          <button
                            key={ref.notePath}
                            type="button"
                            className="beread-asset-ref-chip"
                            title={t('跳转到 {path}', 'Go to {path}', { path: ref.noteRelPath })}
                            onClick={() => { void selectFile(ref.notePath); onClose(); }}
                          >{ref.noteName}</button>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="beread-asset-item-actions">
                    <button
                      type="button"
                      className="beread-asset-icon-btn"
                      title={t('在访达中显示', 'Reveal in Finder')}
                      aria-label={t('在访达中显示 {name}', 'Reveal {name} in Finder', {
                        name: asset.name,
                      })}
                      disabled={isBusy}
                      onClick={() => void bridge.revealInFinder(asset.path).catch(() => undefined)}
                    ><OpenFolderIcon size={14} /></button>
                    <button
                      type="button"
                      className="beread-asset-icon-btn is-danger"
                      title={t('移入废纸篓', 'Move to Trash')}
                      aria-label={t('移入废纸篓 {name}', 'Move {name} to Trash', {
                        name: asset.name,
                      })}
                      disabled={isBusy}
                      onClick={() => void handleDeleteSingle(asset)}
                    ><TrashIcon size={14} /></button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="beread-modal-footer">
          <span>
            {t(
              '新粘贴的媒体文件默认存放于根目录 assets/ · 删除操作安全移入废纸篓',
              'Newly pasted media is stored in root assets/ by default · Deletions move safely to Trash'
            )}
          </span>
          <span>
            {t('{visible}/{total} 项', '{visible}/{total} items', {
              visible: visibleItems.length,
              total: items.length,
            })}
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
};
