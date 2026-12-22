import { describe, expect, it } from 'vitest';
import {
  enhanceAbbrHtml,
  isSafeMarkdownUrl,
  sanitizeInlineMarkdownHtml,
  sanitizeMarkdownHtml,
} from './sanitization';

describe('sanitization', () => {
  it('validates safe and unsafe markdown URLs accurately', () => {
    expect(isSafeMarkdownUrl('#heading-1')).toBe(true);
    expect(isSafeMarkdownUrl('/docs/guide.md')).toBe(true);
    expect(isSafeMarkdownUrl('./assets/pic.png')).toBe(true);
    expect(isSafeMarkdownUrl('https://example.com/a')).toBe(true);
    expect(isSafeMarkdownUrl('asset://localhost/pic.png')).toBe(false);
    expect(isSafeMarkdownUrl('asset://localhost/pic.png', false)).toBe(false);
    expect(isSafeMarkdownUrl('asset://localhost/pic.png', true)).toBe(true);
    expect(isSafeMarkdownUrl('asset://evil.example/pic.png', true)).toBe(false);
    expect(isSafeMarkdownUrl('tauri://localhost/x', false)).toBe(false);
    expect(isSafeMarkdownUrl('tauri://localhost/x', true)).toBe(false);
    expect(isSafeMarkdownUrl('mailto:team@example.com')).toBe(true);
    expect(isSafeMarkdownUrl('file:///Users/demo/note.md')).toBe(true);

    expect(isSafeMarkdownUrl('')).toBe(false);
    expect(isSafeMarkdownUrl(' https://example.com')).toBe(false);
    expect(isSafeMarkdownUrl('//evil.example/x')).toBe(false);
    expect(isSafeMarkdownUrl('/\\evil.example/x')).toBe(false);
    expect(isSafeMarkdownUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeMarkdownUrl('data:text/html,<script>alert(1)</script>', true)).toBe(false);

    const pngData = 'data:image/png;base64,iVBORw0KGgo=';
    expect(isSafeMarkdownUrl(pngData, false)).toBe(false);
    expect(isSafeMarkdownUrl(pngData, true)).toBe(true);
  });

  it('enhances <abbr title="..."> idempotently without duplicating attributes or corrupting $ tokens', () => {
    const once = enhanceAbbrHtml('<abbr title="Cascading Style Sheets">CSS</abbr>');
    expect(once).toContain('class="beread-abbr"');
    expect(once).toContain('data-tooltip="Cascading Style Sheets"');
    expect(once).toContain('aria-label="Cascading Style Sheets"');
    expect(once).toContain('tabindex="0"');

    // Idempotent on second call
    expect(enhanceAbbrHtml(once)).toBe(once);

    // Preserves existing class names including special replacement tokens
    const merged = enhanceAbbrHtml('<abbr class="tag$&keep$1" title="Price $& $1">P</abbr>');
    const root = document.createElement('div');
    root.innerHTML = merged;
    const abbr = root.querySelector('abbr');
    expect(abbr?.getAttribute('class')).toBe('tag$&keep$1 beread-abbr');
    expect(abbr?.getAttribute('data-tooltip')).toBe('Price $& $1');

    // Leaves <abbr> without title untouched
    expect(enhanceAbbrHtml('<abbr>Plain</abbr>')).toBe('<abbr>Plain</abbr>');
  });

  it('sanitizes full prose HTML while stripping scripts, event handlers, comments, and file:// media src', () => {
    const dirty = [
      '<!-- secret comment -->',
      '<p onclick="alert(1)">Safe text</p>',
      '<script>alert(1)</script>',
      '<img src="file:///etc/passwd" alt="blocked">',
      '<img src="asset://localhost/ok.png" alt="ok">',
      '<a href="javascript:alert(1)">Bad link</a>',
      '<span data-tag="roadmap/v2" data-evil="nope">Tag</span>',
    ].join('');

    const clean = sanitizeMarkdownHtml(dirty);
    const root = document.createElement('div');
    root.innerHTML = clean;

    expect(clean).not.toContain('secret comment');
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('p')?.hasAttribute('onclick')).toBe(false);

    const imgs = Array.from(root.querySelectorAll('img'));
    expect(imgs[0]?.hasAttribute('src')).toBe(false);
    expect(imgs[1]?.getAttribute('src')).toBe('asset://localhost/ok.png');

    expect(root.querySelector('a')?.hasAttribute('href')).toBe(false);
    const span = root.querySelector('span');
    expect(span?.getAttribute('data-tag')).toBe('roadmap/v2');
    expect(span?.hasAttribute('data-evil')).toBe(false);
  });

  it('strips asset:// and tauri:// hrefs and tauri:// src while preserving asset:// media src', () => {
    const dirty = [
      '<a href="asset://localhost/evil.html">Asset link</a>',
      '<a href="tauri://localhost/x">Tauri link</a>',
      '<img src="asset://localhost/pic.png" alt="local image">',
      '<img src="tauri://localhost/x.png" alt="blocked tauri image">',
    ].join('');

    const clean = sanitizeMarkdownHtml(dirty);
    const root = document.createElement('div');
    root.innerHTML = clean;

    const links = Array.from(root.querySelectorAll('a'));
    expect(links).toHaveLength(2);
    expect(links[0]?.hasAttribute('href')).toBe(false);
    expect(links[1]?.hasAttribute('href')).toBe(false);

    const imgs = Array.from(root.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute('src')).toBe('asset://localhost/pic.png');
    expect(imgs[1]?.hasAttribute('src')).toBe(false);
  });

  it('sanitizes inline markdown HTML with restricted tag allowlist and abbr enhancement', () => {
    const clean = sanitizeInlineMarkdownHtml(
      '<kbd>⌘K</kbd> <abbr title="Large Language Model">LLM</abbr> <script>x()</script><img src="file:///a.png">'
    );
    const root = document.createElement('div');
    root.innerHTML = clean;

    expect(root.querySelector('kbd')?.textContent).toBe('⌘K');
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')).toBeNull();

    const abbr = root.querySelector('abbr');
    expect(abbr?.classList.contains('beread-abbr')).toBe(true);
    expect(abbr?.getAttribute('data-tooltip')).toBe('Large Language Model');
    expect(abbr?.getAttribute('aria-label')).toBe('Large Language Model');
    expect(abbr?.getAttribute('tabindex')).toBe('0');
  });
});
