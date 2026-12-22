import { describe, expect, it } from 'vitest';
import type { TreeNode } from '../types';
import {
  collectVaultMarkdownCandidates,
  createHeadingSlugger,
  decodeFileUrlToPosixPath,
  findWikilinksInLine,
  isMarkdownFilePath,
  isRelativeMarkdownLink,
  isSafeLocalFileUrl,
  parseWikilinkInner,
  resolveDecodedMarkdownPath,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
  setOpenVaultTree,
  slugifyHeading,
  stripInlineMarkdownForSlug,
} from './markdownLink';

describe('resolveDecodedMarkdownPath & resolveRelativeMarkdownLink', () => {
  const vaultPath = '/Users/alice/Vault';
  const activeFile = '/Users/alice/Vault/docs/guide.md';

  it('keeps absolute paths outside the vault absolute without joining onto vaultPath', () => {
    expect(
      resolveDecodedMarkdownPath('/Users/bob/OtherVault/note.md', activeFile, vaultPath)
    ).toBe('/Users/bob/OtherVault/note.md');
    expect(
      resolveDecodedMarkdownPath('/Volumes/Shared/spec.md', activeFile, vaultPath)
    ).toBe('/Volumes/Shared/spec.md');
    expect(
      resolveDecodedMarkdownPath('/tmp/loose-dir/scratch.md', activeFile, vaultPath)
    ).toBe('/tmp/loose-dir/scratch.md');
    expect(
      resolveDecodedMarkdownPath(
        '/Users/alice/Library/Application Support/BeRead/loose-assets/clip.png',
        activeFile,
        vaultPath
      )
    ).toBe('/Users/alice/Library/Application Support/BeRead/loose-assets/clip.png');

    expect(
      resolveRelativeMarkdownLink('/Volumes/Shared/My%20Spec.md#Intro', activeFile, vaultPath)
    ).toBe('/Volumes/Shared/My Spec.md');
    expect(
      resolveRelativeMarkdownLink('/tmp/a/../b/note.md', activeFile, vaultPath)
    ).toBe('/tmp/b/note.md');
  });

  it('resolves leading-slash links from the vault root (Obsidian and AI links)', () => {
    expect(resolveDecodedMarkdownPath('/1. Now/Guide.md', activeFile, vaultPath)).toBe(
      '/Users/alice/Vault/1. Now/Guide.md'
    );
    expect(resolveDecodedMarkdownPath('/Library/a.md', activeFile, vaultPath)).toBe(
      '/Users/alice/Vault/Library/a.md'
    );
  });

  it('opens files in vault folders named like macOS folders, and keeps real macOS paths absolute', () => {
    const resolve = (path: string) => resolveDecodedMarkdownPath(path, activeFile, vaultPath);
    const node = (path: string, children?: TreeNode[]): TreeNode => ({
      name: path.split('/').pop() ?? path,
      path: `${vaultPath}/${path}`,
      isDir: Boolean(children),
      children,
    });
    // Nothing real sits directly in /Users, so this works before the file list loads.
    expect(resolve('/Users/note.md')).toBe(`${vaultPath}/Users/note.md`);

    setOpenVaultTree(vaultPath, [
      node('Users', [node('Users/Research', [node('Users/Research/Interview.md')])]),
      node('tmp', [node('tmp/draft.md')]),
    ]);
    try {
      expect(resolve('/Users/Research/Interview.md')).toBe(`${vaultPath}/Users/Research/Interview.md`);
      expect(resolve('/tmp/./draft.md')).toBe(`${vaultPath}/tmp/draft.md`);
      expect(resolve('/tmp/screenshot.png')).toBe('/tmp/screenshot.png');
      expect(resolve('/Users/bob/OtherVault/note.md')).toBe('/Users/bob/OtherVault/note.md');
    } finally {
      setOpenVaultTree('', []);
    }
  });

  it('normalizes absolute paths inside the vault without duplicating vaultPath', () => {
    expect(
      resolveDecodedMarkdownPath(
        '/Users/alice/Vault/docs/../notes/a.md',
        activeFile,
        vaultPath
      )
    ).toBe('/Users/alice/Vault/notes/a.md');
    expect(resolveDecodedMarkdownPath('/', activeFile, vaultPath)).toBeNull();
  });

  it('joins only relative paths onto activeFilePath or vaultPath', () => {
    expect(resolveDecodedMarkdownPath('sibling.md', activeFile, vaultPath)).toBe(
      '/Users/alice/Vault/docs/sibling.md'
    );
    expect(resolveDecodedMarkdownPath('./sub/a.md', activeFile, vaultPath)).toBe(
      '/Users/alice/Vault/docs/sub/a.md'
    );
    expect(
      resolveDecodedMarkdownPath('../../OtherVault/note.md', activeFile, vaultPath)
    ).toBe('/Users/alice/OtherVault/note.md');

    // Relative activeFilePath joins onto vaultPath
    expect(
      resolveDecodedMarkdownPath('sibling.md', 'docs/guide.md', vaultPath)
    ).toBe('/Users/alice/Vault/docs/sibling.md');
    expect(resolveDecodedMarkdownPath('root.md', '', vaultPath)).toBe(
      '/Users/alice/Vault/root.md'
    );
  });

  it('handles file:/// URLs, single decoding, and rejects unsafe or remote URLs', () => {
    expect(isSafeLocalFileUrl('file:///Users/alice/doc.md')).toBe(true);
    expect(isSafeLocalFileUrl('file://localhost/Users/alice/doc.md')).toBe(true);
    expect(isSafeLocalFileUrl('file://remote.host/share/doc.md')).toBe(false);

    expect(
      decodeFileUrlToPosixPath('file:///Users/alice/My%20Note.md#sec')
    ).toBe('/Users/alice/My Note.md');
    expect(
      resolveDecodedMarkdownPath(
        'file:///Users/alice/Vault/report%20v1.md',
        activeFile,
        vaultPath
      )
    ).toBe('/Users/alice/Vault/report%20v1.md');
    expect(
      resolveRelativeMarkdownLink(
        'file:///Users/alice/Vault/report%2520v1.md',
        activeFile,
        vaultPath
      )
    ).toBe('/Users/alice/Vault/report%20v1.md');

    expect(
      resolveRelativeMarkdownLink('//evil.example/a.md', activeFile, vaultPath)
    ).toBeNull();
    expect(
      resolveRelativeMarkdownLink('https://example.com/a.md', activeFile, vaultPath)
    ).toBeNull();
  });
});

describe('resolveWikilinkTarget dotted note names and attachment detection', () => {
  const vaultPath = '/Users/alice/Vault';
  const tree: TreeNode[] = [
    {
      name: 'Node.js.md',
      path: '/Users/alice/Vault/Node.js.md',
      isDir: false,
      isMarkdown: true,
    },
    {
      name: 'Claude.ai.md',
      path: '/Users/alice/Vault/Claude.ai.md',
      isDir: false,
      isMarkdown: true,
    },
    {
      name: 'docs',
      path: '/Users/alice/Vault/docs',
      isDir: true,
      children: [
        {
          name: 'Guide.md',
          path: '/Users/alice/Vault/docs/Guide.md',
          isDir: false,
          isMarkdown: true,
        },
        {
          name: 'Next.js.md',
          path: '/Users/alice/Vault/docs/Next.js.md',
          isDir: false,
          isMarkdown: true,
        },
        {
          name: 'v2.0.md',
          path: '/Users/alice/Vault/docs/v2.0.md',
          isDir: false,
          isMarkdown: true,
        },
      ],
    },
    {
      name: 'assets',
      path: '/Users/alice/Vault/assets',
      isDir: true,
      children: [
        {
          name: 'diagram.png',
          path: '/Users/alice/Vault/assets/diagram.png',
          isDir: false,
          isMarkdown: false,
        },
        {
          name: 'paper.pdf',
          path: '/Users/alice/Vault/assets/paper.pdf',
          isDir: false,
          isMarkdown: false,
        },
        {
          name: 'clip.mp4',
          path: '/Users/alice/Vault/assets/clip.mp4',
          isDir: false,
          isMarkdown: false,
        },
        {
          name: 'podcast.mp3',
          path: '/Users/alice/Vault/assets/podcast.mp3',
          isDir: false,
          isMarkdown: false,
        },
        {
          name: 'board.canvas',
          path: '/Users/alice/Vault/assets/board.canvas',
          isDir: false,
          isMarkdown: false,
        },
      ],
    },
    {
      name: 'diagram.png.md',
      path: '/Users/alice/Vault/diagram.png.md',
      isDir: false,
      isMarkdown: true,
    },
  ];

  it('treats dotted note titles like [[Node.js]], [[Next.js]], [[Claude.ai]], and [[v2.0]] as notes', () => {
    expect(
      resolveWikilinkTarget(
        'Node.js',
        'Streams',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      )
    ).toEqual({
      path: '/Users/alice/Vault/Node.js.md',
      headingSlug: 'streams',
      exists: true,
      suggestedCreateRelPath: '',
    });

    expect(
      resolveWikilinkTarget(
        'docs/Next.js',
        '',
        tree,
        '/Users/alice/Vault/Node.js.md',
        vaultPath
      )
    ).toEqual({
      path: '/Users/alice/Vault/docs/Next.js.md',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    expect(
      resolveWikilinkTarget(
        './Next.js',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      )
    ).toEqual({
      path: '/Users/alice/Vault/docs/Next.js.md',
      headingSlug: '',
      exists: true,
      suggestedCreateRelPath: '',
    });

    expect(
      resolveWikilinkTarget(
        'Claude.ai',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/Claude.ai.md');

    expect(
      resolveWikilinkTarget(
        'v2.0',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/v2.0.md');

    // Missing dotted note suggests creating a .md note
    expect(
      resolveWikilinkTarget(
        'ASP.NET',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      )
    ).toEqual({
      path: null,
      headingSlug: '',
      exists: false,
      suggestedCreateRelPath: 'docs/ASP.NET.md',
    });
  });

  it('still treats known attachment extensions (image, pdf, video, audio, canvas) as attachments', () => {
    // diagram.png resolves to the attachment asset rather than diagram.png.md
    expect(
      resolveWikilinkTarget(
        'diagram.png',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/assets/diagram.png');

    expect(
      resolveWikilinkTarget(
        'paper.pdf',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/assets/paper.pdf');

    expect(
      resolveWikilinkTarget(
        'clip.mp4',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/assets/clip.mp4');

    expect(
      resolveWikilinkTarget(
        'podcast.mp3',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/assets/podcast.mp3');

    expect(
      resolveWikilinkTarget(
        'board.canvas',
        '',
        tree,
        '/Users/alice/Vault/docs/Guide.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/assets/board.canvas');
  });

  it('resolves vault-relative and in-vault absolute wikilink targets while rejecting outside absolute paths', () => {
    expect(
      resolveWikilinkTarget(
        '/docs/Guide',
        '',
        tree,
        '/Users/alice/Vault/Node.js.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/Guide.md');

    expect(
      resolveWikilinkTarget(
        '/Users/alice/Vault/docs/Guide',
        '',
        tree,
        '/Users/alice/Vault/Node.js.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/Guide.md');

    expect(
      resolveWikilinkTarget(
        '/Users/bob/Outside/Guide',
        '',
        tree,
        '/Users/alice/Vault/Node.js.md',
        vaultPath
      ).exists
    ).toBe(false);
  });

  it('supports wikilink parsing, slugging, and candidate collection', () => {
    expect(parseWikilinkInner('Node.js|Node Runtime')).toMatchObject({
      target: 'Node.js',
      alias: 'Node Runtime',
      displayText: 'Node Runtime',
    });
    expect(findWikilinksInLine('Use [[Node.js]] and `[[Ignored]]`')).toHaveLength(1);
    expect(isMarkdownFilePath('Node.js.md#top')).toBe(true);
    expect(isRelativeMarkdownLink('Node.js.md')).toBe(true);
    expect(stripInlineMarkdownForSlug('**Node.js** `v20`')).toBe('Node.js v20');
    expect(slugifyHeading('Node.js 指南')).toBe('nodejs-指南');

    const slugger = createHeadingSlugger();
    expect(slugger('Intro')).toBe('intro');
    expect(slugger('Intro')).toBe('intro-1');

    const candidates = collectVaultMarkdownCandidates(tree, vaultPath);
    expect(candidates.some((c) => c.relPath === 'Node.js.md')).toBe(true);
  });

  it('prefers exact case matches inside lower-case VaultTreeIndex buckets and handles pipe/ref-image cases in stripInlineMarkdownForSlug', () => {
    const caseTree: TreeNode[] = [
      {
        name: 'docs',
        path: '/Users/alice/Vault/docs',
        isDir: true,
        children: [
          {
            name: 'Note.md',
            path: '/Users/alice/Vault/docs/Note.md',
            isDir: false,
            isMarkdown: true,
          },
          {
            name: 'note.md',
            path: '/Users/alice/Vault/docs/note.md',
            isDir: false,
            isMarkdown: true,
          },
        ],
      },
    ];

    expect(
      resolveWikilinkTarget(
        'docs/note',
        '',
        caseTree,
        '/Users/alice/Vault/index.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/note.md');
    expect(
      resolveWikilinkTarget(
        'docs/Note',
        '',
        caseTree,
        '/Users/alice/Vault/index.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/Note.md');
    expect(
      resolveWikilinkTarget(
        'docs/NOTE',
        '',
        caseTree,
        '/Users/alice/Vault/index.md',
        vaultPath
      ).path
    ).toBe('/Users/alice/Vault/docs/Note.md');

    expect(
      stripInlineMarkdownForSlug(
        '![Ref Alt][img-ref] and [[Note\\|Table Alias]] and A \\| B and `a\\|b`'
      )
    ).toBe('Ref Alt and Table Alias and A | B and a\\|b');
    expect(
      stripInlineMarkdownForSlug('Keep ##', { stripClosingHashes: false })
    ).toBe('Keep ##');
    expect(stripInlineMarkdownForSlug('Strip ##')).toBe('Strip');
  });
});
