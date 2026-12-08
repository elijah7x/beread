import DOMPurify from 'dompurify';
import {
  isFrontmatterSegment,
  segmentMarkdownDocument,
} from '../html_blocks/detector';
import {
  extractFrontmatterMeta,
  extractMarkdownReferences,
  flattenNestedNoteEmbeds,
  parseFrontmatterSummary,
  renderMarkdownProse,
  sliceEmbedHeadingSection,
  stripLeadingFrontmatter,
} from '../editor/markdownRenderer';
import { renderKatexToHtml, renderMermaidToSvg } from '../editor/richMedia';
import type { TreeNode } from '../types';
import {
  createHeadingSlugger,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
} from './markdownLink';

export interface BuildStandaloneHtmlOptions {
  title: string;
  markdown: string;
  filePath: string;
  vaultPath: string;
  /** @deprecated Theme presets have been removed; ignored if provided. */
  themePreset?: string;
  colorMode: 'light' | 'dark';
  readBinaryBase64?: (absPath: string) => Promise<string | null>;
  readNoteContent?: (absPath: string) => Promise<string | null>;
  tree?: TreeNode[];
}

interface ExportThemePalette {
  pageBg: string;
  text: string;
  muted: string;
  faint: string;
  accent: string;
  accentSoft: string;
  link: string;
  linkHover: string;
  linkUnderline: string;
  pageWidth: string;
  bodyFont: string;
  fontSize: string;
  pGap: string;
  codeColor: string;
  codeBg: string;
  codeBorder: string;
  preColor: string;
  preBg: string;
  preBorder: string;
  quoteGlyph: string;
  quoteColor: string;
  hrDotColor: string;
  markBg: string;
  markRim: string;
  markText: string;
  tableBorder: string;
  tableHeaderBg: string;
  tableRowHover: string;
  borderSubtle: string;
  mutedBg: string;
  bgWindow: string;
  bgTray: string;
  bgCard: string;
  bgControlFill: string;
  bgControlHover: string;
  bgPopover: string;
  rimSubtle: string;
  rimFloating: string;
  shadowPopover: string;
  accentSoftBorder: string;
  statusDanger: string;
  statusDangerSoft: string;
  statusModified: string;
  statusModifiedSoft: string;
  statusPurple: string;
  statusPurpleSoft: string;
  diffAddBg: string;
  diffAddBar: string;
  diffAddInk: string;
  diffDelBg: string;
  diffDelBar: string;
  diffDelInk: string;
  diffHunkBg: string;
  diffHunkInk: string;
  dvKw: string;
}

const FONT_SANS =
  "-apple-system, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', sans-serif";
const FONT_SERIF =
  "'New York', 'Songti SC', 'STSong', 'Noto Serif SC', Georgia, serif";
const FONT_MONO = "'SF Mono', Menlo, Consolas, monospace";
const QUOTE_MARK_MASK_URI =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 18'%3E%3Cpath fill='black' d='M9.7 1.3C4.5 2.4 1.4 6.5 1.4 12.2c0 2.5 1.9 4.4 4.4 4.4s4.4-1.9 4.4-4.4c0-2.5-2-4.5-4.7-4.35c0.1-2.45 1.9-4.35 4.7-5.15c0.5-0.15 0.4-1.4-0.5-1.4ZM21.7 1.3C16.5 2.4 13.4 6.5 13.4 12.2c0 2.5 1.9 4.4 4.4 4.4s4.4-1.9 4.4-4.4c0-2.5-2-4.5-4.7-4.35c0.1-2.45 1.9-4.35 4.7-5.15c0.5-0.15 0.4-1.4-0.5-1.4Z'/%3E%3C/svg%3E\")";

const EXPORT_PALETTE: { light: ExportThemePalette; dark: ExportThemePalette } = {
  light: {
    pageBg: '#ffffff',
    text: '#1f2225',
    muted: '#737477',
    faint: '#9c9fa0',
    accent: '#3a85f7',
    accentSoft: 'rgba(58, 133, 247, 0.12)',
    link: '#105592',
    linkHover: '#144571',
    linkUnderline: 'none',
    pageWidth: '820px',
    bodyFont: FONT_SANS,
    fontSize: '15px',
    pGap: '18px',
    codeColor: '#1f2225',
    codeBg: 'rgba(15, 23, 42, 0.045)',
    codeBorder: 'rgba(15, 23, 42, 0.09)',
    preColor: '#4c4d50',
    preBg: '#fbfbfb',
    preBorder: '#eaebeb',
    quoteGlyph: 'rgba(52, 68, 96, 0.28)',
    quoteColor: '#4a4d52',
    hrDotColor: 'rgba(31, 34, 37, 0.28)',
    markBg: 'rgba(58, 133, 247, 0.12)',
    markRim: 'rgba(58, 133, 247, 0.34)',
    markText: '#1f2225',
    tableBorder: 'rgba(0, 0, 0, 0.09)',
    tableHeaderBg: 'rgba(15, 23, 42, 0.036)',
    tableRowHover: 'rgba(15, 23, 42, 0.018)',
    borderSubtle: 'rgba(0, 0, 0, 0.07)',
    mutedBg: '#f5f6f7',
    bgWindow: '#f5f6f8',
    bgTray: '#ffffff',
    bgCard: 'rgba(15, 23, 42, 0.03)',
    bgControlFill: 'rgba(15, 23, 42, 0.045)',
    bgControlHover: 'rgba(15, 23, 42, 0.08)',
    bgPopover: 'rgba(255, 255, 255, 0.92)',
    rimSubtle: 'rgba(68, 82, 97, 0.08)',
    rimFloating: 'rgba(68, 82, 97, 0.12)',
    shadowPopover:
      '0 10px 30px -6px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.06)',
    accentSoftBorder: 'rgba(58, 133, 247, 0.35)',
    statusDanger: '#dc2626',
    statusDangerSoft: 'rgba(220, 38, 38, 0.10)',
    statusModified: '#c95d18',
    statusModifiedSoft: 'rgba(217, 124, 0, 0.12)',
    statusPurple: '#7c5cff',
    statusPurpleSoft: 'rgba(124, 92, 255, 0.11)',
    diffAddBg: 'rgba(16, 168, 147, 0.105)',
    diffAddBar: '#10a893',
    diffAddInk: '#0a6e5f',
    diffDelBg: 'rgba(220, 38, 38, 0.09)',
    diffDelBar: '#dc2626',
    diffDelInk: '#b91c1c',
    diffHunkBg: 'rgba(58, 133, 247, 0.075)',
    diffHunkInk: '#1d63cc',
    dvKw: '#7c3aed',
  },
  dark: {
    pageBg: '#1e1e20',
    text: '#e4e5e7',
    muted: '#989a9e',
    faint: '#6d6f74',
    accent: '#5296ff',
    accentSoft: 'rgba(82, 150, 255, 0.16)',
    link: '#6cb0f8',
    linkHover: '#90c4fa',
    linkUnderline: 'none',
    pageWidth: '820px',
    bodyFont: FONT_SANS,
    fontSize: '15px',
    pGap: '18px',
    codeColor: '#e4e5e7',
    codeBg: 'rgba(255, 255, 255, 0.07)',
    codeBorder: 'rgba(255, 255, 255, 0.11)',
    preColor: '#d0d2d6',
    preBg: '#252629',
    preBorder: 'rgba(255, 255, 255, 0.09)',
    quoteGlyph: 'rgba(196, 210, 235, 0.30)',
    quoteColor: '#b4b7be',
    hrDotColor: 'rgba(228, 229, 231, 0.30)',
    markBg: 'rgba(82, 150, 255, 0.18)',
    markRim: 'rgba(82, 150, 255, 0.42)',
    markText: '#e4e5e7',
    tableBorder: 'rgba(255, 255, 255, 0.1)',
    tableHeaderBg: 'rgba(255, 255, 255, 0.048)',
    tableRowHover: 'rgba(255, 255, 255, 0.028)',
    borderSubtle: 'rgba(255, 255, 255, 0.09)',
    mutedBg: '#26272b',
    bgWindow: '#161719',
    bgTray: '#1e1f22',
    bgCard: 'rgba(255, 255, 255, 0.038)',
    bgControlFill: 'rgba(255, 255, 255, 0.065)',
    bgControlHover: 'rgba(255, 255, 255, 0.11)',
    bgPopover: 'rgba(32, 33, 37, 0.94)',
    rimSubtle: 'rgba(172, 191, 209, 0.07)',
    rimFloating: 'rgba(172, 191, 209, 0.12)',
    shadowPopover:
      '0 14px 34px -4px rgba(0, 0, 0, 0.62), 0 3px 8px rgba(0, 0, 0, 0.35)',
    accentSoftBorder: 'rgba(82, 150, 255, 0.45)',
    statusDanger: '#f87171',
    statusDangerSoft: 'rgba(248, 113, 113, 0.14)',
    statusModified: '#fb923c',
    statusModifiedSoft: 'rgba(251, 146, 60, 0.14)',
    statusPurple: '#a38bff',
    statusPurpleSoft: 'rgba(163, 139, 255, 0.15)',
    diffAddBg: 'rgba(45, 212, 191, 0.12)',
    diffAddBar: '#2dd4bf',
    diffAddInk: '#5eead4',
    diffDelBg: 'rgba(248, 113, 113, 0.12)',
    diffDelBar: '#f87171',
    diffDelInk: '#fca5a5',
    diffHunkBg: 'rgba(82, 150, 255, 0.12)',
    diffHunkInk: '#75adff',
    dvKw: '#c4a7ff',
  },
};

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

const HTML_BLOCK_EXPORT_PURIFY_CONFIG = {
  FORCE_BODY: true,
  ADD_TAGS: ['style', 'input'],
  ADD_ATTR: [
    'type',
    'checked',
    'disabled',
    'class',
    'style',
    'aria-hidden',
    'aria-label',
    'role',
    'target',
    'rel',
  ],
  FORBID_TAGS: [
    'script',
    'iframe',
    'object',
    'embed',
    'noscript',
    'foreignObject',
    'base',
    'meta',
    'link',
  ],
  ALLOWED_URI_REGEXP:
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset|tauri):|data:image\/(?:png|jpe?g|gif|webp|svg\+xml|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function guessImageMime(pathStr: string): string {
  const clean = pathStr.split('#')[0].split('?')[0];
  const dot = clean.lastIndexOf('.');
  if (dot === -1) return 'application/octet-stream';
  const ext = clean.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function isLocalAssetSrc(rawSrc: string): boolean {
  const trimmed = rawSrc.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    /^(?:https?|data|blob|mailto|tel|javascript|asset|tauri):/i.test(trimmed)
  ) {
    return false;
  }
  return true;
}

function sanitizeExportHtmlBlock(rawHtml: string): string {
  return DOMPurify.sanitize(rawHtml, HTML_BLOCK_EXPORT_PURIFY_CONFIG);
}

function buildExportStylesheet(colorMode: 'light' | 'dark'): string {
  const p = EXPORT_PALETTE[colorMode] ?? EXPORT_PALETTE.light;
  const isDark = colorMode === 'dark';

  const hljsColors = isDark
    ? `
.hljs-comment { color: #7c828d; font-style: italic; }
.hljs-keyword { color: #d98be6; font-weight: 500; }
.hljs-string { color: #6cd4a5; }
.hljs-number, .hljs-literal { color: #7cb7ff; }
.hljs-title, .hljs-function { color: #b29cff; }
.hljs-built_in, .hljs-type { color: #f0b367; }
.hljs-attr { color: #7fd0e8; }
.hljs-tag { color: #949aa3; }
.hljs-name { color: #6fd1a8; }
.hljs-variable { color: #f29379; }
.hljs-meta { color: #8c929c; }`
    : `
.hljs-comment { color: #767b82; font-style: italic; }
.hljs-keyword { color: #962c6f; font-weight: 500; }
.hljs-string { color: #0e6b4f; }
.hljs-number, .hljs-literal { color: #1759a8; }
.hljs-title, .hljs-function { color: #5438a8; }
.hljs-built_in, .hljs-type { color: #9a5400; }
.hljs-attr { color: #1b638f; }
.hljs-tag { color: #5b6168; }
.hljs-name { color: #156b4d; }
.hljs-variable { color: #a63a1e; }
.hljs-meta { color: #6b7078; }`;

  return `:root {
  --beread-font-sans: ${FONT_SANS};
  --beread-font-serif: ${FONT_SERIF};
  --beread-font-mono: ${FONT_MONO};
  --beread-bg-canvas: ${p.pageBg};
  --beread-text-primary: ${p.text};
  --beread-text-secondary: ${p.muted};
  --beread-text-tertiary: ${p.faint};
  --beread-text-quote: ${p.quoteColor};
  --beread-doc-text: ${p.text};
  --beread-doc-muted: ${p.muted};
  --beread-doc-faint: ${p.faint};
  --beread-accent-primary: ${p.accent};
  --beread-accent-soft: ${p.accentSoft};
  --beread-accent-soft-border: ${p.accentSoftBorder};
  --beread-doc-link: ${p.link};
  --beread-doc-link-hover: ${p.linkHover};
  --beread-doc-quote-indent: 34px;
  --beread-doc-quote-color: ${p.quoteColor};
  --beread-quote-glyph: ${p.quoteGlyph};
  --beread-doc-hr-color: ${p.hrDotColor};
  --beread-hr-dot-color: ${p.hrDotColor};
  --beread-mark-bg: ${p.markBg};
  --beread-mark-rim: ${p.markRim};
  --beread-mark-text: ${p.markText};
  --beread-doc-table-border: ${p.tableBorder};
  --beread-doc-th-bg: ${p.tableHeaderBg};
  --beread-doc-table-row-hover: ${p.tableRowHover};
  --beread-border-default: ${p.tableBorder};
  --beread-border-subtle: ${p.borderSubtle};
  --beread-bg-window: ${p.bgWindow};
  --beread-bg-tray: ${p.bgTray};
  --beread-bg-card: ${p.bgCard};
  --beread-bg-control-fill: ${p.bgControlFill};
  --beread-bg-control-hover: ${p.bgControlHover};
  --beread-bg-popover: ${p.bgPopover};
  --beread-rim-subtle: ${p.rimSubtle};
  --beread-rim-floating: ${p.rimFloating};
  --beread-shadow-popover: ${p.shadowPopover};
  --beread-radius-md: 12px;
  --beread-bg-muted: ${p.mutedBg};
  --beread-status-danger: ${p.statusDanger};
  --beread-status-danger-soft: ${p.statusDangerSoft};
  --beread-status-modified: ${p.statusModified};
  --beread-status-modified-soft: ${p.statusModifiedSoft};
  --beread-status-purple: ${p.statusPurple};
  --beread-status-purple-soft: ${p.statusPurpleSoft};
  --beread-diff-add-bg: ${p.diffAddBg};
  --beread-diff-add-bar: ${p.diffAddBar};
  --beread-diff-add-ink: ${p.diffAddInk};
  --beread-diff-del-bg: ${p.diffDelBg};
  --beread-diff-del-bar: ${p.diffDelBar};
  --beread-diff-del-ink: ${p.diffDelInk};
  --beread-diff-hunk-bg: ${p.diffHunkBg};
  --beread-diff-hunk-ink: ${p.diffHunkInk};
  --beread-dv-kw: ${p.dvKw};
  --beread-doc-font-size: ${p.fontSize};
  --beread-reading-line-height: 1.65;
  --beread-doc-p-gap: ${p.pGap};
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background-color: ${p.pageBg};
  color: ${p.text};
  font-family: ${p.bodyFont};
  -webkit-font-smoothing: antialiased;
}
.beread-export-page {
  max-width: ${p.pageWidth};
  margin: 0 auto;
  padding: 52px 36px 88px;
}
.beread-export-frontmatter {
  margin: 0 0 28px;
  padding: 12px 16px;
  border: 1px solid ${p.borderSubtle};
  border-radius: 8px;
  background-color: ${p.mutedBg};
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 6px 16px;
  font-family: var(--beread-font-sans);
  font-size: 13px;
  line-height: 1.5;
}
.beread-export-frontmatter dt {
  color: ${p.muted};
  font-weight: 500;
}
.beread-export-frontmatter dd {
  margin: 0;
  color: ${p.text};
  word-break: break-word;
}
.beread-prose {
  color: ${p.text};
  font-family: ${p.bodyFont};
  font-size: ${p.fontSize};
  line-height: 1.65;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
.beread-prose > :first-child { margin-top: 0; }
.beread-prose > :last-child { margin-bottom: 0; }
.beread-prose h1, .beread-prose h2, .beread-prose h3,
.beread-prose h4, .beread-prose h5, .beread-prose h6 {
  font-family: ${p.bodyFont};
  color: inherit;
  line-height: 1.32;
}
.beread-prose h1 { font-size: 28px; font-weight: 700; letter-spacing: -0.025em; margin: 42px 0 16px; }
.beread-prose h2 { font-size: 23px; font-weight: 700; letter-spacing: -0.02em; margin: 36px 0 14px; }
.beread-prose h3 { font-size: 19px; font-weight: 600; letter-spacing: -0.012em; margin: 28px 0 12px; }
.beread-prose h4 { font-size: 17px; font-weight: 600; margin: 22px 0 10px; }
.beread-prose h5 { font-size: 15.5px; font-weight: 600; margin: 18px 0 8px; }
.beread-prose h6 { font-size: 14.5px; font-weight: 600; color: ${p.muted}; margin: 16px 0 8px; }
.beread-prose p { margin: 0 0 ${p.pGap}; }
.beread-prose p:has(+ ul), .beread-prose p:has(+ ol) { margin-bottom: 8px; }
.beread-prose strong, .beread-prose b { font-weight: 700; }
.beread-prose del { color: ${p.muted}; }
.beread-prose a {
  color: ${p.link};
  text-decoration: ${p.linkUnderline};
  text-underline-offset: 3px;
}
.beread-prose a:hover { color: ${p.linkHover}; text-decoration: underline; }
.beread-prose a.beread-wikilink {
  color: ${p.accent};
  text-decoration: underline;
  text-decoration-style: dashed;
  text-underline-offset: 3px;
}
.beread-prose a.beread-wikilink.is-note-embed {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 5px;
  background-color: ${p.accentSoft};
  text-decoration: none;
  font-weight: 500;
}
.beread-prose ul, .beread-prose ol { margin: 0 0 ${p.pGap}; padding-left: 24px; }
.beread-prose ul > li.beread-li-custom-bullet { list-style: none; }
.beread-prose li { position: relative; margin-bottom: 8px; }
.beread-prose li:last-child { margin-bottom: 0; }
.beread-prose li > p { margin: 0 0 8px; }
.beread-prose li > p:last-child { margin-bottom: 0; }
.beread-prose li > p:has(+ ul), .beread-prose li > p:has(+ ol) { margin-bottom: 0; }
.beread-prose li > ul, .beread-prose li > ol { margin-top: 6px; margin-bottom: 0; }
.beread-prose .beread-li-bullet {
  position: absolute;
  left: -16px;
  top: 0.825em;
  transform: translateY(-50%);
  width: 5.5px;
  height: 5.5px;
  border-radius: 50%;
  background-color: currentColor;
}
.beread-prose li.task-list-item { list-style: none; }
.beread-prose .beread-task-label.is-checked {
  color: ${p.muted};
  text-decoration: line-through;
  text-decoration-color: ${p.faint};
}
.beread-prose .beread-task-checkbox {
  -webkit-appearance: none;
  appearance: none;
  display: inline-block;
  position: relative;
  width: 15px;
  height: 15px;
  margin: 0 8px 0 -23px;
  vertical-align: -2.5px;
  border-radius: 4.5px;
  border: 1.5px solid ${isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.28)'};
  background-color: transparent;
  cursor: default;
  flex-shrink: 0;
}
.beread-prose .beread-task-checkbox:checked {
  background-color: ${p.accent};
  border-color: ${p.accent};
}
.beread-prose .beread-task-checkbox:checked::after {
  content: '';
  position: absolute;
  inset: 0;
  background-repeat: no-repeat;
  background-position: center;
  background-size: 10px 10px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M2.5 6.3L5 8.8L9.5 3.6' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}
.beread-prose blockquote:not(.beread-callout):not([data-callout]) {
  position: relative;
  margin: 20px 0;
  padding: 4px 4px 4px var(--beread-doc-quote-indent, 34px);
  border-left: 0;
  color: ${p.quoteColor};
  line-height: var(--beread-reading-line-height, 1.65);
}
.beread-prose blockquote:not(.beread-callout):not([data-callout])::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 3px;
  width: 19px;
  height: 15px;
  background-color: ${p.quoteGlyph};
  -webkit-mask-image: ${QUOTE_MARK_MASK_URI};
  mask-image: ${QUOTE_MARK_MASK_URI};
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-size: contain;
  mask-size: contain;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
.beread-prose blockquote:not(.beread-callout):not([data-callout]) > * {
  position: relative;
  z-index: 1;
}
.beread-prose blockquote > p {
  margin-top: 0;
  margin-bottom: var(--beread-doc-p-gap, 18px);
  line-height: var(--beread-reading-line-height, 1.65);
}
.beread-prose blockquote:not(.beread-callout):not([data-callout]) strong,
.beread-prose blockquote:not(.beread-callout):not([data-callout]) b {
  color: ${p.text};
}
.beread-prose blockquote blockquote:not(.beread-callout):not([data-callout]) {
  margin: 12px 0 4px;
  padding: 2px 0 2px 26px;
}
.beread-prose blockquote blockquote:not(.beread-callout):not([data-callout])::before {
  left: 3px;
  top: 5px;
  width: 14px;
  height: 11px;
  opacity: 0.62;
}
.beread-prose blockquote > :last-child,
.beread-prose blockquote > p:last-child { margin-bottom: 0; }
.beread-prose blockquote[data-callout] {
  position: relative;
  margin: 20px 0;
  padding: 13px 18px 13px 27px;
  border: 0;
  border-left: none;
  border-radius: 12px;
  background-color: ${p.bgCard};
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
  color: ${p.text};
  --beread-callout-accent: ${p.accent};
}
.beread-prose blockquote[data-callout]::before {
  content: '';
  position: absolute;
  left: 11px;
  top: 11px;
  bottom: 11px;
  width: 4px;
  border-radius: 999px;
  background-color: var(--beread-callout-accent, ${p.accent});
  pointer-events: none;
}
.beread-prose blockquote[data-callout] .beread-callout-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 5px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
  color: ${isDark ? '#5296ff' : '#1d63cc'};
}
.beread-prose blockquote[data-callout] .beread-callout-title-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.beread-prose blockquote[data-callout] .beread-callout-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.beread-prose blockquote[data-callout] .beread-callout-label.is-default-title {
  font-size: 11.5px;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.beread-prose blockquote[data-callout='note'],
.beread-prose blockquote.beread-callout-tone-note { --beread-callout-accent: ${p.accent}; }
.beread-prose blockquote[data-callout='note'] .beread-callout-title,
.beread-prose blockquote.beread-callout-tone-note .beread-callout-title { color: ${isDark ? '#5296ff' : '#1d63cc'}; }
.beread-prose blockquote.beread-callout-tone-info { --beread-callout-accent: ${isDark ? '#38bdf8' : '#0284c7'}; }
.beread-prose blockquote.beread-callout-tone-info .beread-callout-title { color: ${isDark ? '#7dd3fc' : '#0369a1'}; }
.beread-prose blockquote.beread-callout-tone-abstract { --beread-callout-accent: ${isDark ? '#22d3ee' : '#0891b2'}; }
.beread-prose blockquote.beread-callout-tone-abstract .beread-callout-title { color: ${isDark ? '#67e8f9' : '#0e7490'}; }
.beread-prose blockquote[data-callout='tip'],
.beread-prose blockquote.beread-callout-tone-tip { --beread-callout-accent: ${isDark ? '#2dd4bf' : '#0d9482'}; }
.beread-prose blockquote[data-callout='tip'] .beread-callout-title,
.beread-prose blockquote.beread-callout-tone-tip .beread-callout-title { color: ${isDark ? '#5eead4' : '#0a7466'}; }
.beread-prose blockquote.beread-callout-tone-success { --beread-callout-accent: ${isDark ? '#34d399' : '#008658'}; }
.beread-prose blockquote.beread-callout-tone-success .beread-callout-title { color: ${isDark ? '#6ee7b7' : '#00754c'}; }
.beread-prose blockquote.beread-callout-tone-question { --beread-callout-accent: ${isDark ? '#88a4cc' : '#4c668c'}; }
.beread-prose blockquote.beread-callout-tone-question .beread-callout-title { color: ${isDark ? '#a6bee0' : '#3e5578'}; }
.beread-prose blockquote[data-callout='warning'],
.beread-prose blockquote.beread-callout-tone-warning { --beread-callout-accent: ${isDark ? '#f58a42' : '#c95d18'}; }
.beread-prose blockquote[data-callout='warning'] .beread-callout-title,
.beread-prose blockquote.beread-callout-tone-warning .beread-callout-title { color: ${isDark ? '#fba96e' : '#a64a0f'}; }
.beread-prose blockquote[data-callout='important'],
.beread-prose blockquote.beread-callout-tone-important { --beread-callout-accent: ${isDark ? '#a38bff' : '#7c5cff'}; }
.beread-prose blockquote[data-callout='important'] .beread-callout-title,
.beread-prose blockquote.beread-callout-tone-important .beread-callout-title { color: ${isDark ? '#b9a5ff' : '#6140eb'}; }
.beread-prose blockquote.beread-callout-tone-danger { --beread-callout-accent: ${isDark ? '#f87171' : '#dc2626'}; }
.beread-prose blockquote.beread-callout-tone-danger .beread-callout-title { color: ${isDark ? '#fca5a5' : '#b91c1c'}; }
.beread-prose blockquote.beread-callout-tone-example { --beread-callout-accent: ${isDark ? '#818cf8' : '#6366f1'}; }
.beread-prose blockquote.beread-callout-tone-example .beread-callout-title { color: ${isDark ? '#a5b4fc' : '#4f46e5'}; }
.beread-prose blockquote.beread-callout-tone-quote { --beread-callout-accent: ${p.muted}; }
.beread-prose blockquote.beread-callout-tone-quote .beread-callout-title { color: ${p.muted}; }
.beread-prose code {
  font-family: var(--beread-font-mono);
  font-size: 0.875em;
  color: ${p.codeColor};
  background-color: ${p.codeBg};
  border: 1px solid ${p.codeBorder};
  border-radius: 3px;
  padding: 1px 5px;
}
.beread-prose .beread-code-block {
  margin: 20px 0;
  border: 1px solid ${p.preBorder};
  border-radius: 6px;
  background-color: ${p.preBg};
  overflow: hidden;
}
.beread-prose .beread-code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 12px;
  border-bottom: 1px solid ${p.borderSubtle};
  background-color: ${isDark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(15, 23, 42, 0.025)'};
  font-family: var(--beread-font-mono);
  font-size: 11.5px;
  color: ${p.muted};
}
.beread-prose .beread-code-copy-btn { display: none; }
.beread-prose pre {
  margin: 20px 0;
  padding: 14px 16px;
  overflow-x: auto;
  font-family: var(--beread-font-mono);
  font-size: 13px;
  line-height: 1.55;
  color: ${p.preColor};
  background-color: ${p.preBg};
  border: 1px solid ${p.preBorder};
  border-radius: 6px;
}
.beread-prose .beread-code-block > pre { margin: 0; border: 0; border-radius: 0; background: transparent; }
.beread-prose pre code { padding: 0; border: 0; background: transparent; color: inherit; font-size: inherit; }
.beread-prose .beread-table-frame {
  position: relative;
  width: 100%;
  max-width: 100%;
  margin: 20px 0;
  border-radius: 12px;
  background-color: ${p.bgCard};
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
  overflow: hidden;
}
.beread-prose .beread-table-wrap {
  width: 100%;
  max-width: 100%;
  margin: 20px 0;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
  border-radius: 12px;
  background-color: ${p.bgCard};
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
}
.beread-prose .beread-table-frame > .beread-table-wrap {
  margin: 0;
  border-radius: 0;
  background-color: transparent;
  box-shadow: none;
}
.beread-prose .beread-table-xbar {
  display: none;
}
.beread-prose .beread-table-wrap > table {
  margin: 0;
  width: 100%;
  table-layout: auto;
  background-color: transparent;
  box-shadow: none;
  border-radius: 0;
  overflow: visible;
}
.beread-prose table {
  width: 100%;
  table-layout: auto;
  border-collapse: separate;
  border-spacing: 0;
  background-color: ${p.bgCard};
  border: 0;
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
  border-radius: 12px;
  overflow: hidden;
  font-size: 14px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}
.beread-prose table[data-smart-cols='true'] {
  table-layout: fixed;
  width: max-content;
  min-width: 100%;
}
.beread-prose th, .beread-prose td {
  min-width: 3.2em;
  padding: 8px 11px;
  border: none;
  border-bottom: 0.5px solid ${p.borderSubtle};
  text-align: left;
  vertical-align: top;
  word-break: normal;
  overflow-wrap: break-word;
}
.beread-prose th.beread-align-left, .beread-prose td.beread-align-left { text-align: left; }
.beread-prose th.beread-align-center, .beread-prose td.beread-align-center { text-align: center; }
.beread-prose th.beread-align-right, .beread-prose td.beread-align-right { text-align: right; }
.beread-prose th {
  background-color: ${p.tableHeaderBg};
  border-bottom: 1px solid ${p.tableBorder};
  font-weight: 600;
  word-break: keep-all;
  overflow-wrap: break-word;
}
.beread-prose tbody tr:last-child > td,
.beread-prose tbody tr:last-child > th,
.beread-prose table > tr:last-child > td,
.beread-prose table > tr:last-child > th {
  border-bottom: none;
}
.beread-prose th code,
.beread-prose td code,
.beread-prose th a,
.beread-prose td a {
  overflow-wrap: anywhere;
}
.beread-prose hr {
  position: relative;
  display: block;
  width: 100%;
  height: 14px;
  margin: 28px 0;
  border: 0;
  background: transparent;
  overflow: visible;
}
.beread-prose hr::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 3.5px;
  height: 3.5px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background-color: ${p.hrDotColor};
  box-shadow: -14px 0 0 ${p.hrDotColor}, 14px 0 0 ${p.hrDotColor};
  pointer-events: none;
}
.beread-prose img { max-width: 100%; height: auto; border-radius: 6px; }
.beread-prose mark, .beread-prose .beread-mark {
  background-color: ${p.markBg};
  box-shadow: inset 0 -1.5px 0 ${p.markRim};
  color: ${p.markText};
  padding: 0.06em 0.3em;
  border-radius: 4px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
.beread-prose mark code, .beread-prose .beread-mark code {
  background-color: color-mix(in srgb, ${p.bgTray} 56%, transparent);
  border-color: color-mix(in srgb, ${p.text} 13%, transparent);
  color: ${p.text};
}
.beread-prose kbd {
  display: inline-block;
  font-family: var(--beread-font-mono);
  font-size: 0.82em;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid ${p.tableBorder};
  border-bottom-width: 2px;
  background-color: ${p.mutedBg};
}
.beread-prose details {
  margin: 20px 0;
  padding: 10px 14px;
  border: 1px solid ${p.tableBorder};
  border-radius: 6px;
  background-color: ${p.mutedBg};
}
.beread-prose details > summary { cursor: pointer; font-weight: 600; }
.beread-prose .beread-footnotes {
  margin-top: 32px;
  padding-top: 14px;
  border-top: 1px solid ${p.tableBorder};
  font-size: 0.88em;
  color: ${p.muted};
}
.beread-prose .beread-math-block,
.beread-prose .beread-mermaid-block {
  margin: 20px 0;
  padding: 12px 16px;
  border: 1px solid ${p.preBorder};
  border-radius: 6px;
  background-color: ${p.preBg};
  font-family: var(--beread-font-mono);
  font-size: 0.9em;
  overflow-x: auto;
}
.beread-prose .beread-math-block.beread-math-rendered {
  border: 0;
  background: transparent;
  text-align: center;
  font-family: inherit;
  padding: 8px 0;
}
.beread-prose .beread-mermaid-block.beread-mermaid-rendered {
  display: flex;
  justify-content: center;
  background: transparent;
  border-color: ${p.borderSubtle};
  font-family: inherit;
}
.beread-prose .beread-mermaid-block svg {
  max-width: 100%;
  height: auto;
}
/* E2: Hierarchical & Priority Tags */
.beread-prose .beread-tag {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  height: 22px;
  padding: 0 8px;
  margin: 0 2px;
  border-radius: 999px;
  background-color: ${p.bgControlFill};
  box-shadow: inset 0 0 0 0.5px ${p.rimSubtle};
  color: ${p.text};
  font-size: 12px;
  font-weight: 520;
  line-height: 1;
  vertical-align: 0.04em;
  text-decoration: none;
  white-space: nowrap;
}
.beread-prose .beread-tag-hash { opacity: 0.45; font-weight: 450; margin-right: 1px; }
.beread-prose .beread-tag-sep { opacity: 0.42; font-weight: 450; padding: 0 1.5px; font-size: 11px; }
.beread-prose .beread-tag-seg { color: ${p.muted}; font-weight: 480; }
.beread-prose .beread-tag-seg:last-child { color: ${p.text}; font-weight: 560; }
.beread-prose .beread-tag[data-tag-priority] {
  font-family: var(--beread-font-mono);
  font-size: 11.5px;
  font-weight: 600;
}
.beread-prose .beread-tag[data-tag-priority] .beread-tag-seg { color: inherit; font-weight: 600; }
.beread-prose .beread-tag[data-tag-priority='p0'] {
  background-color: ${p.statusDangerSoft};
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, ${p.statusDanger} 30%, transparent);
  color: ${p.statusDanger};
}
.beread-prose .beread-tag[data-tag-priority='p1'] {
  background-color: ${p.statusModifiedSoft};
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, ${p.statusModified} 32%, transparent);
  color: ${p.statusModified};
}
.beread-prose .beread-tag[data-tag-priority='p2'] {
  background-color: ${p.accentSoft};
  box-shadow: inset 0 0 0 0.5px ${p.accentSoftBorder};
  color: ${p.accent};
}
.beread-prose .beread-tag[data-tag-priority='p3'] {
  background-color: ${p.mutedBg};
  box-shadow: inset 0 0 0 0.5px ${p.borderSubtle};
  color: ${p.muted};
}
/* E3: Note Transclusion & Broken Wikilinks */
.beread-prose a.beread-wikilink.is-unresolved,
.beread-prose .beread-wikilink.is-unresolved {
  color: ${p.muted};
  background-color: ${p.mutedBg};
  text-decoration: underline;
  text-decoration-style: dashed;
  text-underline-offset: 3px;
  opacity: 0.88;
}
.beread-prose .beread-embed-card {
  position: relative;
  margin: 20px 0;
  border-radius: 12px;
  background-color: ${p.bgCard};
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
  overflow: hidden;
}
.beread-prose .beread-embed-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background-color: ${p.accentSoftBorder};
  pointer-events: none;
}
.beread-prose .beread-embed-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px 8px 15px;
  border-bottom: 1px solid ${p.rimSubtle};
  background-color: color-mix(in srgb, ${p.bgWindow} 60%, transparent);
  font-size: 12.5px;
  line-height: 1.4;
}
.beread-prose .beread-embed-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: ${p.accent};
  font-weight: 600;
  flex-shrink: 0;
}
.beread-prose .beread-embed-title { font-weight: 600; color: ${p.text}; }
.beread-prose .beread-embed-section,
.beread-prose .beread-embed-heading { font-family: var(--beread-font-mono); font-size: 11px; color: ${p.faint}; }
.beread-prose .beread-embed-open-btn {
  margin-left: auto;
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background-color: ${p.bgControlFill};
  box-shadow: inset 0 0 0 0.5px ${p.rimSubtle};
  color: ${p.muted};
  font-size: 11px;
  font-weight: 540;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}
.beread-prose .beread-embed-body {
  padding: 12px 16px 13px;
  font-size: 14px;
  line-height: 1.65;
  color: ${p.quoteColor};
}
.beread-prose .beread-embed-body > :first-child { margin-top: 0; }
.beread-prose .beread-embed-body > :last-child { margin-bottom: 0; }
.beread-prose .beread-embed-missing {
  margin: 16px 0;
  padding: 10px 14px;
  border-radius: 12px;
  border: 1px dashed color-mix(in srgb, ${p.statusDanger} 42%, transparent);
  background-color: ${p.statusDangerSoft};
  color: ${p.statusDanger};
  font-size: 13px;
  line-height: 1.55;
}
.beread-prose .beread-embed-card.is-missing {
  box-shadow: none;
  border: 1px dashed color-mix(in srgb, ${p.statusDanger} 42%, transparent);
}
.beread-prose .beread-embed-card .beread-embed-missing {
  margin: 0;
  border: 0;
  border-radius: 0;
  padding: 12px 16px;
}
/* E4: Dictionary Lists & Abbr Glass Tooltip */
.beread-prose dl:not(.beread-export-frontmatter),
.beread-markdown-body dl:not(.beread-export-frontmatter) {
  display: grid;
  grid-template-columns: minmax(120px, 28%) 1fr;
  column-gap: 20px;
  row-gap: 0;
  margin: 20px 0;
  padding: 0;
}
.beread-prose dl:not(.beread-export-frontmatter) dt,
.beread-markdown-body dl:not(.beread-export-frontmatter) dt {
  grid-column: 1;
  margin: 0;
  padding: 10px 0;
  font-size: 14px;
  font-weight: 640;
  line-height: 1.55;
  color: ${p.text};
  border-top: 0.5px solid ${p.borderSubtle};
}
.beread-prose dl:not(.beread-export-frontmatter) dt:first-child,
.beread-markdown-body dl:not(.beread-export-frontmatter) dt:first-child {
  border-top: 0;
  padding-top: 2px;
}
.beread-prose dl:not(.beread-export-frontmatter) dd,
.beread-markdown-body dl:not(.beread-export-frontmatter) dd {
  grid-column: 2;
  margin: 0;
  padding: 4px 0 10px;
  font-size: 14px;
  line-height: 1.65;
  color: ${p.muted};
}
.beread-prose dl:not(.beread-export-frontmatter) dt + dd,
.beread-markdown-body dl:not(.beread-export-frontmatter) dt + dd {
  padding-top: 10px;
  border-top: 0.5px solid ${p.borderSubtle};
}
.beread-prose dl:not(.beread-export-frontmatter) dt:first-child + dd,
.beread-markdown-body dl:not(.beread-export-frontmatter) dt:first-child + dd {
  border-top: 0;
  padding-top: 2px;
}
@media (max-width: 640px) {
  .beread-prose dl:not(.beread-export-frontmatter),
  .beread-markdown-body dl:not(.beread-export-frontmatter) {
    grid-template-columns: 1fr;
    column-gap: 0;
  }
  .beread-prose dl:not(.beread-export-frontmatter) dt,
  .beread-markdown-body dl:not(.beread-export-frontmatter) dt,
  .beread-prose dl:not(.beread-export-frontmatter) dd,
  .beread-markdown-body dl:not(.beread-export-frontmatter) dd {
    grid-column: 1;
  }
  .beread-prose dl:not(.beread-export-frontmatter) dt + dd,
  .beread-markdown-body dl:not(.beread-export-frontmatter) dt + dd {
    border-top: 0;
    padding-top: 2px;
  }
}
.beread-prose abbr[title],
.beread-prose .beread-abbr[data-tooltip],
.beread-markdown-body abbr[title],
.beread-markdown-body .beread-abbr[data-tooltip] {
  position: relative;
  text-decoration: none;
  border-bottom: 1.5px dotted ${p.accent};
  padding-bottom: 0.5px;
  cursor: help;
}
.beread-prose abbr[title]::after,
.beread-prose .beread-abbr[data-tooltip]::after,
.beread-markdown-body abbr[title]::after,
.beread-markdown-body .beread-abbr[data-tooltip]::after {
  content: attr(title);
  position: absolute;
  left: 50%;
  bottom: calc(100% + 7px);
  transform: translateX(-50%) translateY(4px);
  width: max-content;
  max-width: 280px;
  padding: 7px 11px;
  border-radius: 9px;
  background-color: ${p.bgPopover};
  backdrop-filter: blur(22px) saturate(1.25);
  -webkit-backdrop-filter: blur(22px) saturate(1.25);
  box-shadow: inset 0 0 0 1px ${p.rimFloating}, ${p.shadowPopover};
  color: ${p.text};
  font-family: var(--beread-font-sans);
  font-size: 12px;
  font-weight: 450;
  line-height: 1.48;
  white-space: normal;
  text-align: left;
  opacity: 0;
  pointer-events: none;
  z-index: 40;
  transition: opacity 120ms ease, transform 120ms ease;
}
.beread-prose .beread-abbr[data-tooltip]::after,
.beread-markdown-body .beread-abbr[data-tooltip]::after {
  content: attr(data-tooltip);
}
.beread-prose abbr[title]:hover::after,
.beread-prose abbr[title]:focus-visible::after,
.beread-prose .beread-abbr[data-tooltip]:hover::after,
.beread-prose .beread-abbr[data-tooltip]:focus-visible::after,
.beread-markdown-body abbr[title]:hover::after,
.beread-markdown-body abbr[title]:focus-visible::after,
.beread-markdown-body .beread-abbr[data-tooltip]:hover::after,
.beread-markdown-body .beread-abbr[data-tooltip]:focus-visible::after {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}
/* E5: Diff Code Block Tracks */
.beread-prose .beread-diff-block,
.beread-prose .beread-code-block.is-diff {
  margin: 20px 0;
  border: 1px solid ${p.preBorder};
  border-radius: 12px;
  background-color: ${p.preBg};
  overflow: hidden;
}
.beread-prose .beread-diff-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid ${p.rimSubtle};
  background-color: color-mix(in srgb, ${p.bgWindow} 60%, transparent);
  font-family: var(--beread-font-mono);
  font-size: 11.5px;
  line-height: 1.4;
}
.beread-prose .beread-diff-file { font-weight: 600; color: ${p.text}; }
.beread-prose .beread-diff-stats {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--beread-font-mono);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.beread-prose .beread-diff-stat-add,
.beread-prose .beread-diff-stat.is-add { color: ${p.diffAddInk}; }
.beread-prose .beread-diff-stat-del,
.beread-prose .beread-diff-stat.is-del { color: ${p.diffDelInk}; }
.beread-prose .beread-diff-block > pre,
.beread-prose .beread-code-block.is-diff > pre {
  margin: 0;
  padding: 8px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  overflow-x: auto;
  font-family: var(--beread-font-mono);
  font-size: 13px;
  line-height: 22px;
}
.beread-prose .beread-diff-block > pre > code,
.beread-prose .beread-code-block.is-diff > pre > code {
  display: flex;
  flex-direction: column;
  min-width: max-content;
  padding: 0;
  border: 0;
  background: transparent;
}
.beread-prose .beread-diff-line {
  display: block;
  padding: 0 14px;
  white-space: pre;
  color: ${p.preColor};
}
.beread-prose .beread-diff-line.is-add {
  background-color: ${p.diffAddBg};
  box-shadow: inset 3px 0 0 ${p.diffAddBar};
  color: ${p.diffAddInk};
}
.beread-prose .beread-diff-line.is-del {
  background-color: ${p.diffDelBg};
  box-shadow: inset 3px 0 0 ${p.diffDelBar};
  color: ${p.diffDelInk};
}
.beread-prose .beread-diff-line.is-hunk {
  background-color: ${p.diffHunkBg};
  box-shadow: inset 3px 0 0 ${p.accent};
  color: ${p.diffHunkInk};
  font-size: 11.5px;
}
.beread-prose .beread-diff-line.is-meta { color: ${p.faint}; font-style: italic; }
.beread-prose .beread-diff-line.is-ctx { color: ${p.preColor}; }
/* E6: Obsidian Comments */
.beread-prose .beread-obs-comment,
.beread-obs-comment {
  display: none !important;
}
/* E7: Dataview Semantic Card & Inline Fields */
.beread-prose .beread-dataview-card {
  margin: 20px 0;
  border-radius: 12px;
  background-color: ${p.bgCard};
  box-shadow: inset 0 0 0 1px ${p.rimSubtle};
  overflow: hidden;
}
.beread-prose .beread-dv-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 13px;
  border-bottom: 1px solid ${p.rimSubtle};
  background-color: color-mix(in srgb, ${p.bgWindow} 60%, transparent);
  font-size: 12.5px;
  line-height: 1.4;
}
.beread-prose .beread-dv-badge {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 6.5px;
  border-radius: 5px;
  background-color: ${p.statusPurpleSoft};
  color: ${p.statusPurple};
  font-family: var(--beread-font-mono);
  font-size: 10.5px;
  font-weight: 660;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.beread-prose .beread-dv-meta,
.beread-prose .beread-dv-title { font-size: 11.5px; color: ${p.faint}; }
.beread-prose .beread-dv-meta { margin-left: auto; }
.beread-prose .beread-dv-js-code { margin: 0; padding: 0; border: 0; background: transparent; font-family: var(--beread-font-mono); font-size: 12.5px; }
.beread-prose .beread-dv-query {
  margin: 0;
  padding: 11px 14px;
  overflow-x: auto;
  font-family: var(--beread-font-mono);
  font-size: 12.5px;
  line-height: 1.7;
  color: ${p.preColor};
}
.beread-prose .beread-dv-clause { display: flex; align-items: baseline; gap: 10px; }
.beread-prose .beread-dv-kw { min-width: 54px; color: ${p.dvKw}; font-weight: 660; flex-shrink: 0; }
.beread-prose .beread-dv-expr { color: ${p.preColor}; word-break: break-word; }
.beread-prose .beread-inline-field {
  display: inline-flex;
  align-items: center;
  height: 22px;
  margin: 0 2px;
  border-radius: 6px;
  overflow: hidden;
  border: 0.5px solid ${p.rimFloating};
  background-color: ${p.bgTray};
  font-size: 12px;
  line-height: 1;
  vertical-align: 0.04em;
}
.beread-prose .beread-inline-field-key {
  height: 100%;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  background-color: ${p.bgControlFill};
  border-right: 0.5px solid ${p.rimSubtle};
  color: ${p.muted};
  font-weight: 560;
  white-space: nowrap;
}
.beread-prose .beread-inline-field-val {
  height: 100%;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  color: ${p.text};
  font-weight: 520;
  white-space: nowrap;
}
.beread-export-html-block { margin: 20px 0; }
${hljsColors}
@media print {
  html, body { background: #ffffff !important; color: #111111 !important; }
  .beread-export-page { max-width: none; padding: 0; }
  .beread-prose { color: #111111; font-size: 11pt; line-height: 1.6; }
  .beread-prose h1, .beread-prose h2, .beread-prose h3,
  .beread-prose h4, .beread-prose h5, .beread-prose h6 { break-after: avoid; page-break-after: avoid; }
  .beread-prose pre, .beread-prose .beread-code-block, .beread-prose blockquote,
  .beread-prose table, .beread-prose figure, .beread-export-html-block {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .beread-prose .beread-table-frame,
  .beread-prose .beread-table-wrap {
    width: 100% !important;
    max-width: 100% !important;
    overflow: visible !important;
  }
  .beread-prose .beread-table-xbar {
    display: none !important;
  }
  .beread-prose .beread-table-wrap > table,
  .beread-prose table[data-smart-cols='true'] {
    width: 100% !important;
    table-layout: auto !important;
  }
  .beread-prose th,
  .beread-prose td {
    min-width: 0 !important;
  }
  .beread-prose blockquote:not(.beread-callout):not([data-callout])::before,
  .beread-prose blockquote[data-callout]::before,
  .beread-prose hr::before,
  .beread-prose mark,
  .beread-prose .beread-mark,
  .beread-prose .beread-diff-line {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .beread-prose pre { white-space: pre-wrap; word-break: break-word; }
  .beread-prose a { color: inherit; }
}`;
}

const ASSET_READ_CONCURRENCY = 6;
const EXPORT_ASSET_MARKER_RE = /asset:\/\/beread-export-asset-\d+\//g;
const CLIP_ASSET_MARKER_RE = /asset:\/\/beread-clip-asset-\d+\//g;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await mapper(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

const EXPORT_SHADOW_BASE_CSS = `:host {
  display: block;
  color: var(--beread-doc-text, #1f2225);
  font-family: var(--beread-font-sans, sans-serif);
  font-size: var(--beread-doc-font-size, 15px);
  line-height: 1.6;
}
:where(.beread-html-root) { box-sizing: border-box; color: inherit; font-family: inherit; }
:where(.beread-html-root:has(table)) { max-width: 100%; overflow-x: auto; }
@media print { :where(.beread-html-root:has(table)) { overflow: visible; } }
:where(.beread-html-root) :where(*, *::before, *::after) { box-sizing: border-box; }
:where(.beread-html-root) :where(a) { color: var(--beread-doc-link, var(--beread-accent-primary, #3a85f7)); }
:where(.beread-html-root) :where(img, svg) { max-width: 100%; height: auto; }
:where(.beread-html-root) :where(table) {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  background-color: var(--beread-bg-card, rgba(15, 23, 42, 0.03));
  border: 0;
  box-shadow: inset 0 0 0 1px var(--beread-rim-subtle, rgba(68, 82, 97, 0.08));
  border-radius: var(--beread-radius-md, 12px);
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}
:where(.beread-html-root) :where(table[data-smart-cols='true']) {
  table-layout: fixed;
  width: max-content;
  min-width: 100%;
}
:where(.beread-html-root) :where(th, td) {
  padding: 8px 11px;
  border: none;
  border-bottom: 0.5px solid var(--beread-border-subtle, rgba(0, 0, 0, 0.06));
  text-align: left;
  vertical-align: top;
  word-break: normal;
  overflow-wrap: break-word;
}
:where(.beread-html-root) :where(th) {
  background-color: transparent;
  border-bottom: 1px solid var(--beread-border-default, rgba(0, 0, 0, 0.09));
  font-weight: 600;
}
:where(.beread-html-root) :where(th code, td code, th a, td a) {
  overflow-wrap: anywhere;
}
:where(.beread-html-root) :where(tbody tr:last-child > td, tbody tr:last-child > th, table > tr:last-child > td, table > tr:last-child > th) {
  border-bottom: none;
}
:where(.beread-html-root) :where(tbody tr:hover td) {
  background-color: var(--beread-doc-table-row-hover, rgba(15, 23, 42, 0.018));
}
:where(.beread-html-root) :where(code) {
  font-family: var(--beread-font-mono, 'SF Mono', Menlo, monospace);
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout])) {
  position: relative;
  margin: 20px 0;
  padding: 4px 4px 4px var(--beread-doc-quote-indent, 34px);
  border-left: 0;
  color: var(--beread-doc-quote-color, var(--beread-text-quote, #4a4d52));
  line-height: var(--beread-reading-line-height, 1.65);
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]))::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 3px;
  width: 19px;
  height: 15px;
  background-color: var(--beread-quote-glyph, rgba(31, 34, 37, 0.22));
  -webkit-mask-image: ${QUOTE_MARK_MASK_URI};
  mask-image: ${QUOTE_MARK_MASK_URI};
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-size: contain;
  mask-size: contain;
  pointer-events: none;
  user-select: none;
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]) > p) {
  margin-top: 0;
  margin-bottom: var(--beread-doc-p-gap, 18px);
}
:where(.beread-html-root) :where(blockquote:not(.beread-callout):not([data-callout]) > :last-child) {
  margin-bottom: 0;
}
:where(.beread-html-root) :where(blockquote blockquote:not(.beread-callout):not([data-callout])) {
  margin: 12px 0 4px;
  padding: 2px 0 2px 26px;
}
:where(.beread-html-root) :where(blockquote blockquote:not(.beread-callout):not([data-callout]))::before {
  left: 3px;
  top: 5px;
  width: 14px;
  height: 11px;
  opacity: 0.62;
}
:where(.beread-html-root) :where(hr) {
  position: relative;
  display: block;
  width: 100%;
  height: 14px;
  margin: 28px 0;
  border: 0;
  background: transparent;
  overflow: visible;
}
:where(.beread-html-root) :where(hr)::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 3.5px;
  height: 3.5px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background-color: var(--beread-doc-hr-color, var(--beread-hr-dot-color, rgba(31, 34, 37, 0.28)));
  box-shadow: -14px 0 0 var(--beread-doc-hr-color, var(--beread-hr-dot-color, rgba(31, 34, 37, 0.28))), 14px 0 0 var(--beread-doc-hr-color, var(--beread-hr-dot-color, rgba(31, 34, 37, 0.28)));
  pointer-events: none;
}
:where(.beread-html-root) :where(mark) {
  background-color: var(--beread-mark-bg, rgba(58, 133, 247, 0.12));
  box-shadow: inset 0 -1.5px 0 var(--beread-mark-rim, rgba(58, 133, 247, 0.34));
  color: var(--beread-mark-text, inherit);
  padding: 0.06em 0.3em;
  border-radius: 4px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}`;

let katexExportCssPromise: Promise<string> | null = null;

function loadKatexExportCss(): Promise<string> {
  if (!katexExportCssPromise) {
    katexExportCssPromise = import('katex/dist/katex.min.css?raw')
      .then((mod) => {
        const css = (mod as { default?: string }).default ?? '';
        return typeof css === 'string' ? css : '';
      })
      .catch(() => '');
  }
  return katexExportCssPromise;
}

async function hydrateExportProseRichMedia(
  proseHtml: string,
  colorMode: 'light' | 'dark'
): Promise<{ html: string; usedKatex: boolean }> {
  const hasMath = proseHtml.includes('beread-math-pending');
  const hasMermaid = proseHtml.includes('beread-mermaid-pending');
  if (!hasMath && !hasMermaid) {
    return { html: proseHtml, usedKatex: false };
  }

  let usedKatex = false;

  if (typeof document !== 'undefined') {
    const container = document.createElement('div');
    container.innerHTML = proseHtml;

    if (hasMath) {
      const mathNodes = Array.from(
        container.querySelectorAll<HTMLElement>(
          '.beread-math-pending[data-math-src]'
        )
      );
      for (const el of mathNodes) {
        const src = el.getAttribute('data-math-src') ?? '';
        const displayAttr = el.getAttribute('data-math-display');
        const displayMode =
          displayAttr === 'true' ||
          displayAttr === '1' ||
          el.classList.contains('beread-math-block');
        const result = await renderKatexToHtml(src, displayMode);
        if (!result.error && result.html) {
          el.innerHTML = result.html;
          el.classList.remove('beread-math-pending');
          el.classList.add('beread-math-rendered');
          usedKatex = true;
        }
      }
    }

    if (hasMermaid) {
      const mermaidNodes = Array.from(
        container.querySelectorAll<HTMLElement>(
          '.beread-mermaid-pending[data-mermaid-src]'
        )
      );
      for (const el of mermaidNodes) {
        const rawAttr = el.getAttribute('data-mermaid-src') ?? '';
        let src = rawAttr;
        try {
          src = decodeURIComponent(rawAttr);
        } catch {
          src = rawAttr;
        }
        if (!src) {
          src =
            el.querySelector('pre.beread-mermaid-fallback code')?.textContent ??
            '';
        }
        if (!src) continue;
        const result = await renderMermaidToSvg(src, colorMode);
        if (!result.error && result.svg) {
          el.innerHTML = result.svg;
          el.classList.remove('beread-mermaid-pending');
          el.classList.add('beread-mermaid-rendered');
          el.setAttribute('data-mermaid-theme', colorMode);
        }
      }
    }

    return { html: container.innerHTML, usedKatex };
  }

  return { html: proseHtml, usedKatex };
}

function rewriteHtmlBlockImgSrcsWithResolver(
  html: string,
  resolveAssetUrl?: (rawSrc: string) => string
): string {
  if (!resolveAssetUrl || !/<img\b/i.test(html)) {
    return html;
  }
  return html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, rawSrc: string) => {
      if (!isLocalAssetSrc(rawSrc)) {
        return full;
      }
      const resolved = resolveAssetUrl(rawSrc);
      if (!resolved) {
        return full;
      }
      return `${prefix}${quote}${escapeHtml(resolved)}${quote}`;
    }
  );
}

interface HydrateExportEmbedsOptions {
  hostFilePath: string;
  hostMarkdown: string;
  vaultPath: string;
  tree?: TreeNode[];
  readNoteContent?: (absPath: string) => Promise<string | null>;
  makeAssetResolver: (baseFilePath: string) => ((rawSrc: string) => string) | undefined;
  makeWikilinkAssetResolver: (
    baseFilePath: string
  ) => ((rawTarget: string) => string) | undefined;
}

async function hydrateExportEmbedCards(
  proseHtml: string,
  opts: HydrateExportEmbedsOptions
): Promise<string> {
  if (
    !proseHtml ||
    !proseHtml.includes('beread-embed-card') ||
    typeof document === 'undefined'
  ) {
    return proseHtml;
  }

  const container = document.createElement('div');
  container.innerHTML = proseHtml;
  const cards = Array.from(
    container.querySelectorAll<HTMLElement>('.beread-embed-card')
  );
  if (cards.length === 0) {
    return proseHtml;
  }

  const noteCache = new Map<string, Promise<string | null>>();
  const loadNote = (targetPath: string): Promise<string | null> => {
    if (opts.hostFilePath && targetPath === opts.hostFilePath) {
      return Promise.resolve(opts.hostMarkdown);
    }
    if (!opts.readNoteContent) {
      return Promise.resolve(null);
    }
    let pending = noteCache.get(targetPath);
    if (!pending) {
      pending = opts.readNoteContent(targetPath).catch(() => null);
      noteCache.set(targetPath, pending);
    }
    return pending;
  };

  const hasTree = Boolean(opts.tree && opts.tree.length > 0);

  for (let i = 0; i < cards.length; i++) {
    const cardEl = cards[i];
    if (cardEl.parentElement?.closest('.beread-embed-card')) {
      continue;
    }

    // Exported HTML/PDF and rich clipboard payloads must not leave dead UI buttons.
    for (const btn of Array.from(
      cardEl.querySelectorAll('.beread-embed-open-btn')
    )) {
      btn.remove();
    }

    const bodyEl = cardEl.querySelector<HTMLElement>('.beread-embed-body');
    if (!bodyEl) continue;

    const target = (cardEl.getAttribute('data-embed-target') ?? '').trim();
    const heading = (cardEl.getAttribute('data-embed-heading') ?? '').trim();

    if (!hasTree && !opts.readNoteContent) {
      if (!bodyEl.textContent?.trim() && bodyEl.children.length === 0) {
        bodyEl.remove();
      }
      continue;
    }

    const resolved = hasTree
      ? resolveWikilinkTarget(
          target,
          heading,
          opts.tree!,
          opts.hostFilePath,
          opts.vaultPath
        )
      : target
        ? {
            exists: true,
            path: resolveRelativeMarkdownLink(
              target.endsWith('.md') ? target : `${target}.md`,
              opts.hostFilePath,
              opts.vaultPath
            ),
            headingSlug: '',
            suggestedCreateRelPath: '',
          }
        : {
            exists: Boolean(opts.hostFilePath),
            path: opts.hostFilePath || null,
            headingSlug: '',
            suggestedCreateRelPath: '',
          };

    if (!resolved.exists || !resolved.path) {
      cardEl.classList.add('is-missing');
      const missingEl = document.createElement('div');
      missingEl.className = 'beread-embed-missing';
      missingEl.textContent = target
        ? `未找到笔记「${target}」`
        : '未找到目标笔记';
      bodyEl.replaceChildren(missingEl);
      continue;
    }

    if (
      !opts.readNoteContent &&
      (!opts.hostFilePath || resolved.path !== opts.hostFilePath)
    ) {
      if (!bodyEl.textContent?.trim() && bodyEl.children.length === 0) {
        bodyEl.remove();
      }
      continue;
    }

    const rawNote = await loadNote(resolved.path);
    if (rawNote === null) {
      cardEl.classList.add('is-missing');
      const missingEl = document.createElement('div');
      missingEl.className = 'beread-embed-missing';
      missingEl.textContent = target
        ? `未找到笔记「${target}」`
        : '无法读取目标笔记';
      bodyEl.replaceChildren(missingEl);
      continue;
    }

    const stripped = stripLeadingFrontmatter(rawNote);
    let sectionMd = stripped;
    if (heading) {
      const sliced = sliceEmbedHeadingSection(stripped, heading);
      if (sliced === null) {
        cardEl.classList.add('is-missing');
        const missingEl = document.createElement('div');
        missingEl.className = 'beread-embed-missing';
        missingEl.textContent = `未找到章节「#${heading}」`;
        bodyEl.replaceChildren(missingEl);
        continue;
      }
      sectionMd = sliced;
    }

    const flattened = flattenNestedNoteEmbeds(sectionMd);
    if (!flattened.trim()) {
      cardEl.classList.remove('is-missing');
      bodyEl.innerHTML = '';
      continue;
    }

    const targetPath = resolved.path;
    const isEmbedNoteResolved = hasTree
      ? (rawTarget: string): boolean => {
          const t = rawTarget.trim();
          if (!t) return true;
          return resolveWikilinkTarget(
            t,
            '',
            opts.tree!,
            targetPath,
            opts.vaultPath
          ).exists;
        }
      : undefined;

    cardEl.classList.remove('is-missing');
    bodyEl.innerHTML = renderMarkdownProse(flattened, {
      stripFrontmatter: true,
      resolveAssetUrl: opts.makeAssetResolver(targetPath),
      resolveWikilinkAsset: opts.makeWikilinkAssetResolver(targetPath),
      isNoteResolved: isEmbedNoteResolved,
    });
  }

  return container.innerHTML;
}

/**
 * Builds a self-contained standalone HTML document reproducing BeRead's theme,
 * typography, sanitized embedded HTML blocks, rendered KaTeX/Mermaid, and
 * inlined local vault images.
 */
export async function buildStandaloneHtmlDocument(
  opts: BuildStandaloneHtmlOptions
): Promise<string> {
  const {
    title,
    markdown,
    filePath,
    vaultPath,
    colorMode,
    readBinaryBase64,
    readNoteContent,
    tree,
  } = opts;

  const collectedAssets = new Map<
    string,
    { marker: string; rawSrc: string; absPath: string | null; mime: string }
  >();
  let assetCounter = 0;

  const registerLocalAssetForBase = (
    rawSrc: string,
    baseFilePath = filePath
  ): string => {
    const trimmed = rawSrc.trim();
    if (!isLocalAssetSrc(trimmed)) {
      return rawSrc;
    }
    const absPath = resolveRelativeMarkdownLink(trimmed, baseFilePath, vaultPath);
    const dedupKey = absPath ?? `${baseFilePath}\0${trimmed}`;
    const existing = collectedAssets.get(dedupKey);
    if (existing) {
      return existing.marker;
    }
    const marker = `asset://beread-export-asset-${assetCounter++}/`;
    collectedAssets.set(dedupKey, {
      marker,
      rawSrc: trimmed,
      absPath,
      mime: guessImageMime(absPath ?? trimmed),
    });
    return marker;
  };

  const registerLocalAsset = (rawSrc: string): string =>
    registerLocalAssetForBase(rawSrc, filePath);

  const makeWikilinkAssetResolver =
    (baseFilePath: string) =>
    (rawTarget: string): string => {
      if (tree && tree.length > 0) {
        const resolved = resolveWikilinkTarget(
          rawTarget,
          '',
          tree,
          baseFilePath,
          vaultPath
        );
        if (resolved.exists && resolved.path) {
          return registerLocalAssetForBase(resolved.path, baseFilePath);
        }
      }
      return registerLocalAssetForBase(rawTarget, baseFilePath);
    };

  const resolveWikilinkAsset = makeWikilinkAssetResolver(filePath);
  const isHostNoteResolved =
    tree && tree.length > 0
      ? (rawTarget: string): boolean => {
          const trimmed = rawTarget.trim();
          if (!trimmed) return true;
          return resolveWikilinkTarget(
            trimmed,
            '',
            tree,
            filePath,
            vaultPath
          ).exists;
        }
      : undefined;

  const segments = segmentMarkdownDocument(markdown);
  const fmMeta = extractFrontmatterMeta(markdown);
  const docReferences = extractMarkdownReferences(markdown, {
    stripFrontmatter: true,
  });
  const docHeadingSlugger = createHeadingSlugger();
  const bodyParts: string[] = [];
  let usedKatex = false;

  for (const segment of segments) {
    if (isFrontmatterSegment(segment)) {
      const summary = parseFrontmatterSummary(segment.content);
      if (summary.entries.length > 0) {
        const rows = summary.entries
          .map(
            (entry) =>
              `<dt>${escapeHtml(entry.key)}</dt><dd>${escapeHtml(entry.value)}</dd>`
          )
          .join('');
        bodyParts.push(`<dl class="beread-export-frontmatter">${rows}</dl>`);
      }
      continue;
    }

    if (segment.kind === 'markdown') {
      const rendered = renderMarkdownProse(segment.content, {
        stripFrontmatter: false,
        resolveAssetUrl: registerLocalAsset,
        resolveWikilinkAsset,
        isNoteResolved: isHostNoteResolved,
        initialReferences: docReferences,
        headingSlugger: docHeadingSlugger,
      });
      if (rendered) {
        const withEmbeds = await hydrateExportEmbedCards(rendered, {
          hostFilePath: filePath,
          hostMarkdown: markdown,
          vaultPath,
          tree,
          readNoteContent,
          makeAssetResolver: (base) => (src) =>
            registerLocalAssetForBase(src, base),
          makeWikilinkAssetResolver,
        });
        const hydrated = await hydrateExportProseRichMedia(withEmbeds, colorMode);
        if (hydrated.usedKatex) {
          usedKatex = true;
        }
        bodyParts.push(hydrated.html);
      }
      continue;
    }

    // Embedded HTML block segment: sanitize via DOMPurify (preserving <style> and SVG/layout tags)
    // and isolate styles inside a declarative Shadow DOM container.
    const sanitized = sanitizeExportHtmlBlock(segment.slice.rawHtml);
    const withMarkers = rewriteHtmlBlockImgSrcsWithResolver(
      sanitized,
      registerLocalAsset
    );
    bodyParts.push(
      `<div class="beread-export-html-block"><template shadowrootmode="open"><style>${EXPORT_SHADOW_BASE_CSS}</style><div class="beread-html-root">${withMarkers}</div></template></div>`
    );
  }

  let bodyHtml = bodyParts.join('\n');

  if (collectedAssets.size > 0) {
    const entries = Array.from(collectedAssets.values());
    const resolvedUrls = await mapWithConcurrency(
      entries,
      ASSET_READ_CONCURRENCY,
      async (entry) => {
        if (readBinaryBase64 && entry.absPath) {
          try {
            const b64 = await readBinaryBase64(entry.absPath);
            if (b64 && b64.length > 0) {
              return {
                marker: entry.marker,
                url: `data:${entry.mime};base64,${b64}`,
              };
            }
          } catch {
            // Fall back to original relative path if image cannot be read.
          }
        }
        return { marker: entry.marker, url: entry.rawSrc };
      }
    );

    const replacementByMarker = new Map<string, string>();
    for (const item of resolvedUrls) {
      replacementByMarker.set(item.marker, escapeHtml(item.url));
    }

    bodyHtml = bodyHtml.replace(
      EXPORT_ASSET_MARKER_RE,
      (match) => replacementByMarker.get(match) ?? match
    );
  }

  const docTitle = title.trim() || fmMeta.title || 'Untitled';
  const css = buildExportStylesheet(colorMode);
  const katexCss = usedKatex ? await loadKatexExportCss() : '';
  const katexStyleTag = katexCss
    ? `  <style data-beread-katex>\n${katexCss}\n  </style>`
    : '';

  return [
    '<!doctype html>',
    `<html lang="zh-CN" data-color-mode="${escapeHtml(colorMode)}">`,
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="generator" content="BeRead">',
    `  <title>${escapeHtml(docTitle)}</title>`,
    `  <style>\n${css}\n  </style>`,
    ...(katexStyleTag ? [katexStyleTag] : []),
    '</head>',
    '<body>',
    '  <main class="beread-export-page">',
    '    <article class="beread-prose">',
    bodyHtml,
    '    </article>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

const CALLOUT_ACCENT_COLORS: Record<string, { border: string; bg: string }> = {
  note: { border: '#3a85f7', bg: '#f0f6ff' },
  info: { border: '#0284c7', bg: '#f0f9ff' },
  todo: { border: '#0284c7', bg: '#f0f9ff' },
  abstract: { border: '#0891b2', bg: '#ecfeff' },
  summary: { border: '#0891b2', bg: '#ecfeff' },
  tip: { border: '#10a893', bg: '#f0fdfa' },
  success: { border: '#008658', bg: '#ecfdf5' },
  check: { border: '#008658', bg: '#ecfdf5' },
  question: { border: '#ca8a04', bg: '#fefce8' },
  help: { border: '#ca8a04', bg: '#fefce8' },
  warning: { border: '#d97c00', bg: '#fffbeb' },
  important: { border: '#7c5cff', bg: '#f5f3ff' },
  caution: { border: '#e7000b', bg: '#fef2f2' },
  failure: { border: '#e7000b', bg: '#fef2f2' },
  danger: { border: '#e7000b', bg: '#fef2f2' },
  error: { border: '#e7000b', bg: '#fef2f2' },
  bug: { border: '#e7000b', bg: '#fef2f2' },
  example: { border: '#6366f1', bg: '#eef2ff' },
  quote: { border: '#64748b', bg: '#f8fafc' },
};

function capitalizeWord(word: string): string {
  if (!word) return 'Note';
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

export function applyRichClipboardProseStyles(rendered: string): string {
  if (!rendered || typeof document === 'undefined') {
    return rendered;
  }

  const container = document.createElement('div');
  container.innerHTML = rendered;

  // Single pre-order DOM traversal: strip internal line-mapping attributes,
  // remove decorative bullets, unwrap code/table wrappers, apply inline styles,
  // convert callouts, and replace non-external wikilinks.
  const elements = container.querySelectorAll('*');
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];

    if (el.hasAttribute('data-bk-start')) {
      el.removeAttribute('data-bk-start');
    }
    if (el.hasAttribute('data-bk-end')) {
      el.removeAttribute('data-bk-end');
    }

    if (el.classList.length > 0) {
      if (
        el.classList.contains('beread-li-bullet') ||
        el.classList.contains('beread-obs-comment') ||
        el.classList.contains('beread-table-xbar') ||
        el.classList.contains('beread-embed-open-btn')
      ) {
        el.remove();
        continue;
      }

      if (el.classList.contains('beread-embed-card')) {
        const isMissing = el.classList.contains('is-missing');
        el.setAttribute(
          'style',
          isMissing
            ? 'border: 1px dashed #cf222e; border-radius: 8px; padding: 10px 14px; margin: 12px 0; background: #fff5f5;'
            : 'border: 1px solid #d0d7de; border-left: 3px solid #3a85f7; border-radius: 8px; padding: 10px 14px; margin: 12px 0; background: #f8fafc;'
        );
      } else if (el.classList.contains('beread-embed-header')) {
        const bodySibling = el.parentElement?.querySelector('.beread-embed-body');
        const hasBody = Boolean(
          bodySibling &&
            (bodySibling.textContent?.trim() || bodySibling.children.length > 0)
        );
        el.setAttribute(
          'style',
          hasBody
            ? 'font-weight: 600; font-size: 0.92em; color: #1f2328; margin-bottom: 6px;'
            : 'font-weight: 600; font-size: 0.92em; color: #1f2328;'
        );
      } else if (
        el.classList.contains('beread-embed-heading') ||
        el.classList.contains('beread-embed-section')
      ) {
        el.setAttribute(
          'style',
          'font-family: monospace; font-size: 0.9em; color: #57606a; margin-left: 6px; font-weight: 400;'
        );
      } else if (el.classList.contains('beread-embed-body')) {
        if (!el.textContent?.trim() && el.children.length === 0) {
          el.remove();
          continue;
        }
      } else if (el.classList.contains('beread-embed-missing')) {
        el.setAttribute('style', 'color: #cf222e; font-size: 0.92em;');
      }

      if (el.classList.contains('beread-code-block')) {
        const pre = el.querySelector('pre');
        if (pre) {
          el.replaceWith(pre);
        } else {
          el.remove();
        }
        continue;
      }

      if (
        el.classList.contains('beread-table-frame') ||
        el.classList.contains('beread-table-wrap')
      ) {
        const table = el.querySelector('table');
        if (table) {
          for (const colgroup of Array.from(table.querySelectorAll('colgroup'))) {
            colgroup.remove();
          }
          el.replaceWith(table);
          continue;
        }
      }
    }

    switch (el.tagName) {
      case 'PRE':
        el.setAttribute(
          'style',
          'background: #f6f8fa; padding: 12px; border-radius: 6px; font-family: monospace; overflow-x: auto; line-height: 1.5;'
        );
        break;

      case 'CODE':
        if (!el.closest('pre')) {
          el.setAttribute(
            'style',
            'background: #f3f4f6; padding: 2px 4px; border-radius: 3px; font-family: monospace; font-size: 0.9em;'
          );
        }
        break;

      case 'TABLE':
        el.setAttribute(
          'style',
          'border-collapse: collapse; border: 1px solid #d0d7de; width: 100%; margin: 12px 0;'
        );
        break;

      case 'TH': {
        const align = el.classList.contains('beread-align-center')
          ? 'center'
          : el.classList.contains('beread-align-right')
            ? 'right'
            : 'left';
        el.setAttribute(
          'style',
          `border: 1px solid #d0d7de; padding: 6px 10px; background: #f6f8fa; font-weight: 600; text-align: ${align};`
        );
        break;
      }

      case 'TD': {
        const align = el.classList.contains('beread-align-center')
          ? 'center'
          : el.classList.contains('beread-align-right')
            ? 'right'
            : 'left';
        el.setAttribute(
          'style',
          `border: 1px solid #d0d7de; padding: 6px 10px; text-align: ${align};`
        );
        break;
      }

      case 'BLOCKQUOTE': {
        const calloutKind = el.getAttribute('data-callout');
        if (calloutKind) {
          const palette =
            CALLOUT_ACCENT_COLORS[calloutKind.toLowerCase()] ??
            CALLOUT_ACCENT_COLORS.note;
          const labelTag = capitalizeWord(calloutKind);
          let titleEl: Element | null = null;
          for (
            let child = el.firstElementChild;
            child;
            child = child.nextElementSibling
          ) {
            if (child.classList.contains('beread-callout-title')) {
              titleEl = child;
              break;
            }
          }
          const customTitle = titleEl?.textContent?.trim() ?? '';
          const headingText =
            customTitle && customTitle.toLowerCase() !== labelTag.toLowerCase()
              ? `[${labelTag}] ${customTitle}`
              : `[${labelTag}]`;

          const titleP = document.createElement('p');
          const strong = document.createElement('strong');
          strong.textContent = headingText;
          titleP.appendChild(strong);

          if (titleEl) {
            titleEl.replaceWith(titleP);
          } else {
            el.prepend(titleP);
          }

          el.setAttribute(
            'style',
            `border-left: 3px solid ${palette.border}; background: ${palette.bg}; padding: 8px 12px; margin: 12px 0;`
          );
          el.removeAttribute('data-callout');
          el.removeAttribute('data-callout-foldable');
          el.removeAttribute('data-callout-collapsed');
          el.removeAttribute('class');
        } else {
          el.setAttribute(
            'style',
            'padding: 4px 4px 4px 28px; margin: 12px 0; color: #4a4d52; line-height: 1.65;'
          );
        }
        break;
      }

      case 'A':
        if (el.classList.contains('beread-wikilink')) {
          const href = el.getAttribute('href') ?? '';
          if (!/^https?:\/\//i.test(href)) {
            const strong = document.createElement('strong');
            strong.textContent = el.textContent ?? '';
            el.replaceWith(strong);
          }
        }
        break;

      default:
        break;
    }
  }

  return container.innerHTML;
}

/**
 * Builds rich HTML and plain-text clipboard payloads optimized for pasting into
 * Feishu Docs (飞书云文档) and Notion (which strip external stylesheets).
 * Segments embedded HTML blocks / `html render` fences separately so their
 * inline styles are preserved instead of stripped by prose DOMPurify.
 */
export function buildRichClipboardPayload(
  markdown: string,
  opts?: {
    resolveAssetUrl?: (rawSrc: string) => string;
    resolveWikilinkAsset?: (rawTarget: string) => string;
  }
): { html: string; plainText: string } {
  const plainText = markdown.trim();
  if (!plainText) {
    return { html: '', plainText };
  }

  const segments = segmentMarkdownDocument(markdown);
  const docReferences = extractMarkdownReferences(markdown, {
    stripFrontmatter: true,
  });
  const docHeadingSlugger = createHeadingSlugger();
  const htmlParts: string[] = [];

  for (const segment of segments) {
    if (isFrontmatterSegment(segment)) {
      continue;
    }

    if (segment.kind === 'markdown') {
      const rendered = renderMarkdownProse(segment.content, {
        stripFrontmatter: false,
        resolveAssetUrl: opts?.resolveAssetUrl,
        resolveWikilinkAsset: opts?.resolveWikilinkAsset,
        initialReferences: docReferences,
        headingSlugger: docHeadingSlugger,
      });
      if (rendered) {
        htmlParts.push(applyRichClipboardProseStyles(rendered));
      }
      continue;
    }

    // Embedded HTML block or `html render` fence: sanitize with HTML-block rules
    // so inline `style` attributes and rich layout markup remain intact.
    const sanitized = sanitizeExportHtmlBlock(segment.slice.rawHtml);
    const rewritten = rewriteHtmlBlockImgSrcsWithResolver(
      sanitized,
      opts?.resolveAssetUrl
    );
    if (rewritten.trim()) {
      htmlParts.push(rewritten);
    }
  }

  return {
    html: htmlParts.join('\n'),
    plainText,
  };
}

/**
 * Async variant of `buildRichClipboardPayload` that embeds local vault images as
 * portable `data:` URIs via `readBinaryBase64` so external destinations (Feishu,
 * Notion, Mail, Pages) receive the actual image data instead of internal Tauri URLs.
 */
export async function buildRichClipboardPayloadAsync(
  markdown: string,
  opts?: {
    filePath?: string;
    vaultPath?: string;
    tree?: TreeNode[];
    readBinaryBase64?: (absPath: string) => Promise<string | null>;
    readNoteContent?: (absPath: string) => Promise<string | null>;
    resolveAssetUrl?: (rawSrc: string) => string;
  }
): Promise<{ html: string; plainText: string }> {
  const filePath = opts?.filePath ?? '';
  const vaultPath = opts?.vaultPath ?? '';
  const readBinaryBase64 = opts?.readBinaryBase64;
  const readNoteContent = opts?.readNoteContent;
  const tree = opts?.tree;

  const collectedAssets = new Map<
    string,
    { marker: string; rawSrc: string; absPath: string | null; mime: string }
  >();
  let assetCounter = 0;

  const registerLocalAssetForBase = (
    rawSrc: string,
    baseFilePath = filePath
  ): string => {
    const trimmed = rawSrc.trim();
    if (!readBinaryBase64 || !baseFilePath || !isLocalAssetSrc(trimmed)) {
      return opts?.resolveAssetUrl ? opts.resolveAssetUrl(rawSrc) : rawSrc;
    }
    const absPath = resolveRelativeMarkdownLink(trimmed, baseFilePath, vaultPath);
    const dedupKey = absPath ?? `${baseFilePath}\0${trimmed}`;
    const existing = collectedAssets.get(dedupKey);
    if (existing) {
      return existing.marker;
    }
    const marker = `asset://beread-clip-asset-${assetCounter++}/`;
    collectedAssets.set(dedupKey, {
      marker,
      rawSrc: trimmed,
      absPath,
      mime: guessImageMime(absPath ?? trimmed),
    });
    return marker;
  };

  const makeAssetResolver = (baseFilePath: string) => {
    if (!readBinaryBase64 && !opts?.resolveAssetUrl) {
      return undefined;
    }
    return (rawSrc: string) => registerLocalAssetForBase(rawSrc, baseFilePath);
  };

  const makeWikilinkAssetResolver = (baseFilePath: string) => {
    if (!readBinaryBase64 && !opts?.resolveAssetUrl) {
      return undefined;
    }
    return (rawTarget: string): string => {
      if (tree && tree.length > 0 && baseFilePath) {
        const resolved = resolveWikilinkTarget(
          rawTarget,
          '',
          tree,
          baseFilePath,
          vaultPath
        );
        if (resolved.exists && resolved.path) {
          return registerLocalAssetForBase(resolved.path, baseFilePath);
        }
      }
      return registerLocalAssetForBase(rawTarget, baseFilePath);
    };
  };

  const plainText = markdown.trim();
  if (!plainText) {
    return { html: '', plainText };
  }

  const segments = segmentMarkdownDocument(markdown);
  const docReferences = extractMarkdownReferences(markdown, {
    stripFrontmatter: true,
  });
  const docHeadingSlugger = createHeadingSlugger();
  const isHostNoteResolved =
    tree && tree.length > 0 && filePath
      ? (rawTarget: string): boolean => {
          const trimmed = rawTarget.trim();
          if (!trimmed) return true;
          return resolveWikilinkTarget(
            trimmed,
            '',
            tree,
            filePath,
            vaultPath
          ).exists;
        }
      : undefined;

  const htmlParts: string[] = [];
  for (const segment of segments) {
    if (isFrontmatterSegment(segment)) {
      continue;
    }
    if (segment.kind === 'markdown') {
      const rendered = renderMarkdownProse(segment.content, {
        stripFrontmatter: false,
        resolveAssetUrl: makeAssetResolver(filePath),
        resolveWikilinkAsset: makeWikilinkAssetResolver(filePath),
        isNoteResolved: isHostNoteResolved,
        initialReferences: docReferences,
        headingSlugger: docHeadingSlugger,
      });
      if (rendered) {
        const withEmbeds = await hydrateExportEmbedCards(rendered, {
          hostFilePath: filePath,
          hostMarkdown: markdown,
          vaultPath,
          tree,
          readNoteContent,
          makeAssetResolver,
          makeWikilinkAssetResolver,
        });
        htmlParts.push(applyRichClipboardProseStyles(withEmbeds));
      }
      continue;
    }
    const sanitized = sanitizeExportHtmlBlock(segment.slice.rawHtml);
    const rewritten = rewriteHtmlBlockImgSrcsWithResolver(
      sanitized,
      makeAssetResolver(filePath)
    );
    if (rewritten.trim()) {
      htmlParts.push(rewritten);
    }
  }

  const basePayload = {
    html: htmlParts.join('\n'),
    plainText,
  };

  if (collectedAssets.size === 0 || !readBinaryBase64) {
    return basePayload;
  }

  const entries = Array.from(collectedAssets.values());
  const resolvedUrls = await mapWithConcurrency(
    entries,
    ASSET_READ_CONCURRENCY,
    async (entry) => {
      if (entry.absPath) {
        try {
          const b64 = await readBinaryBase64(entry.absPath);
          if (b64 && b64.length > 0) {
            return {
              marker: entry.marker,
              url: `data:${entry.mime};base64,${b64}`,
            };
          }
        } catch {
          // Fall back if local image cannot be read.
        }
      }
      const fallback = opts?.resolveAssetUrl
        ? opts.resolveAssetUrl(entry.rawSrc)
        : entry.rawSrc;
      return { marker: entry.marker, url: fallback };
    }
  );

  const replacementByMarker = new Map<string, string>();
  for (const item of resolvedUrls) {
    replacementByMarker.set(item.marker, escapeHtml(item.url));
  }

  const html = basePayload.html.replace(
    CLIP_ASSET_MARKER_RE,
    (match) => replacementByMarker.get(match) ?? match
  );

  return {
    html,
    plainText: basePayload.plainText,
  };
}
