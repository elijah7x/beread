export type CalloutTone =
  | 'note'
  | 'info'
  | 'abstract'
  | 'tip'
  | 'success'
  | 'question'
  | 'warning'
  | 'important'
  | 'danger'
  | 'example'
  | 'quote';

export type CalloutIconId =
  | 'note'
  | 'info'
  | 'todo'
  | 'abstract'
  | 'tip'
  | 'success'
  | 'question'
  | 'warning'
  | 'important'
  | 'caution'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

export interface CalloutMeta {
  label: string;
  tone: CalloutTone;
  icon: CalloutIconId;
}

const svgIcon = (body: string, sw = '1.5'): string =>
  `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const CALLOUT_ICON_SVGS: Record<CalloutIconId, string> = {
  note: svgIcon('<path d="M11.5 2.5a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.9-7.7Z"/>'),
  info: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M8 7.5v3.5"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/>'),
  todo: svgIcon('<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path d="M5.2 8.2 7.1 10.1 11 6"/>'),
  abstract: svgIcon('<rect x="2.5" y="2.25" width="11" height="11.5" rx="2"/><path d="M5.25 5.5h5.5M5.25 8h5.5M5.25 10.5h3.5"/>'),
  tip: svgIcon('<path d="M8 2.25a4 4 0 0 0-2.25 7.3V11a1 1 0 0 0 1 1h2.5a1 1 0 0 0 1-1V9.55A4 4 0 0 0 8 2.25Z"/><path d="M6.25 13.75h3.5"/>'),
  success: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M5.25 8.2 7.1 10.1 11 6"/>', '1.6'),
  question: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M6.2 6.2a1.85 1.85 0 0 1 3.55.7c0 1.25-1.75 1.5-1.75 2.5"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/>'),
  warning: svgIcon('<path d="M7.15 2.75a1 1 0 0 1 1.7 0l5.15 9a1 1 0 0 1-.85 1.5H2.85a1 1 0 0 1-.85-1.5l5.15-9Z"/><path d="M8 6.25v3.25"/><circle cx="8" cy="11.25" r="0.6" fill="currentColor" stroke="none"/>'),
  important: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v4"/><circle cx="8" cy="11.1" r="0.65" fill="currentColor" stroke="none"/>'),
  caution: svgIcon('<path d="M5.6 2.25h4.8L13.75 5.6v4.8L10.4 13.75H5.6L2.25 10.4V5.6L5.6 2.25Z"/><path d="M8 5.25v3.5"/><circle cx="8" cy="11" r="0.6" fill="currentColor" stroke="none"/>'),
  failure: svgIcon('<circle cx="8" cy="8" r="6.25"/><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5"/>', '1.6'),
  danger: svgIcon('<path d="M9 1.75 3.75 9h4L7 14.25 12.25 7h-4L9 1.75Z"/>'),
  bug: svgIcon('<rect x="5" y="5" width="6" height="7.5" rx="3"/><path d="M6.25 5V3.75a1.75 1.75 0 0 1 3.5 0V5M2.5 8h2.5M11 8h2.5M3.25 5.5 5 6.5M12.75 5.5 11 6.5M3.25 11.25 5 10.25M12.75 11.25 11 10.25"/>', '1.45'),
  example: svgIcon('<path d="M3 4.5h10M3 8h10M3 11.5h6.5"/>'),
  quote: svgIcon('<path d="M6.5 6.5H3.75a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25M13.25 6.5H10.5a1 1 0 0 0-1 1v2.25a1 1 0 0 0 1 1h1.75a1 1 0 0 0 1-1V6.5Zm0 0c0-1.65-.9-2.75-2.5-3.25"/>'),
};

export const CALLOUT_TYPES: Record<string, CalloutMeta> = {
  note: { label: 'Note', tone: 'note', icon: 'note' },
  info: { label: 'Info', tone: 'info', icon: 'info' },
  todo: { label: 'Todo', tone: 'info', icon: 'todo' },
  abstract: { label: 'Abstract', tone: 'abstract', icon: 'abstract' },
  summary: { label: 'Summary', tone: 'abstract', icon: 'abstract' },
  tldr: { label: 'TL;DR', tone: 'abstract', icon: 'abstract' },
  tip: { label: 'Tip', tone: 'tip', icon: 'tip' },
  hint: { label: 'Hint', tone: 'tip', icon: 'tip' },
  success: { label: 'Success', tone: 'success', icon: 'success' },
  check: { label: 'Check', tone: 'success', icon: 'success' },
  done: { label: 'Done', tone: 'success', icon: 'success' },
  question: { label: 'Question', tone: 'question', icon: 'question' },
  help: { label: 'Help', tone: 'question', icon: 'question' },
  faq: { label: 'FAQ', tone: 'question', icon: 'question' },
  warning: { label: 'Warning', tone: 'warning', icon: 'warning' },
  attention: { label: 'Attention', tone: 'warning', icon: 'warning' },
  important: { label: 'Important', tone: 'important', icon: 'important' },
  caution: { label: 'Caution', tone: 'danger', icon: 'caution' },
  fail: { label: 'Fail', tone: 'danger', icon: 'failure' },
  failure: { label: 'Failure', tone: 'danger', icon: 'failure' },
  missing: { label: 'Missing', tone: 'danger', icon: 'failure' },
  danger: { label: 'Danger', tone: 'danger', icon: 'danger' },
  error: { label: 'Error', tone: 'danger', icon: 'failure' },
  bug: { label: 'Bug', tone: 'danger', icon: 'bug' },
  example: { label: 'Example', tone: 'example', icon: 'example' },
  quote: { label: 'Quote', tone: 'quote', icon: 'quote' },
  cite: { label: 'Cite', tone: 'quote', icon: 'quote' },
};

export const CALLOUT_TYPE_KEYS: readonly string[] = Object.keys(CALLOUT_TYPES);

export const CALLOUT_NAME_SET: ReadonlySet<string> = new Set(CALLOUT_TYPE_KEYS);

export const CALLOUT_HEADER_RE: RegExp = new RegExp(
  `^\\[!(${[...CALLOUT_TYPE_KEYS].sort((a, b) => b.length - a.length).join('|')})\\]([+-])?(?:[ \\t]+|$)`,
  'i'
);

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

export function renderCalloutIconSvg(typeOrIcon: string, className?: string): string {
  const key = (typeOrIcon ?? '').trim().toLowerCase();
  const iconKey = hasOwn(CALLOUT_TYPES, key) ? CALLOUT_TYPES[key].icon : key;
  const baseSvg = hasOwn(CALLOUT_ICON_SVGS, iconKey)
    ? CALLOUT_ICON_SVGS[iconKey as CalloutIconId]
    : CALLOUT_ICON_SVGS.note;
  const trimmedClass = className?.trim();
  if (!trimmedClass) {
    return baseSvg;
  }
  const escapedClass = trimmedClass
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return baseSvg.replace('<svg ', `<svg class="${escapedClass}" `);
}

export const MATH_FENCE_LANGS: ReadonlySet<string> = new Set([
  'math',
  'latex',
  'tex',
  'katex',
]);

export const TAG_PRECEDING_RE: RegExp = /^[\s([{*_=~>（【「『《〈，。；：！？、“‘]$/;
export const TAG_BODY_RE: RegExp = /([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)/yu;
export const TAG_HAS_NON_DIGIT_RE: RegExp = /[\p{L}_]/u;
export const TAG_PRIORITY_RE: RegExp = /^p[0-3]$/i;

export const LINE_INLINE_FIELD_RE: RegExp =
  /^([ \t]*)([^:\s[\]()<>`,.;!?，。；！？、"'=/\\][^:\n[\]()<>`,.;!?，。；！？、"'=/\\]{0,63}?)::[ \t]+(.*)$/;
export const BRACKET_INLINE_FIELD_RE: RegExp =
  /\[([^[\]\n:][^[\]\n]{0,63}?)::[ \t]*([^[\]\n]+?)\]/y;
export const PAREN_INLINE_FIELD_RE: RegExp =
  /\(([^()\n:][^()\n]{0,63}?)::[ \t]*([^()\n]+?)\)/y;

export function isValidInlineFieldKey(key: string): boolean {
  const trimmed = key.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 64 &&
    !trimmed.includes('://') &&
    !trimmed.includes('::')
  );
}

const LEADING_FRONTMATTER_BLOCK_RE =
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function stripLeadingFrontmatterBlock(markdown: string): string {
  return markdown.replace(LEADING_FRONTMATTER_BLOCK_RE, '');
}
