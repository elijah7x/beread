import { describe, expect, it } from 'vitest';
import {
  FRONTMATTER_RE,
  extractFrontmatterKeys,
  extractFrontmatterMeta,
  summarizeFrontmatterMeta,
} from './frontmatter';

describe('FRONTMATTER_RE and delimiter boundaries', () => {
  it('handles LF, CRLF, leading BOM, trailing spaces/tabs, and ... terminator', () => {
    const crlfDoc = '---\r\ntitle: CRLF Note\r\nberead_width: wide\r\n---\r\n# Body\r\n';
    expect(crlfDoc.replace(FRONTMATTER_RE, '')).toBe('# Body\r\n');
    expect(extractFrontmatterMeta(crlfDoc)).toEqual({
      title: 'CRLF Note',
      width: 'wide',
    });
    expect(summarizeFrontmatterMeta(crlfDoc)).toEqual({
      hasFrontmatter: true,
      title: 'CRLF Note',
      width: 'wide',
      keys: ['title', 'beread_width'],
      aliases: [],
    });

    const bomLfDoc = '\uFEFF---\ntitle: BOM Note\nberead_width: full\n---\nBody';
    expect(bomLfDoc.replace(FRONTMATTER_RE, '')).toBe('Body');
    expect(extractFrontmatterMeta(bomLfDoc)).toEqual({
      title: 'BOM Note',
      width: 'full',
    });
    expect(summarizeFrontmatterMeta(bomLfDoc)).toEqual({
      hasFrontmatter: true,
      title: 'BOM Note',
      width: 'full',
      keys: ['title', 'beread_width'],
      aliases: [],
    });

    const bomCrlfDoc = '\uFEFF---\r\ntitle: BOM CRLF\r\n---\r\nBody';
    expect(bomCrlfDoc.replace(FRONTMATTER_RE, '')).toBe('Body');
    expect(extractFrontmatterMeta(bomCrlfDoc)).toEqual({ title: 'BOM CRLF' });

    const spacedDelims = '---   \t\ntitle: Spaced\n---  \t \nBody';
    expect(spacedDelims.replace(FRONTMATTER_RE, '')).toBe('Body');
    expect(extractFrontmatterMeta(spacedDelims)).toEqual({ title: 'Spaced' });
    expect(summarizeFrontmatterMeta(spacedDelims)).toEqual({
      hasFrontmatter: true,
      title: 'Spaced',
      keys: ['title'],
      aliases: [],
    });

    const dotTermLf = '---\ntitle: Dot End\n...\nBody';
    expect(dotTermLf.replace(FRONTMATTER_RE, '')).toBe('Body');
    expect(extractFrontmatterMeta(dotTermLf)).toEqual({ title: 'Dot End' });
    expect(summarizeFrontmatterMeta(dotTermLf)).toEqual({
      hasFrontmatter: true,
      title: 'Dot End',
      keys: ['title'],
      aliases: [],
    });

    const dotTermEof = '---\ntitle: Dot EOF\n...';
    expect(dotTermEof.replace(FRONTMATTER_RE, '')).toBe('');
    expect(extractFrontmatterMeta(dotTermEof)).toEqual({ title: 'Dot EOF' });

    const dotTermCrlfSpaced = '---  \r\ntitle: Dot CRLF\r\n...\t \r\nBody';
    expect(dotTermCrlfSpaced.replace(FRONTMATTER_RE, '')).toBe('Body');
    expect(extractFrontmatterMeta(dotTermCrlfSpaced)).toEqual({
      title: 'Dot CRLF',
    });
  });

  it('handles empty frontmatter without swallowing following content or later horizontal rules', () => {
    const emptyCases = [
      '---\n---',
      '---\n---\nBody',
      '---\r\n---\r\nBody',
      '\uFEFF---\n---',
      '---\n\n---\nBody',
      '---\n   \n# comment only\n---\nBody',
      '---\n...',
      '---   \n...   \nBody',
    ];

    for (const doc of emptyCases) {
      expect(FRONTMATTER_RE.test(doc)).toBe(true);
      expect(extractFrontmatterMeta(doc)).toEqual({});
      expect(summarizeFrontmatterMeta(doc)).toEqual({
        hasFrontmatter: true,
        keys: [],
        aliases: [],
      });
    }

    const emptyBeforeHr = '---\n---\n\n# Heading\n\n---\nAfter HR';
    expect(emptyBeforeHr.replace(FRONTMATTER_RE, '')).toBe(
      '\n# Heading\n\n---\nAfter HR'
    );
    expect(summarizeFrontmatterMeta(emptyBeforeHr)).toEqual({
      hasFrontmatter: true,
      keys: [],
      aliases: [],
    });

    const emptyDotBeforeHr = '---\n...\n# Heading\n---\nAfter HR';
    expect(emptyDotBeforeHr.replace(FRONTMATTER_RE, '')).toBe(
      '# Heading\n---\nAfter HR'
    );
    expect(summarizeFrontmatterMeta(emptyDotBeforeHr)).toEqual({
      hasFrontmatter: true,
      keys: [],
      aliases: [],
    });
  });

  it('treats unterminated frontmatter as no frontmatter and preserves the document', () => {
    const unterminatedCases = [
      '---',
      '---\n',
      '---\ntitle: Unterminated',
      '---\ntitle: Unterminated\n# Heading\nBody paragraph',
      '---\ntitle: Unterminated\n---extra\nBody',
      '---\ntitle: Unterminated\n----\nBody',
      '---\ntitle: Unterminated\n  ---\nBody',
      '\uFEFF---\r\ntitle: Unterminated\r\nBody',
    ];

    for (const doc of unterminatedCases) {
      expect(FRONTMATTER_RE.test(doc)).toBe(false);
      expect(doc.replace(FRONTMATTER_RE, '')).toBe(doc);
      expect(extractFrontmatterMeta(doc)).toEqual({});
      expect(summarizeFrontmatterMeta(doc)).toEqual({
        hasFrontmatter: false,
        keys: [],
        aliases: [],
      });
    }
  });

  it('keeps Obsidian-compatible leading --- requirement', () => {
    const nonLeadingCases = [
      '\n---\ntitle: Blank Line Before\n---\nBody',
      ' ---\ntitle: Space Before\n---\nBody',
      '# Heading\n---\ntitle: After Heading\n---\nBody',
      '...\ntitle: Dot Opener\n...\nBody',
      '----\ntitle: Four Dashes\n----\nBody',
    ];

    for (const doc of nonLeadingCases) {
      expect(FRONTMATTER_RE.test(doc)).toBe(false);
      expect(extractFrontmatterMeta(doc)).toEqual({});
      expect(summarizeFrontmatterMeta(doc)).toEqual({
        hasFrontmatter: false,
        keys: [],
        aliases: [],
      });
    }
  });
});

describe('YAML block-scalar parsing characterization', () => {
  it('parses literal block scalars (|, |-, |+) consistently across meta, keys, and summary', () => {
    const yamlBody = [
      'title: |',
      '  First Line',
      '    Indented Line',
      '',
      '  Third Line',
      'beread_width: |-',
      '  wide',
      'notes: |+ # trailing comment',
      '  fake_key: should not appear',
      '  another_fake: nope',
      'author: Alice',
    ].join('\n');
    const doc = `---\n${yamlBody}\n---\nBody`;

    expect(extractFrontmatterMeta(doc)).toEqual({
      title: 'First Line\n  Indented Line\n\nThird Line',
      width: 'wide',
    });
    expect(extractFrontmatterKeys(yamlBody)).toEqual([
      'title',
      'beread_width',
      'notes',
      'author',
    ]);
    expect(summarizeFrontmatterMeta(doc)).toEqual({
      hasFrontmatter: true,
      title: 'First Line\n  Indented Line\n\nThird Line',
      width: 'wide',
      keys: ['title', 'beread_width', 'notes', 'author'],
      aliases: [],
    });
  });

  it('parses folded block scalars (>, >-2) consistently across meta, keys, and summary', () => {
    const yamlBody = [
      'title: >',
      '  Folded',
      '  Title',
      'aliases: >-2 # folded alias',
      '  Alpha',
      '  Beta',
      'tags: [a, b]',
    ].join('\n');
    const doc = `---\n${yamlBody}\n---\nBody`;

    expect(extractFrontmatterMeta(doc)).toEqual({
      title: 'Folded Title',
    });
    expect(extractFrontmatterKeys(yamlBody)).toEqual([
      'title',
      'aliases',
      'tags',
    ]);
    expect(summarizeFrontmatterMeta(doc)).toEqual({
      hasFrontmatter: true,
      title: 'Folded Title',
      keys: ['title', 'aliases', 'tags'],
      aliases: ['Alpha Beta'],
    });
  });

  it('matches current behavior for empty block scalars, shallower-indent termination, blank lines, and EOF', () => {
    const yamlBody = [
      'title: |',
      'beread_width: standard',
      'description: |',
      '    deep line',
      '  shallower line',
      'status: draft',
    ].join('\n');
    const doc = `---\n${yamlBody}\n---\n`;

    expect(extractFrontmatterMeta(doc)).toEqual({ width: 'standard' });
    expect(extractFrontmatterKeys(yamlBody)).toEqual([
      'title',
      'beread_width',
      'description',
      'status',
    ]);
    expect(summarizeFrontmatterMeta(doc)).toEqual({
      hasFrontmatter: true,
      width: 'standard',
      keys: ['title', 'beread_width', 'description', 'status'],
      aliases: [],
    });

    const crlfBlockDoc =
      '---\r\ntitle: |\r\n\r\n  Line A\r\n  Line B\r\n\r\n---\r\nBody';
    expect(extractFrontmatterMeta(crlfBlockDoc)).toEqual({
      title: 'Line A\nLine B',
    });
    expect(summarizeFrontmatterMeta(crlfBlockDoc)).toEqual({
      hasFrontmatter: true,
      title: 'Line A\nLine B',
      keys: ['title'],
      aliases: [],
    });

    const foldedBlankDoc = '---\ntitle: >\n  Part 1\n\n  Part 2\n---\n';
    expect(extractFrontmatterMeta(foldedBlankDoc)).toEqual({
      title: 'Part 1  Part 2',
    });
    expect(summarizeFrontmatterMeta(foldedBlankDoc)).toEqual({
      hasFrontmatter: true,
      title: 'Part 1  Part 2',
      keys: ['title'],
      aliases: [],
    });

    const eofBlockDoc = '---\ntitle: |\n  Only Block\n---';
    expect(extractFrontmatterMeta(eofBlockDoc)).toEqual({
      title: 'Only Block',
    });
    expect(extractFrontmatterKeys('title: |\n  Only Block')).toEqual(['title']);
    expect(summarizeFrontmatterMeta(eofBlockDoc)).toEqual({
      hasFrontmatter: true,
      title: 'Only Block',
      keys: ['title'],
      aliases: [],
    });
  });
});

describe('scalar, key, sequence, and alias parsing', () => {
  it('handles quoted scalars, inline comments, non-string keywords, and numbers', () => {
    expect(
      extractFrontmatterMeta(
        '---\ntitle: "Hello \\"World\\"" # trailing comment\nberead_width: \'full\'\n---\n'
      )
    ).toEqual({
      title: 'Hello "World"',
      width: 'full',
    });

    expect(
      extractFrontmatterMeta(
        "---\ntitle: 'It''s fine' # comment\n---\n"
      )
    ).toEqual({
      title: "It's fine",
    });

    expect(
      extractFrontmatterMeta('---\ntitle: C# Guide # note\n---\n')
    ).toEqual({
      title: 'C# Guide',
    });

    for (const nonString of ['null', '~', 'true', 'false', '.nan', '.inf', '42', '3.14']) {
      expect(
        extractFrontmatterMeta(`---\ntitle: ${nonString}\n---\n`)
      ).toEqual({});
    }
  });

  it('rejects top-level YAML sequences and extracts quoted and unique keys', () => {
    const seqDoc = '---\n- item1\n- item2\n---\nBody';
    expect(extractFrontmatterMeta(seqDoc)).toEqual({});
    expect(extractFrontmatterKeys('- item1\n- item2')).toEqual([]);
    expect(summarizeFrontmatterMeta(seqDoc)).toEqual({
      hasFrontmatter: true,
      keys: [],
      aliases: [],
    });

    expect(
      extractFrontmatterKeys(
        '"custom key": 1\n\'other\'\'s\': 2\nplain: 3\nplain: 4'
      )
    ).toEqual(['custom key', "other's", 'plain']);
  });

  it('deduplicates flow-array and block-sequence aliases while ignoring null/~ entries', () => {
    const flowDoc =
      '---\naliases: [A, "B, C", \'D\'\'s\', null, ~, A]\n---\nBody';
    expect(summarizeFrontmatterMeta(flowDoc)).toEqual({
      hasFrontmatter: true,
      keys: ['aliases'],
      aliases: ['A', 'B, C', "D's"],
    });

    const blockSeqDoc = [
      '---',
      'aliases:',
      '  # comment',
      '  - First',
      '',
      '  - "Second"',
      '  - First',
      'date: 2026-12-08',
      '---',
      'Body',
    ].join('\n');
    expect(summarizeFrontmatterMeta(blockSeqDoc)).toEqual({
      hasFrontmatter: true,
      keys: ['aliases', 'date'],
      aliases: ['First', 'Second'],
    });
  });
});
