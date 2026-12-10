import { describe, expect, it } from 'vitest';
import {
  BRACKET_INLINE_FIELD_RE,
  CALLOUT_HEADER_RE,
  CALLOUT_ICON_SVGS,
  CALLOUT_NAME_SET,
  CALLOUT_TYPES,
  CALLOUT_TYPE_KEYS,
  LINE_INLINE_FIELD_RE,
  MATH_FENCE_LANGS,
  PAREN_INLINE_FIELD_RE,
  TAG_BODY_RE,
  TAG_HAS_NON_DIGIT_RE,
  TAG_PRECEDING_RE,
  TAG_PRIORITY_RE,
  isValidInlineFieldKey,
  renderCalloutIconSvg,
  stripLeadingFrontmatterBlock,
} from './syntaxSpecs';

describe('syntaxSpecs', () => {
  it('defines all 27 callout types, 15 icon SVGs, and matching key/set structures', () => {
    expect(CALLOUT_TYPE_KEYS).toHaveLength(27);
    expect(CALLOUT_NAME_SET.size).toBe(27);
    expect(Object.keys(CALLOUT_ICON_SVGS)).toHaveLength(15);

    for (const key of CALLOUT_TYPE_KEYS) {
      expect(CALLOUT_NAME_SET.has(key)).toBe(true);
      const meta = CALLOUT_TYPES[key];
      expect(meta).toBeDefined();
      expect(CALLOUT_ICON_SVGS[meta.icon]).toContain('<svg ');
    }

    expect(CALLOUT_TYPES.tldr).toEqual({
      label: 'TL;DR',
      tone: 'abstract',
      icon: 'abstract',
    });
    expect(CALLOUT_TYPES.fail).toEqual({
      label: 'Fail',
      tone: 'danger',
      icon: 'failure',
    });
    expect(CALLOUT_TYPES.caution).toEqual({
      label: 'Caution',
      tone: 'danger',
      icon: 'caution',
    });
  });

  it('matches callout headers case-insensitively with longest-key-first precedence', () => {
    const failureMatch = '[!FAILURE]- Detailed reason'.match(CALLOUT_HEADER_RE);
    expect(failureMatch?.[1].toLowerCase()).toBe('failure');
    expect(failureMatch?.[2]).toBe('-');

    const failMatch = '[!fail]+ Quick fail'.match(CALLOUT_HEADER_RE);
    expect(failMatch?.[1].toLowerCase()).toBe('fail');
    expect(failMatch?.[2]).toBe('+');

    const bareMatch = '[!note]'.match(CALLOUT_HEADER_RE);
    expect(bareMatch?.[1].toLowerCase()).toBe('note');
    expect(bareMatch?.[2]).toBeUndefined();

    expect('[!unknown] Title'.match(CALLOUT_HEADER_RE)).toBeNull();
  });

  it('renders callout icon SVGs by callout type, alias, icon id, fallback, and optional className', () => {
    expect(renderCalloutIconSvg('summary')).toBe(CALLOUT_ICON_SVGS.abstract);
    expect(renderCalloutIconSvg('FAIL')).toBe(CALLOUT_ICON_SVGS.failure);
    expect(renderCalloutIconSvg('failure')).toBe(CALLOUT_ICON_SVGS.failure);
    expect(renderCalloutIconSvg('unknown-type')).toBe(CALLOUT_ICON_SVGS.note);
    expect(renderCalloutIconSvg('constructor')).toBe(CALLOUT_ICON_SVGS.note);

    const withClass = renderCalloutIconSvg('tip', 'beread-callout-icon');
    expect(withClass).toMatch(/^<svg class="beread-callout-icon" width="14"/);
    expect(withClass).toContain(CALLOUT_ICON_SVGS.tip.slice('<svg '.length));
  });

  it('exposes MATH_FENCE_LANGS and unified tag / inline-field regexes and validators', () => {
    expect(Array.from(MATH_FENCE_LANGS).sort()).toEqual([
      'katex',
      'latex',
      'math',
      'tex',
    ]);

    expect(TAG_PRECEDING_RE.test(' ')).toBe(true);
    expect(TAG_PRECEDING_RE.test('*')).toBe(true);
    expect(TAG_PRECEDING_RE.test('（')).toBe(true);
    expect(TAG_PRECEDING_RE.test('a')).toBe(false);

    const tagSource = 'see #roadmap/v2 and #产品/体验';
    TAG_BODY_RE.lastIndex = 5;
    expect(TAG_BODY_RE.exec(tagSource)?.[1]).toBe('roadmap/v2');
    TAG_BODY_RE.lastIndex = 21;
    expect(TAG_BODY_RE.exec(tagSource)?.[1]).toBe('产品/体验');

    expect(TAG_HAS_NON_DIGIT_RE.test('123')).toBe(false);
    expect(TAG_HAS_NON_DIGIT_RE.test('v2')).toBe(true);
    expect(TAG_PRIORITY_RE.test('P0')).toBe(true);
    expect(TAG_PRIORITY_RE.test('p3')).toBe(true);
    expect(TAG_PRIORITY_RE.test('p4')).toBe(false);

    const lineMatch = '  stage:: review'.match(LINE_INLINE_FIELD_RE);
    expect(lineMatch?.[1]).toBe('  ');
    expect(lineMatch?.[2]).toBe('stage');
    expect(lineMatch?.[3]).toBe('review');

    const inlineLine = 'prefix [status:: ready] and (owner:: core)';
    BRACKET_INLINE_FIELD_RE.lastIndex = inlineLine.indexOf('[');
    const bracketMatch = BRACKET_INLINE_FIELD_RE.exec(inlineLine);
    expect(bracketMatch?.[1]).toBe('status');
    expect(bracketMatch?.[2]).toBe('ready');

    PAREN_INLINE_FIELD_RE.lastIndex = inlineLine.indexOf('(');
    const parenMatch = PAREN_INLINE_FIELD_RE.exec(inlineLine);
    expect(parenMatch?.[1]).toBe('owner');
    expect(parenMatch?.[2]).toBe('core');

    expect(isValidInlineFieldKey('status')).toBe(true);
    expect(isValidInlineFieldKey('  owner  ')).toBe(true);
    expect(isValidInlineFieldKey('')).toBe(false);
    expect(isValidInlineFieldKey('   ')).toBe(false);
    expect(isValidInlineFieldKey('a'.repeat(65))).toBe(false);
    expect(isValidInlineFieldKey('https://example.com')).toBe(false);
    expect(isValidInlineFieldKey('a::b')).toBe(false);
  });

  it('strips leading YAML frontmatter closed by --- or ... across LF, CRLF, BOM, and empty blocks', () => {
    expect(stripLeadingFrontmatterBlock('---\ntitle: Test\n---\nBody')).toBe('Body');
    expect(stripLeadingFrontmatterBlock('---\ntitle: Test\n...\nBody')).toBe('Body');
    expect(stripLeadingFrontmatterBlock('---\r\ntitle: Test\r\n---\r\nBody')).toBe('Body');
    expect(stripLeadingFrontmatterBlock('---\r\ntitle: Test\r\n...\r\nBody')).toBe('Body');
    expect(stripLeadingFrontmatterBlock('\uFEFF---\ntitle: BOM\n...\nBody')).toBe('Body');
    expect(stripLeadingFrontmatterBlock('---\n---\nAfter empty')).toBe('After empty');
    expect(stripLeadingFrontmatterBlock('---\ntitle: EOF\n...')).toBe('');

    const unclosed = '---\ntitle: Unclosed\nBody';
    expect(stripLeadingFrontmatterBlock(unclosed)).toBe(unclosed);

    const thematicBreak = 'Body\n---\nMore';
    expect(stripLeadingFrontmatterBlock(thematicBreak)).toBe(thematicBreak);
  });
});
