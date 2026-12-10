import hljs from 'highlight.js/lib/core';
import type { LanguageFn } from 'highlight.js';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import markdown from 'highlight.js/lib/languages/markdown';
import { LruCache } from './richMedia';

const EAGER_LANGUAGES: Record<string, LanguageFn> = {
  javascript,
  typescript,
  json,
  bash,
  markdown,
};

// Register the 5 most common grammars eagerly so common code blocks and
// synchronous unit tests highlight immediately without async churn.
for (const [name, grammar] of Object.entries(EAGER_LANGUAGES)) {
  hljs.registerLanguage(name, grammar);
}
hljs.registerAliases(['sh', 'shell', 'zsh'], { languageName: 'bash' });

const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  python: () => import('highlight.js/lib/languages/python'),
  rust: () => import('highlight.js/lib/languages/rust'),
  go: () => import('highlight.js/lib/languages/go'),
  java: () => import('highlight.js/lib/languages/java'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  swift: () => import('highlight.js/lib/languages/swift'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  scss: () => import('highlight.js/lib/languages/scss'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  ini: () => import('highlight.js/lib/languages/ini'),
  sql: () => import('highlight.js/lib/languages/sql'),
  diff: () => import('highlight.js/lib/languages/diff'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  php: () => import('highlight.js/lib/languages/php'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  plaintext: () => import('highlight.js/lib/languages/plaintext'),
  objectivec: () => import('highlight.js/lib/languages/objectivec'),
  lua: () => import('highlight.js/lib/languages/lua'),
};

const POST_REGISTER_ALIASES: Record<string, string[]> = {
  ini: ['toml'],
};

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsonc: 'json',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  md: 'markdown',
  mkdown: 'markdown',
  mkd: 'markdown',
  py: 'python',
  gyp: 'python',
  ipython: 'python',
  rs: 'rust',
  golang: 'go',
  jsp: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  h: 'c',
  cc: 'cpp',
  'c++': 'cpp',
  'h++': 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  cxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  html: 'xml',
  xhtml: 'xml',
  rss: 'xml',
  atom: 'xml',
  xjb: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  plist: 'xml',
  wsf: 'xml',
  svg: 'xml',
  yml: 'yaml',
  toml: 'ini',
  patch: 'diff',
  rb: 'ruby',
  gemspec: 'ruby',
  podspec: 'ruby',
  thor: 'ruby',
  irb: 'ruby',
  docker: 'dockerfile',
  mk: 'makefile',
  mak: 'makefile',
  make: 'makefile',
  text: 'plaintext',
  txt: 'plaintext',
  mm: 'objectivec',
  objc: 'objectivec',
  'obj-c': 'objectivec',
  'obj-c++': 'objectivec',
  'objective-c++': 'objectivec',
  pluto: 'lua',
  console: 'bash',
  shellsession: 'bash',
};

export const SUPPORTED_HLJS_LANGUAGES: readonly string[] = [
  ...Object.keys(EAGER_LANGUAGES),
  ...Object.keys(LANGUAGE_LOADERS),
].sort();

const SUPPORTED_HLJS_LANGUAGE_SET = new Set<string>(SUPPORTED_HLJS_LANGUAGES);
const inFlightLoads = new Map<string, Promise<boolean>>();
const MAX_CACHED_HLJS_CHARS = 50_000;
const HLJS_HTML_CACHE_MAX = 256;
const hljsHtmlCache = new LruCache<string, string>(HLJS_HTML_CACHE_MAX);

export function highlightCodeHtmlCached(
  code: string,
  lang: string
): string | null {
  if (code.length > MAX_CACHED_HLJS_CHARS) {
    return null;
  }
  const canonical = normalizeHljsLanguage(lang);
  if (!canonical || !hljs.getLanguage(canonical)) {
    return null;
  }
  const cacheKey = `${canonical}\0${code}`;
  const cached = hljsHtmlCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const highlighted = hljs.highlight(code, {
      language: canonical,
      ignoreIllegals: true,
    }).value;
    hljsHtmlCache.set(cacheKey, highlighted);
    return highlighted;
  } catch {
    return null;
  }
}

export function normalizeHljsLanguage(lang: string): string | null {
  const trimmed = lang.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (SUPPORTED_HLJS_LANGUAGE_SET.has(trimmed)) {
    return trimmed;
  }
  return LANGUAGE_ALIASES[trimmed] ?? null;
}

export function isSupportedHljsLanguage(lang: string): boolean {
  return normalizeHljsLanguage(lang) !== null;
}

export function ensureHljsLanguage(lang: string): Promise<boolean> {
  const canonical = normalizeHljsLanguage(lang);
  if (!canonical) {
    return Promise.resolve(false);
  }
  if (hljs.getLanguage(canonical)) {
    return Promise.resolve(true);
  }

  const existing = inFlightLoads.get(canonical);
  if (existing) {
    return existing;
  }

  const loader = LANGUAGE_LOADERS[canonical];
  if (!loader) {
    return Promise.resolve(false);
  }

  const loadPromise = loader()
    .then((mod) => {
      if (!hljs.getLanguage(canonical)) {
        hljs.registerLanguage(canonical, mod.default);
        const extraAliases = POST_REGISTER_ALIASES[canonical];
        if (extraAliases && extraAliases.length > 0) {
          hljs.registerAliases(extraAliases, { languageName: canonical });
        }
      }
      return Boolean(hljs.getLanguage(canonical));
    })
    .catch(() => false)
    .finally(() => {
      inFlightLoads.delete(canonical);
    });

  inFlightLoads.set(canonical, loadPromise);
  return loadPromise;
}

const FENCE_INFO_RE =
  /^[ \t]*(?:>[ \t]*|[-*+][ \t]+|\d{1,9}[.)][ \t]+)*(`{3,}|~{3,})[ \t]*([^\s`~\r\n][^\r\n]*)/gm;
const INFO_WHITESPACE_RE = /\s/;

export async function preloadHighlightLanguages(
  markdown: string
): Promise<void> {
  if (
    typeof markdown !== 'string' ||
    markdown.length === 0 ||
    (!markdown.includes('```') && !markdown.includes('~~~'))
  ) {
    return;
  }

  try {
    const toLoad = new Set<string>();
    FENCE_INFO_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FENCE_INFO_RE.exec(markdown)) !== null) {
      const fence = match[1];
      const rest = match[2];
      if (fence[0] === '`' && rest.includes('`')) {
        continue;
      }
      const spaceIdx = rest.search(INFO_WHITESPACE_RE);
      const rawLang = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
      const canonical = normalizeHljsLanguage(rawLang);
      if (
        canonical &&
        !hljs.getLanguage(canonical) &&
        LANGUAGE_LOADERS[canonical]
      ) {
        toLoad.add(canonical);
      }
    }
    FENCE_INFO_RE.lastIndex = 0;

    if (toLoad.size === 0) {
      return;
    }

    await Promise.allSettled(
      Array.from(toLoad, (lang) => ensureHljsLanguage(lang))
    );
  } catch {
    // Always resolve and never throw.
  }
}

export default hljs;
