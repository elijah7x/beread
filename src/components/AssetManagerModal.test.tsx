import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../services/bridge';
import { useVaultStore, type VaultState } from '../stores/vaultStore';
import type { TreeNode, VaultAssetEntry } from '../types';
import {
  ASSET_READ_CONCURRENCY,
  AssetManagerModal,
  extractCssUrlRanges,
  extractMarkdownInlineLinks,
  maskMarkdownCodeRegions,
  parseSrcsetAttribute,
  rewriteNoteAssetLinks,
  runWithConcurrency,
  scanNoteReferences,
  type MovedAssetRecord,
} from './AssetManagerModal';

vi.mock('../services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/bridge')>();
  return {
    ...actual,
    isTauriRuntime: vi.fn(() => false),
    listVaultAssets: vi.fn(async () => []),
    readDocument: vi.fn(async (path: string) => ({
      path,
      content: '',
      sha256: `sha-${path}`,
    })),
    writeDocumentAtomic: vi.fn(async (path: string) => ({
      path,
      sha256: `sha-next-${path}`,
    })),
    renameVaultEntry: vi.fn(async () => undefined),
    deleteVaultEntry: vi.fn(async () => undefined),
    deleteEmptyVaultDir: vi.fn(async () => true),
    listVaultTree: vi.fn(async () => []),
    revealInFinder: vi.fn(async () => undefined),
    resolveLocalAssetUrl: vi.fn((path: string) => `asset://${path}`),
  };
});

const VAULT_ROOT = '/Users/reader/Vault';

function makeAsset(relPath: string, inRootAssets?: boolean): VaultAssetEntry {
  const name = relPath.split('/').pop() ?? relPath;
  return {
    name,
    relPath,
    path: `${VAULT_ROOT}/${relPath}`,
    sizeBytes: 1024,
    modifiedMs: 1700000000000,
    inRootAssets: inRootAssets ?? relPath.startsWith('assets/'),
  };
}

function buildScanMaps(assets: VaultAssetEntry[]) {
  const byAbs = new Map<string, VaultAssetEntry>();
  const byRel = new Map<string, VaultAssetEntry>();
  const byBase = new Map<string, VaultAssetEntry[]>();
  for (const asset of assets) {
    byAbs.set(asset.path, asset);
    byRel.set(asset.relPath.toLowerCase(), asset);
    const key = asset.name.toLowerCase();
    const list = byBase.get(key);
    if (list) list.push(asset);
    else byBase.set(key, [asset]);
  }
  return { byAbs, byRel, byBase };
}

function buildMovedMaps(moves: Array<{ oldAsset: VaultAssetEntry; destName?: string }>) {
  const byOldAbs = new Map<string, MovedAssetRecord>();
  const byOldRel = new Map<string, MovedAssetRecord>();
  const byOldBase = new Map<string, MovedAssetRecord[]>();
  for (const { oldAsset, destName } of moves) {
    const finalName = destName ?? oldAsset.name;
    const rec: MovedAssetRecord = {
      oldAsset,
      newAbsPath: `${VAULT_ROOT}/assets/${finalName}`,
      newRelPath: `assets/${finalName}`,
      newName: finalName,
    };
    byOldAbs.set(oldAsset.path, rec);
    byOldRel.set(oldAsset.relPath.toLowerCase(), rec);
    const key = oldAsset.name.toLowerCase();
    const list = byOldBase.get(key);
    if (list) list.push(rec);
    else byOldBase.set(key, [rec]);
  }
  return { byOldAbs, byOldRel, byOldBase };
}

describe('AssetManagerModal pure parsers and reference scanner', () => {
  it('detects and rewrites Markdown links with balanced parentheses, angle brackets, URL encoding, and NFC/NFD names', () => {
    const notePath = `${VAULT_ROOT}/notes/post.md`;
    const parensAsset = makeAsset('notes/assets/image (1).png', false);
    const nestedParensAsset = makeAsset('notes/assets/chart(a(b)).png', false);
    const angleOddAsset = makeAsset('notes/assets/odd)name.png', false);
    const encodedAsset = makeAsset('notes/assets/photo (2).jpg', false);
    // Stored on disk in NFD (macOS APFS style): e + combining acute accent
    const nfdAsset = makeAsset('notes/assets/cafe\u0301.png', false);
    const nestedPdf = makeAsset('notes/assets/report (final).pdf', false);
    const allAssets = [
      parensAsset,
      nestedParensAsset,
      angleOddAsset,
      encodedAsset,
      nfdAsset,
      nestedPdf,
    ];
    const { byAbs, byRel, byBase } = buildScanMaps(allAssets);

    const markdown = [
      '![Shot](./assets/image (1).png "Title (2)")',
      '![Nested](./assets/chart(a(b)).png?v=1)',
      '![Odd](<./assets/odd)name.png> "Odd Title")',
      '![Encoded](./assets/photo%20%282%29.jpg)',
      // Referenced in NFC while disk entry is NFD
      '![Coffee](./assets/caf\u00e9.png)',
      '[![Thumb](./assets/image (1).png)](./assets/report (final).pdf)',
      '',
      '[ref-parens]: ./assets/image (1).png "Ref (1)"',
      '[ref-angle]: <./assets/odd)name.png>',
      '',
    ].join('\r\n');

    const refs = scanNoteReferences(markdown, notePath, VAULT_ROOT, byAbs, byRel, byBase);
    expect(Array.from(refs).sort()).toEqual(allAssets.map((a) => a.path).sort());

    // Also matches URL-encoded NFC and URL-encoded NFD against the NFD disk file
    const encodedNfcNote = '![NFC](./assets/caf%C3%A9.png)\n![NFD](./assets/cafe%CC%81.png)\n';
    const nfdRefs = scanNoteReferences(
      encodedNfcNote,
      notePath,
      VAULT_ROOT,
      byAbs,
      byRel,
      byBase
    );
    expect(Array.from(nfdRefs)).toEqual([nfdAsset.path]);

    const { byOldAbs, byOldRel, byOldBase } = buildMovedMaps(
      allAssets.map((oldAsset) => ({ oldAsset }))
    );
    const rewritten = rewriteNoteAssetLinks(
      markdown,
      notePath,
      VAULT_ROOT,
      byOldAbs,
      byOldRel,
      byOldBase
    );

    // Preserves CRLF line endings, titles, query suffixes, and angle brackets
    expect(rewritten).toContain('![Shot](../assets/image%20(1).png "Title (2)")\r\n');
    expect(rewritten).toContain('![Nested](../assets/chart(a(b)).png?v=1)\r\n');
    expect(rewritten).toContain('![Odd](<../assets/odd)name.png> "Odd Title")\r\n');
    expect(rewritten).toContain('![Encoded](../assets/photo%20(2).jpg)\r\n');
    expect(rewritten).toContain('![Coffee](../assets/cafe\u0301.png)\r\n');
    expect(rewritten).toContain(
      '[![Thumb](../assets/image%20(1).png)](../assets/report%20(final).pdf)\r\n'
    );
    expect(rewritten).toContain('[ref-parens]: ../assets/image%20(1).png "Ref (1)"\r\n');
    expect(rewritten).toContain('[ref-angle]: <../assets/odd)name.png>\r\n');
  });

  it('finds images in frontmatter lists that span several lines, so cleanup never treats them as unused', () => {
    const notePath = `${VAULT_ROOT}/docs/guide.md`;
    const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
    const allAssets = names.map((name) => makeAsset(`docs/assets/${name}.png`, false));
    const { byAbs, byRel, byBase } = buildScanMaps(allAssets);
    const markdown = [
      '---',
      'gallery: [',
      '  "[[one.png]]", # keep: [first]',
      "  'docs/assets/two.png',",
      '  ./assets/three.png,',
      '  { "src": "docs/assets/four.png",',
      "    alt: it's here }",
      ']',
      'banner: [Alt](./assets/five.png)',
      'tags: [a, b]',
      'broken: [',
      '  "[[six.png]]"',
      'after: docs/assets/seven.png',
      '---',
      '',
      'Body',
    ].join('\n');

    const refs = scanNoteReferences(markdown, notePath, VAULT_ROOT, byAbs, byRel, byBase);
    expect(Array.from(refs).sort()).toEqual(allAssets.map((a) => a.path).sort());

    const { byOldAbs, byOldRel, byOldBase } = buildMovedMaps(
      allAssets.map((oldAsset) => ({ oldAsset }))
    );
    const rewritten = rewriteNoteAssetLinks(markdown, notePath, VAULT_ROOT, byOldAbs, byOldRel, byOldBase);
    expect(rewritten).toContain('  "[[assets/one.png]]", # keep: [first]\n');
    expect(rewritten).toContain("  'assets/two.png',\n");
    expect(rewritten).toContain('  ../assets/three.png,\n');
    expect(rewritten).toContain('  { "src": "assets/four.png",\n    alt: it\'s here }\n]\n');
    expect(rewritten).toContain('after: assets/seven.png\n');
  });

  it('detects and surgically rewrites references in frontmatter, srcset, poster, href, and CSS url() in HTML blocks', () => {
    const notePath = `${VAULT_ROOT}/docs/guide.md`;
    const cover = makeAsset('docs/assets/cover.png', false);
    const galleryA = makeAsset('docs/assets/a (1).jpg', false);
    const galleryB = makeAsset('docs/assets/b.jpg', false);
    const wikiFm = makeAsset('docs/assets/fm-wiki.png', false);
    const retina1x = makeAsset('docs/assets/hero-1x.png', false);
    const retina2x = makeAsset('docs/assets/hero-2x.png', false);
    const commaImg = makeAsset('docs/assets/a,b.webp', false);
    const posterImg = makeAsset('docs/assets/poster (1).jpg', false);
    const videoFile = makeAsset('docs/assets/demo.mp4', false);
    const pdfFile = makeAsset('docs/assets/spec.pdf', false);
    const inlineBg = makeAsset('docs/assets/bg (1).png', false);
    const styleBg = makeAsset('docs/assets/card-bg.png', false);
    const renderBg = makeAsset('docs/assets/live.png', false);
    const allAssets = [
      cover,
      galleryA,
      galleryB,
      wikiFm,
      retina1x,
      retina2x,
      commaImg,
      posterImg,
      videoFile,
      pdfFile,
      inlineBg,
      styleBg,
      renderBg,
    ];
    const { byAbs, byRel, byBase } = buildScanMaps(allAssets);

    const markdown = [
      '---',
      'title: Guide # keep comment',
      'cover: ./assets/cover.png # hero',
      'gallery:',
      '  - "./assets/a (1).jpg"',
      '  - docs/assets/b.jpg',
      'badge: "[[fm-wiki.png]]"',
      '---',
      '',
      '<div class="hero" style="background-image: url(\'./assets/bg (1).png\')">',
      '    <img alt="a > b" src="./assets/hero-1x.png" srcset="./assets/hero-1x.png 1x, ./assets/hero-2x.png 2x, ./assets/a,b.webp 3x" />',
      '    <video src="./assets/demo.mp4" poster="./assets/poster (1).jpg"></video>',
      '    <a href="./assets/spec.pdf#page=2">Spec</a>',
      '</div>',
      '',
      '<style>',
      '    .card {',
      '        background: url("./assets/card-bg.png");',
      '    }',
      '</style>',
      '',
      '```html render',
      '<div style="background: url(./assets/live.png)"></div>',
      '```',
      '',
    ].join('\n');

    const refs = scanNoteReferences(markdown, notePath, VAULT_ROOT, byAbs, byRel, byBase);
    expect(Array.from(refs).sort()).toEqual(allAssets.map((a) => a.path).sort());

    const { byOldAbs, byOldRel, byOldBase } = buildMovedMaps(
      allAssets.map((oldAsset) => ({ oldAsset }))
    );
    const rewritten = rewriteNoteAssetLinks(
      markdown,
      notePath,
      VAULT_ROOT,
      byOldAbs,
      byOldRel,
      byOldBase
    );

    expect(rewritten).toContain('title: Guide # keep comment');
    expect(rewritten).toContain('cover: ../assets/cover.png # hero');
    expect(rewritten).toContain('  - "../assets/a (1).jpg"');
    expect(rewritten).toContain('  - assets/b.jpg');
    expect(rewritten).toContain('badge: "[[assets/fm-wiki.png]]"');
    expect(rewritten).toContain(
      '<div class="hero" style="background-image: url(\'../assets/bg (1).png\')">'
    );
    expect(rewritten).toContain(
      'src="../assets/hero-1x.png" srcset="../assets/hero-1x.png 1x, ../assets/hero-2x.png 2x, ../assets/a%2Cb.webp 3x"'
    );
    expect(rewritten).toContain(
      '<video src="../assets/demo.mp4" poster="../assets/poster%20(1).jpg"></video>'
    );
    expect(rewritten).toContain('<a href="../assets/spec.pdf#page=2">Spec</a>');
    expect(rewritten).toContain('background: url("../assets/card-bg.png");');
    expect(rewritten).toContain('background: url(../assets/live.png)');
  });

  it('masks inline code, indented code, and fenced code before scanning and rewriting', () => {
    const notePath = `${VAULT_ROOT}/notes/doc.md`;
    const movedAsset = makeAsset('notes/assets/pic.png', false);
    const codeOnlyAsset = makeAsset('notes/assets/example.png', false);
    const { byAbs, byRel, byBase } = buildScanMaps([movedAsset, codeOnlyAsset]);

    const markdown = [
      'Inline code `![ex](./assets/pic.png)` and ``<img src="./assets/example.png">`` stay untouched.',
      '',
      'Link with inline code in label: [see `pic.png`](./assets/pic.png)',
      '',
      'Indented code block:',
      '',
      '    ![indented](./assets/pic.png)',
      '    <a href="./assets/example.png">link</a>',
      '',
      '\t![tab-indented](./assets/pic.png)',
      '',
      '```markdown',
      '![fenced](./assets/pic.png)',
      '![[example.png]]',
      '```',
      '',
      '> ```html',
      '> <img src="./assets/pic.png" />',
      '> ```',
      '',
      '- List item',
      '  - Nested item',
      '    ![real-in-list](./assets/pic.png)',
      '',
    ].join('\n');

    const refs = scanNoteReferences(markdown, notePath, VAULT_ROOT, byAbs, byRel, byBase);
    // `example.png` appears only in code regions, so it is NOT referenced
    expect(Array.from(refs)).toEqual([movedAsset.path]);

    const masked = maskMarkdownCodeRegions(markdown);
    expect(masked).not.toContain('![indented]');
    expect(masked).not.toContain('![fenced]');
    expect(masked).toContain('![real-in-list](./assets/pic.png)');

    const { byOldAbs, byOldRel, byOldBase } = buildMovedMaps([{ oldAsset: movedAsset }]);
    const rewritten = rewriteNoteAssetLinks(
      markdown,
      notePath,
      VAULT_ROOT,
      byOldAbs,
      byOldRel,
      byOldBase
    );

    expect(rewritten).toContain('Inline code `![ex](./assets/pic.png)`');
    expect(rewritten).toContain('[see `pic.png`](../assets/pic.png)');
    expect(rewritten).toContain('    ![indented](./assets/pic.png)');
    expect(rewritten).toContain('\t![tab-indented](./assets/pic.png)');
    expect(rewritten).toContain('```markdown\n![fenced](./assets/pic.png)');
    expect(rewritten).toContain('> <img src="./assets/pic.png" />');
    expect(rewritten).toContain('    ![real-in-list](../assets/pic.png)');
  });

  it('treats assets as referenced when parsing is uncertain and refuses ambiguous shortest-name renames', () => {
    const notePath = `${VAULT_ROOT}/notes/broken.md`;
    const fenceAsset = makeAsset('assets/trapped.png', true);
    const brokenLinkAsset = makeAsset('assets/unclosed (1).png', true);
    const brokenHtmlAsset = makeAsset('assets/partial.jpg', true);
    const unbalancedParenAsset = makeAsset('assets/bad)file.png', true);
    const dupA = makeAsset('folderA/logo.png', false);
    const dupB = makeAsset('folderB/logo.png', false);
    const allAssets = [
      fenceAsset,
      brokenLinkAsset,
      brokenHtmlAsset,
      unbalancedParenAsset,
      dupA,
      dupB,
    ];
    const { byAbs, byRel, byBase } = buildScanMaps(allAssets);

    const uncertainMarkdown = [
      '![broken](./assets/unclosed (1).png',
      '![unbalanced](./assets/bad)file.png)',
      '<img src="./assets/partial.jpg"',
      '![[logo.png]]',
      '```markdown',
      '![inside-unclosed-fence](../assets/trapped.png)',
    ].join('\n');

    const refs = scanNoteReferences(
      uncertainMarkdown,
      notePath,
      VAULT_ROOT,
      byAbs,
      byRel,
      byBase
    );
    // Every asset in uncertain syntax + BOTH duplicate basename candidates are protected
    expect(Array.from(refs).sort()).toEqual(allAssets.map((a) => a.path).sort());

    // Ambiguous shortest-name wikilink must NOT be mis-renamed when moving only dupA
    const { byOldAbs, byOldRel, byOldBase } = buildMovedMaps([
      { oldAsset: dupA, destName: 'logo-2.png' },
    ]);
    const rewrittenAmbiguous = rewriteNoteAssetLinks(
      '![[logo.png]]\n',
      notePath,
      VAULT_ROOT,
      byOldAbs,
      byOldRel,
      byOldBase,
      new Set(['logo.png'])
    );
    expect(rewrittenAmbiguous).toBe('![[logo.png]]\n');
  });

  it('exports pure helpers with accurate span extraction for links, srcset, and CSS url()', () => {
    const { links } = extractMarkdownInlineLinks(
      '![a](./img (1).png "cap") and ![b](<./img (2).png>)'
    );
    expect(links.map((l) => l.rawPath)).toEqual(['./img (1).png', './img (2).png']);

    const srcset = parseSrcsetAttribute('./a,b.png 1x, ./c (1).png 2x');
    expect(srcset[0]?.url).toBe('./a,b.png');
    expect(srcset[1]?.fallbackUrl).toBe('./c (1).png');

    const css = extractCssUrlRanges(
      '/* url(./ignored.png) */ background: url(&quot;./bg.png&quot;), url(./fg.svg);'
    );
    expect(css.urls.map((u) => u.rawUrl)).toEqual(['./bg.png', './fg.svg']);
  });

  it('runs async tasks with bounded concurrency (6) while preserving order', async () => {
    expect(ASSET_READ_CONCURRENCY).toBe(6);
    const items = Array.from({ length: 20 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await runWithConcurrency(items, ASSET_READ_CONCURRENCY, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 4));
      inFlight -= 1;
      return item * 2;
    });

    expect(maxInFlight).toBe(6);
    expect(results).toEqual(items.map((i) => i * 2));
  });
});

describe('AssetManagerModal component safety and concurrency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('bounds concurrent IPC note reads to 6 and never classifies parenthesized referenced assets as unused', async () => {
    const parensAsset = makeAsset('assets/screenshot (1).png', true);
    const trulyUnused = makeAsset('assets/orphan.png', true);

    const noteNodes: TreeNode[] = Array.from({ length: 14 }, (_, i) => ({
      name: `note-${i}.md`,
      path: `${VAULT_ROOT}/note-${i}.md`,
      isDir: false,
      isMarkdown: true,
    }));

    let inFlight = 0;
    let peakInFlight = 0;

    vi.mocked(bridge.listVaultAssets).mockResolvedValue([parensAsset, trulyUnused]);
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const content =
        path === noteNodes[0].path
          ? '![Screen](./assets/screenshot (1).png)\n'
          : '# Empty note\n';
      return { path, content, sha256: `sha-${path}` };
    });

    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      vaultName: 'Vault',
      tree: noteNodes,
      activePath: null,
      content: '',
      tabDocs: {},
      isDirty: false,
      externalConflict: null,
      refreshTree: vi.fn(async () => undefined),
    } as unknown as Partial<VaultState>);

    render(<AssetManagerModal open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('screenshot (1).png')).toBeTruthy();
      expect(screen.getByText('orphan.png')).toBeTruthy();
    });

    expect(peakInFlight).toBeLessThanOrEqual(ASSET_READ_CONCURRENCY);
    expect(peakInFlight).toBe(ASSET_READ_CONCURRENCY);

    // Only orphan.png is in the Unused tab; screenshot (1).png is referenced
    expect(screen.getByRole('tab', { name: '未引用 (1)' })).toBeTruthy();
  });

  it('refuses to mark or delete assets as unused when any note fails to read, and re-verifies before deleting', async () => {
    const assetA = makeAsset('assets/keep-me.png', true);
    const assetB = makeAsset('assets/orphan.png', true);
    const note1: TreeNode = {
      name: 'note1.md',
      path: `${VAULT_ROOT}/note1.md`,
      isDir: false,
      isMarkdown: true,
    };
    const note2: TreeNode = {
      name: 'note2.md',
      path: `${VAULT_ROOT}/note2.md`,
      isDir: false,
      isMarkdown: true,
    };

    // Case 1: unreadable note blocks unused classification
    vi.mocked(bridge.listVaultAssets).mockResolvedValue([assetA]);
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      if (path === note2.path) {
        throw new Error('EACCES: cannot read iCloud placeholder');
      }
      return { path, content: '# No links\n', sha256: 'sha-1' };
    });

    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      vaultName: 'Vault',
      tree: [note1, note2],
      activePath: null,
      content: '',
      tabDocs: {},
      isDirty: false,
      externalConflict: null,
      refreshTree: vi.fn(async () => undefined),
    } as unknown as Partial<VaultState>);

    const { unmount } = render(<AssetManagerModal open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('keep-me.png')).toBeTruthy();
    });
    expect(screen.getByRole('tab', { name: '未引用 (0)' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /清理未引用附件/ })).toBeNull();

    unmount();

    // Case 2: asset becomes referenced externally before clicking confirm delete -> must NOT delete it
    let note1DiskContent = '# Initial\n';
    vi.mocked(bridge.listVaultAssets).mockResolvedValue([assetA, assetB]);
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => ({
      path,
      content: path === note1.path ? note1DiskContent : '# Empty\n',
      sha256: 'sha-ok',
    }));
    vi.mocked(bridge.deleteVaultEntry).mockClear();

    render(<AssetManagerModal open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '未引用 (2)' })).toBeTruthy();
    });

    // External edit adds a reference to keep-me.png before user confirms cleanup
    note1DiskContent = '---\ncover: ./assets/keep-me.png\n---\n';

    fireEvent.click(screen.getByRole('button', { name: '清理未引用附件 (2)' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移入废纸篓 (2)' }));

    await waitFor(() => {
      expect(bridge.deleteVaultEntry).toHaveBeenCalledTimes(1);
      expect(bridge.deleteVaultEntry).toHaveBeenCalledWith(assetB.path);
    });
    expect(bridge.deleteVaultEntry).not.toHaveBeenCalledWith(assetA.path);
  });

  it('reads affected notes during scattered asset consolidation with bounded concurrency (6)', async () => {
    const scattered = makeAsset('sub/assets/shared (1).png', false);
    const notes: TreeNode[] = Array.from({ length: 12 }, (_, i) => ({
      name: `doc-${i}.md`,
      path: `${VAULT_ROOT}/sub/doc-${i}.md`,
      isDir: false,
      isMarkdown: true,
    }));

    let inFlight = 0;
    let peakInFlight = 0;

    vi.mocked(bridge.listVaultAssets).mockResolvedValue([scattered]);
    vi.mocked(bridge.readDocument).mockImplementation(async (path: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 4));
      inFlight -= 1;
      return {
        path,
        content: '![Shared](./assets/shared (1).png)\n',
        sha256: `sha-${path}`,
      };
    });

    useVaultStore.setState({
      vaultPath: VAULT_ROOT,
      vaultName: 'Vault',
      tree: [{ name: 'sub', path: `${VAULT_ROOT}/sub`, isDir: true, children: notes }],
      activePath: null,
      content: '',
      tabDocs: {},
      isDirty: false,
      externalConflict: null,
      refreshTree: vi.fn(async () => undefined),
    } as unknown as Partial<VaultState>);

    render(<AssetManagerModal open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('shared (1).png')).toBeTruthy();
    });

    // Reset counters before triggering consolidation preflight
    inFlight = 0;
    peakInFlight = 0;
    vi.mocked(bridge.writeDocumentAtomic).mockClear();

    fireEvent.click(screen.getByRole('button', { name: /一键归集到根目录 assets\// }));

    await waitFor(() => {
      expect(bridge.writeDocumentAtomic).toHaveBeenCalledTimes(12);
    });

    expect(peakInFlight).toBeLessThanOrEqual(ASSET_READ_CONCURRENCY);
    expect(peakInFlight).toBe(ASSET_READ_CONCURRENCY);
    expect(bridge.writeDocumentAtomic).toHaveBeenCalledWith(
      notes[0].path,
      '![Shared](../assets/shared%20(1).png)\n',
      `sha-${notes[0].path}`
    );
    // Let the refresh after consolidation settle before the environment goes away.
    expect(await screen.findByText(/已归集 \d+ 个附件/)).toBeTruthy();
  });
});
