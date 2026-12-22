import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HtmlBlockSlice, TreeNode } from '../types';

vi.mock('../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/bridge')>();
  return {
    ...actual,
    resolveLocalAssetUrl: vi.fn((rawSrc: string) => `resolved:${rawSrc}`),
  };
});

import * as bridge from '../services/bridge';
import {
  buildHtmlBlockChip,
  clearNoteEmbedContentCache,
  decodeHashHeadingSlug,
  formatHtmlBlockExcerpt,
  getCachedNoteEmbedContent,
  resolveVaultWikilinkAsset,
  safeDecodeUriComponent,
  setCachedNoteEmbedContent,
} from './navigationAndAssets';

describe('navigationAndAssets', () => {
  beforeEach(() => {
    vi.mocked(bridge.resolveLocalAssetUrl).mockClear();
    clearNoteEmbedContentCache();
  });

  it('safely decodes URI components and hash heading slugs', () => {
    expect(safeDecodeUriComponent('%E4%B8%AD%E6%96%87%20Heading')).toBe('中文 Heading');
    expect(safeDecodeUriComponent('%E0%A4%A')).toBe('%E0%A4%A');

    expect(decodeHashHeadingSlug('guide.md#Getting%20Started')).toBe('getting-started');
    expect(decodeHashHeadingSlug('#%E6%A6%82%E8%A7%88')).toBe('概览');
    expect(decodeHashHeadingSlug('guide.md')).toBe('');
    expect(decodeHashHeadingSlug('guide.md#')).toBe('');
  });

  it('resolves wikilink assets across external URLs, vault tree matches, assets fallback, and empty vault', () => {
    const tree: TreeNode[] = [
      {
        name: 'sub',
        path: '/Vault/sub',
        isDir: true,
        children: [
          { name: 'chart.png', path: '/Vault/sub/chart.png', isDir: false, children: [] },
        ],
      },
    ];

    expect(resolveVaultWikilinkAsset('   ', tree, '/Vault/note.md', '/Vault')).toBe('');
    expect(
      resolveVaultWikilinkAsset('https://cdn.example.com/a.png', tree, '/Vault/note.md', '/Vault')
    ).toBe('https://cdn.example.com/a.png');
    expect(
      resolveVaultWikilinkAsset('data:image/png;base64,AAA=', tree, '/Vault/note.md', '/Vault')
    ).toBe('data:image/png;base64,AAA=');

    // Matches file inside vault tree
    expect(
      resolveVaultWikilinkAsset('./chart.png', tree, '/Vault/sub/doc.md', '/Vault')
    ).toBe('resolved:/Vault/sub/chart.png');

    // Unresolved asset falls back to <vault>/assets/<normalizedTarget>
    expect(
      resolveVaultWikilinkAsset('diagram.png', tree, '/Vault/note.md', '/Vault')
    ).toBe('resolved:/Vault/assets/diagram.png');

    // Already prefixed with assets/, /, or ../ keeps cleaned target directly
    expect(
      resolveVaultWikilinkAsset('assets/hero.png', tree, '/Vault/note.md', '/Vault')
    ).toBe('resolved:assets/hero.png');
    expect(
      resolveVaultWikilinkAsset('/shared/banner.png', tree, '/Vault/note.md', '/Vault')
    ).toBe('resolved:/shared/banner.png');
    expect(
      resolveVaultWikilinkAsset('../other.png', tree, '/Vault/sub/note.md', '/Vault')
    ).toBe('resolved:../other.png');

    // Empty vaultPath passes cleaned directly
    expect(resolveVaultWikilinkAsset('diagram.png', [], '/note.md', '')).toBe(
      'resolved:diagram.png'
    );
  });

  it('formats HTML block excerpts and builds ContextChip descriptors with exact UTF-8 byte length', () => {
    expect(formatHtmlBlockExcerpt('<div>short</div>', 50)).toBe('<div>short</div>');
    expect(formatHtmlBlockExcerpt('abcdefghij', 4)).toBe(
      'abcd\n<!-- ... truncated ... -->'
    );

    const slice: HtmlBlockSlice = {
      blockId: 'blk-2',
      fileStartByte: 10,
      fileEndByte: 34,
      startLine: 5,
      endLine: 9,
      rawHtml: '<div>中文🚀</div>',
    };
    const chip = buildHtmlBlockChip('/Vault/notes/spec.md', slice, '中文🚀');
    expect(chip).toEqual({
      id: 'html_block:/Vault/notes/spec.md:5-9:blk-2',
      kind: 'html_block',
      label: 'spec.md L5-9',
      path: '/Vault/notes/spec.md',
      startLine: 5,
      endLine: 9,
      excerpt: '<div>中文🚀</div>',
      rawHtmlByteLen: new TextEncoder().encode(slice.rawHtml).byteLength,
      focusedNodeText: '中文🚀',
    });

    const chipNoFocus = buildHtmlBlockChip('/Vault/notes/spec.md', slice, null);
    expect('focusedNodeText' in chipNoFocus).toBe(false);
  });

  it('caches note embed content by resolved path and revision, invalidating on revision mismatch or clear', () => {
    expect(getCachedNoteEmbedContent('/Vault/A.md')).toBeUndefined();

    setCachedNoteEmbedContent('/Vault/A.md', 'v0 content');
    expect(getCachedNoteEmbedContent('/Vault/A.md')).toBe('v0 content');
    expect(getCachedNoteEmbedContent('/Vault/A.md', 0)).toBe('v0 content');
    expect(getCachedNoteEmbedContent('/Vault/A.md', 1)).toBeUndefined();

    setCachedNoteEmbedContent('/Vault/A.md', 'v2 content', 2);
    expect(getCachedNoteEmbedContent('/Vault/A.md', 1)).toBeUndefined();
    expect(getCachedNoteEmbedContent('/Vault/A.md', 2)).toBe('v2 content');

    clearNoteEmbedContentCache();
    expect(getCachedNoteEmbedContent('/Vault/A.md', 2)).toBeUndefined();
  });
});
