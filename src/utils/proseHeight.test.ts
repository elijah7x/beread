import { describe, expect, it } from 'vitest';
import { CALLOUT_NAME_SET, MATH_FENCE_LANGS } from '../editor/syntaxSpecs';
import { estimateProseHeight } from './proseHeight';

describe('estimateProseHeight', () => {
  it('returns 0 for empty or whitespace-only input', () => {
    expect(estimateProseHeight('')).toBe(0);
    expect(estimateProseHeight('   \n\n\t  \n')).toBe(0);
  });

  it('estimates a single paragraph line and respects breaks: true within a paragraph', () => {
    const oneLine = estimateProseHeight('Hello world');
    expect(oneLine).toBeCloseTo(24.75, 2);

    const twoLinesInOnePara = estimateProseHeight('First line\nSecond line');
    expect(twoLinesInOnePara).toBeCloseTo(oneLine * 2, 2);
    expect(twoLinesInOnePara).toBeGreaterThan(oneLine);

    const twoParagraphs = estimateProseHeight('First line\n\nSecond line');
    expect(twoParagraphs).toBeCloseTo(oneLine * 2 + 18, 2);
    expect(twoParagraphs).toBeGreaterThan(twoLinesInOnePara);
  });

  it('wraps CJK paragraphs at about 46 characters per line and Latin paragraphs later', () => {
    const oneLine = estimateProseHeight('字');

    expect(estimateProseHeight('字'.repeat(46))).toBeCloseTo(oneLine, 2);
    expect(estimateProseHeight('字'.repeat(47))).toBeCloseTo(oneLine * 2, 2);
    expect(estimateProseHeight('字'.repeat(92))).toBeCloseTo(oneLine * 2, 2);
    expect(estimateProseHeight('字'.repeat(93))).toBeCloseTo(oneLine * 3, 2);

    // 47 Latin chars still easily fit on one line; 200 Latin chars wrap but fewer lines than CJK
    expect(estimateProseHeight('a'.repeat(47))).toBeCloseTo(oneLine, 2);
    expect(estimateProseHeight('hello world '.repeat(6))).toBeCloseTo(oneLine, 2);

    const longLatin = estimateProseHeight('hello world '.repeat(17));
    const longCjk = estimateProseHeight('字'.repeat(204));
    expect(longLatin).toBeGreaterThan(oneLine);
    expect(longCjk).toBeGreaterThan(longLatin);
  });

  it('ignores hidden inline Markdown syntax such as link targets, reference labels, wikilink targets, and emphasis', () => {
    const plain = estimateProseHeight('Click here');
    const longUrl = `https://example.com/${'very-long-segment/'.repeat(40)}`;
    const longRef = 'long-reference-label-'.repeat(20);
    const longTarget = `${'Deep/Folder/'.repeat(30)}Target Note`;

    expect(estimateProseHeight(`[Click here](${longUrl})`)).toBeCloseTo(plain, 2);
    expect(estimateProseHeight(`[Click here][${longRef}]`)).toBeCloseTo(plain, 2);
    expect(estimateProseHeight(`[[${longTarget}|Click here]]`)).toBeCloseTo(plain, 2);
    expect(estimateProseHeight('**Click** *here*')).toBeCloseTo(plain, 2);
    expect(estimateProseHeight(`See ![icon](${longUrl}pic.png) now`)).toBeCloseTo(
      plain,
      2
    );
  });

  it('scales headings by level, supports setext headings, and collapses vertical margins', () => {
    const h1 = estimateProseHeight('# Heading');
    const h2 = estimateProseHeight('## Heading');
    const h3 = estimateProseHeight('### Heading');
    const h4 = estimateProseHeight('#### Heading');
    const h5 = estimateProseHeight('##### Heading');
    const h6 = estimateProseHeight('###### Heading');

    expect(h1).toBeCloseTo(28 * 1.28, 2);
    expect(h2).toBeCloseTo(25 * 1.32, 2);
    expect(h3).toBeCloseTo(21 * 1.36, 2);
    expect(h4).toBeCloseTo(18 * 1.42, 2);
    expect(h5).toBeCloseTo(16 * 1.5, 2);
    expect(h6).toBeCloseTo(15 * 1.55, 2);

    expect(h1).toBeGreaterThan(h2);
    expect(h2).toBeGreaterThan(h3);
    expect(h3).toBeGreaterThan(h4);
    expect(h4).toBeGreaterThan(h5);
    expect(h5).toBeGreaterThan(h6);

    expect(estimateProseHeight('Heading\n===')).toBeCloseTo(h1, 2);
    expect(estimateProseHeight('Heading\n---')).toBeCloseTo(h2, 2);

    // Paragraph (mb 18) followed by H1 (mt 42) collapses to 42, not 18 + 42
    const para = estimateProseHeight('Intro');
    expect(estimateProseHeight('Intro\n\n# Heading')).toBeCloseTo(
      para + 42 + h1,
      2
    );
  });

  it('handles bullet, ordered, task, loose, and nested lists', () => {
    const tight = estimateProseHeight('- one\n- two\n- three');
    const loose = estimateProseHeight('- one\n\n- two\n\n- three');
    expect(tight).toBeCloseTo(24.75 * 3 + 8 * 2, 2);
    expect(loose).toBeCloseTo(24.75 * 3 + 12 * 2, 2);
    expect(loose).toBeGreaterThan(tight);

    const tasks = estimateProseHeight('- [ ] todo\n- [x] done');
    expect(tasks).toBeCloseTo(estimateProseHeight('- todo\n- done'), 2);

    // 44 CJK chars fit on one line at depth 0 (668px) but wrap at depth 2 (620px)
    const cjk44 = '字'.repeat(44);
    const topLevelItem = estimateProseHeight(`- ${cjk44}`);
    expect(topLevelItem).toBeCloseTo(24.75, 2);

    const nestedShort = estimateProseHeight('- parent\n  - child\n    - leaf');
    const nestedWrapped = estimateProseHeight(
      `- parent\n  - child\n    - ${cjk44}`
    );
    expect(nestedWrapped - nestedShort).toBeCloseTo(24.75, 2);

    // Lead-in paragraph before a list uses the smaller 8px gap
    expect(estimateProseHeight('Lead-in:\n\n- item')).toBeCloseTo(
      24.75 + 8 + 24.75,
      2
    );
  });

  it('estimates tables with five rows and accounts for cell wrapping', () => {
    const fiveRowTable = [
      '| Name | Role | Notes |',
      '| --- | --- | --- |',
      '| A | Dev | ok |',
      '| B | PM | ok |',
      '| C | QA | ok |',
      '| D | Ops | ok |',
    ].join('\n');

    // 5 rows * (20px line + 16px vertical padding) + 1px thead border + 3 * 0.5px tbody borders
    const baseHeight = estimateProseHeight(fiveRowTable);
    expect(baseHeight).toBeCloseTo(5 * 36 + 1 + 1.5, 2);

    const wrappedTable = [
      '| Name | Role | Notes |',
      '| --- | --- | --- |',
      `| A | Dev | ${'字'.repeat(30)} |`,
      '| B | PM | ok |',
      '| C | QA | ok |',
      '| D | Ops | ok |',
    ].join('\n');
    expect(estimateProseHeight(wrappedTable)).toBeGreaterThan(baseHeight);
  });

  it('grows code blocks linearly per line without wrapping', () => {
    const oneLineCode = estimateProseHeight('```ts\nconst x = 1;\n```');
    const longSingleLineCode = estimateProseHeight(
      `\`\`\`ts\n${'x'.repeat(500)}\n\`\`\``
    );
    expect(longSingleLineCode).toBeCloseTo(oneLineCode, 2);

    const fiveLineCode = estimateProseHeight(
      '```ts\na\nb\nc\nd\ne\n```'
    );
    expect(fiveLineCode - oneLineCode).toBeCloseTo(4 * 20, 2);

    // Long code blocks have no max-height cap in styles
    const hundredLineCode = estimateProseHeight(
      `\`\`\`\n${'line\n'.repeat(100)}\`\`\``
    );
    expect(hundredLineCode - oneLineCode).toBeCloseTo(99 * 20, 2);

    const indentedCode = estimateProseHeight('    a\n    b\n    c');
    expect(indentedCode).toBeCloseTo(2 + 28 + 3 * 20, 2);
  });

  it('estimates blockquotes and collapsed vs expanded callouts', () => {
    const titleOnlyCollapsed = estimateProseHeight('> [!note]- Summary');
    const collapsedWithBody = estimateProseHeight(
      '> [!note]- Summary\n> Body line 1\n> Body line 2\n> Body line 3'
    );
    expect(collapsedWithBody).toBeCloseTo(titleOnlyCollapsed, 2);
    expect(collapsedWithBody).toBeCloseTo(26 + 13 * 1.35, 2);

    const expanded = estimateProseHeight(
      '> [!note]+ Summary\n> Body line 1\n> Body line 2'
    );
    expect(expanded).toBeGreaterThan(collapsedWithBody);

    const plainQuote = estimateProseHeight('> Quoted text');
    expect(plainQuote).toBeCloseTo(8 + 24.75, 2);
  });

  it('estimates horizontal rules, display math, mermaid fences, images, and embeds', () => {
    expect(estimateProseHeight('---')).toBeCloseTo(14, 2);
    expect(estimateProseHeight('$$\nE = mc^2\n$$')).toBeCloseTo(24 + 28, 2);
    expect(estimateProseHeight('```mermaid\ngraph TD\n  A --> B\n```')).toBeCloseTo(
      260,
      2
    );
    expect(estimateProseHeight('![diagram](diagram.png)')).toBeCloseTo(300, 2);
    expect(estimateProseHeight('![[Linked Note]]')).toBeCloseTo(180, 2);
  });

  it('adds zero height for footnote definitions, link reference definitions, and comments', () => {
    const invisibleOnly = [
      '[^1]: Footnote body',
      '  continuation line',
      '',
      '[ref]: https://example.com "Title"',
      '',
      '<!-- single line HTML comment -->',
      '',
      '<!--',
      'multi-line HTML comment',
      '-->',
      '',
      '%% single line obsidian comment %%',
      '',
      '%%',
      'multi-line obsidian comment',
      '%%',
    ].join('\n');
    expect(estimateProseHeight(invisibleOnly)).toBe(0);

    const baseline = estimateProseHeight('Alpha\n\nBeta');
    const withInvisible = estimateProseHeight(
      [
        'Alpha',
        '',
        '<!-- hidden -->',
        '',
        '%% hidden %%',
        '',
        '[^fn]: hidden footnote',
        '',
        '[link]: https://example.com',
        '',
        'Beta',
      ].join('\n')
    );
    expect(withInvisible).toBeCloseTo(baseline, 2);
  });

  it('scales wrapped prose height with columnWidth while keeping code blocks unchanged', () => {
    const latinPara = 'hello world '.repeat(6);
    const cjkPara = '字'.repeat(30);
    expect(estimateProseHeight(latinPara, 360)).toBeGreaterThan(
      estimateProseHeight(latinPara)
    );
    expect(estimateProseHeight(cjkPara, 360)).toBeGreaterThan(
      estimateProseHeight(cjkPara)
    );
    expect(estimateProseHeight(cjkPara, 40)).toBeCloseTo(
      estimateProseHeight(cjkPara, 120),
      2
    );

    const codeBlock = `\`\`\`ts\n${'const value = 1234567890; '.repeat(12)}\n\`\`\``;
    expect(estimateProseHeight(codeBlock, 360)).toBeCloseTo(
      estimateProseHeight(codeBlock),
      2
    );
  });

  it('handles a 3 MB Markdown input in under 500 ms', () => {
    const sampleBlock = [
      '## Section Heading 章节标题',
      '',
      '这是一段包含**加粗**、[链接](https://example.com/a/very/long/url/path)与[[Vault/Folder/Target|别名]]的中文段落，用来测试长文档单遍扫描的性能与换行估算。',
      '',
      'This is an English paragraph with *emphasis*, `inline code`, and a [reference][ref-1] to verify mixed Latin text throughput.',
      '',
      '- First item',
      '  - Nested item with more text',
      '- [x] Completed task',
      '',
      '> [!tip]- Collapsed callout',
      '> Hidden body line',
      '',
      '```ts',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '```',
      '',
      '| Col A | Col B | Col C |',
      '| --- | --- | --- |',
      '| Alpha | Beta | Gamma |',
      '| Delta | Epsilon | Zeta |',
      '',
      '<!-- comment -->',
      '%% obsidian comment %%',
      '[ref-1]: https://example.com',
      '',
    ].join('\n');

    const repeatCount = Math.ceil(3_100_000 / sampleBlock.length);
    const largeDoc = sampleBlock.repeat(repeatCount);
    expect(largeDoc.length).toBeGreaterThanOrEqual(3_000_000);

    const start = performance.now();
    const height = estimateProseHeight(largeDoc);
    const elapsed = performance.now() - start;

    expect(height).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(500);
  });

  it('recognizes all shared CALLOUT_NAME_SET names and MATH_FENCE_LANGS fences', () => {
    const noteCollapsed = estimateProseHeight('> [!note]-\n> hidden line 1\n> hidden line 2');
    for (const name of CALLOUT_NAME_SET) {
      const collapsed = estimateProseHeight(`> [!${name}]-\n> hidden line 1\n> hidden line 2`);
      const expanded = estimateProseHeight(`> [!${name}]+\n> visible line 1\n> visible line 2`);
      expect(collapsed).toBeCloseTo(noteCollapsed, 2);
      expect(expanded).toBeGreaterThan(collapsed);
    }

    const mathHeight = estimateProseHeight('```math\na + b = c\n```');
    const plainCodeHeight = estimateProseHeight('```ts\na + b = c\n```');
    expect(mathHeight).not.toBeCloseTo(plainCodeHeight, 2);
    for (const lang of MATH_FENCE_LANGS) {
      expect(estimateProseHeight(`\`\`\`${lang}\na + b = c\n\`\`\``)).toBeCloseTo(
        mathHeight,
        2
      );
    }
  });
});
