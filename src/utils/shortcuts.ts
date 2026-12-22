import { t } from '../i18n';
import type {
  CustomizableShortcutId,
  ShortcutCategoryId,
  ShortcutOverrides,
} from '../types';

export interface ShortcutCategoryMeta {
  id: ShortcutCategoryId;
  title: string;
  description?: string;
}

export interface ShortcutDefinition {
  id: CustomizableShortcutId;
  category: ShortcutCategoryId;
  label: string;
  defaultBinding: string;
  kind: 'single' | 'family';
  secondaryNote?: string;
}

function defineCategory(
  id: ShortcutCategoryId,
  zhTitle: string,
  enTitle: string
): ShortcutCategoryMeta {
  return {
    id,
    get title(): string {
      return t(zhTitle, enTitle);
    },
  };
}

function defineShortcut(
  id: CustomizableShortcutId,
  category: ShortcutCategoryId,
  zhLabel: string,
  enLabel: string,
  defaultBinding: string,
  kind: 'single' | 'family'
): ShortcutDefinition {
  return {
    id,
    category,
    get label(): string {
      return t(zhLabel, enLabel);
    },
    defaultBinding,
    kind,
  };
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategoryMeta[] = [
  defineCategory('reading_view', '阅读与视图', 'Reading & View'),
  defineCategory('document_tabs', '文档与页签', 'Document & Tabs'),
  defineCategory('nav_search', '导航与搜索', 'Navigation & Search'),
  defineCategory('ai_workspace', 'AI 与工作区', 'AI & Workspace'),
] as const;

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // reading_view
  defineShortcut(
    'viewModeRead',
    'reading_view',
    '阅读 + AI 模式',
    'Read + AI Mode',
    'Mod+Digit1',
    'single'
  ),
  defineShortcut(
    'viewModeEdit',
    'reading_view',
    '可视化编辑模式',
    'Live Preview Mode',
    'Mod+Digit2',
    'single'
  ),
  defineShortcut(
    'viewModeSource',
    'reading_view',
    '源码模式',
    'Source Mode',
    'Mod+Digit3',
    'single'
  ),
  defineShortcut(
    'toggleReadSource',
    'reading_view',
    '切换阅读 / 源码模式',
    'Toggle Read / Source Mode',
    'Mod+KeyE',
    'single'
  ),
  defineShortcut(
    'toggleSplitMode',
    'reading_view',
    '切换分栏模式（源码 + 阅读）',
    'Toggle Split View (Source + Read)',
    'Mod+Shift+KeyE',
    'single'
  ),
  defineShortcut(
    'toggleFocusMode',
    'reading_view',
    '专注阅读模式',
    'Focus Reading Mode',
    'Mod+Shift+Enter',
    'single'
  ),
  defineShortcut(
    'toggleLeftSidebar',
    'reading_view',
    '展开 / 收起左侧栏',
    'Toggle Left Sidebar',
    'Mod+Backslash',
    'single'
  ),

  // document_tabs
  defineShortcut(
    'saveDocument',
    'document_tabs',
    '保存当前文档',
    'Save Current Document',
    'Mod+KeyS',
    'single'
  ),
  defineShortcut(
    'undo',
    'document_tabs',
    '撤销',
    'Undo',
    'Mod+KeyZ',
    'single'
  ),
  defineShortcut(
    'redo',
    'document_tabs',
    '重做',
    'Redo',
    'Mod+Shift+KeyZ',
    'single'
  ),
  defineShortcut(
    'copyRichText',
    'document_tabs',
    '复制为飞书 / Notion 富文本',
    'Copy as Rich Text (Feishu / Notion)',
    'Mod+Shift+KeyC',
    'single'
  ),
  defineShortcut(
    'exportPdf',
    'document_tabs',
    '打印 / 导出 PDF',
    'Print / Export PDF',
    'Mod+Shift+KeyP',
    'single'
  ),
  defineShortcut(
    'newTab',
    'document_tabs',
    '新建 / 打开页签',
    'New / Open Tab',
    'Mod+KeyT',
    'single'
  ),
  defineShortcut(
    'closeTab',
    'document_tabs',
    '关闭当前页签',
    'Close Current Tab',
    'Mod+KeyW',
    'single'
  ),
  defineShortcut(
    'prevTab',
    'document_tabs',
    '切换到上一个页签',
    'Previous Tab',
    'Mod+Shift+BracketLeft',
    'single'
  ),
  defineShortcut(
    'nextTab',
    'document_tabs',
    '切换到下一个页签',
    'Next Tab',
    'Mod+Shift+BracketRight',
    'single'
  ),
  defineShortcut(
    'prevTabCycle',
    'document_tabs',
    '循环切换到上一个页签',
    'Cycle to Previous Tab',
    'Ctrl+Shift+Tab',
    'single'
  ),
  defineShortcut(
    'nextTabCycle',
    'document_tabs',
    '循环切换到下一个页签',
    'Cycle to Next Tab',
    'Ctrl+Tab',
    'single'
  ),
  defineShortcut(
    'switchTabByIndex',
    'document_tabs',
    '切换到第 1–9 个页签',
    'Switch to Tab 1–9',
    'Ctrl+Digit1-9',
    'family'
  ),

  // nav_search
  defineShortcut(
    'quickSwitcher',
    'nav_search',
    '快速跳转文件',
    'Quick Switcher',
    'Mod+KeyP',
    'single'
  ),
  defineShortcut(
    'findInPage',
    'nav_search',
    '页内查找',
    'Find in Page',
    'Mod+KeyF',
    'single'
  ),
  defineShortcut(
    'findAndReplace',
    'nav_search',
    '页内查找与替换',
    'Find and Replace in Page',
    'Mod+Alt+KeyF',
    'single'
  ),
  defineShortcut(
    'searchVault',
    'nav_search',
    '全库搜索',
    'Search Vault',
    'Mod+Shift+KeyF',
    'single'
  ),
  defineShortcut(
    'navBack',
    'nav_search',
    '后退阅读历史',
    'Navigate Back',
    'Mod+BracketLeft',
    'single'
  ),
  defineShortcut(
    'navForward',
    'nav_search',
    '前进阅读历史',
    'Navigate Forward',
    'Mod+BracketRight',
    'single'
  ),
  defineShortcut(
    'navBackAlt',
    'nav_search',
    '后退阅读历史（方向键）',
    'Navigate Back (Arrow Key)',
    'Mod+Alt+ArrowLeft',
    'single'
  ),
  defineShortcut(
    'navForwardAlt',
    'nav_search',
    '前进阅读历史（方向键）',
    'Navigate Forward (Arrow Key)',
    'Mod+Alt+ArrowRight',
    'single'
  ),

  // ai_workspace
  defineShortcut(
    'toggleAiAssistant',
    'ai_workspace',
    '打开 / 收起 AI 助手',
    'Toggle AI Assistant',
    'Mod+KeyJ',
    'single'
  ),
  defineShortcut(
    'sendSelectionToAi',
    'ai_workspace',
    '将当前选区发送到 AI',
    'Send Selection to AI',
    'Mod+KeyL',
    'single'
  ),
  defineShortcut(
    'toggleVaultSwitcher',
    'ai_workspace',
    '切换知识库弹窗',
    'Toggle Vault Switcher',
    'Mod+KeyO',
    'single'
  ),
  defineShortcut(
    'openFolderPicker',
    'ai_workspace',
    '打开本地目录或文档',
    'Open Local Folder or Document',
    'Mod+Shift+KeyO',
    'single'
  ),
  defineShortcut(
    'pinnedVaultJump',
    'ai_workspace',
    '直达已固定知识库',
    'Jump to Pinned Vault',
    'Alt+Digit1-9',
    'family'
  ),
  defineShortcut(
    'toggleSettings',
    'ai_workspace',
    '打开 / 关闭设置',
    'Toggle Settings',
    'Mod+Comma',
    'single'
  ),
] as const;

const DEFINITION_BY_ID = new Map<CustomizableShortcutId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def])
);

const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'] as const;
type ModifierToken = (typeof MODIFIER_ORDER)[number];

const MODIFIER_DISPLAY: Record<ModifierToken, string> = {
  Mod: '⌘',
  Ctrl: '⌃',
  Alt: '⌥',
  Shift: '⇧',
};

const MODIFIER_CODES = new Set([
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'OSLeft',
  'OSRight',
  'CapsLock',
  'Fn',
  'FnLock',
]);

const MODIFIER_KEYS = new Set([
  'Meta',
  'Control',
  'Alt',
  'Shift',
  'OS',
  'AltGraph',
  'CapsLock',
  'Fn',
]);

const SPECIAL_KEY_DISPLAY: Record<string, string> = {
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Semicolon: ';',
  Quote: "'",
  Space: 'Space',
  Tab: 'Tab',
  Backspace: '⌫',
  Delete: '⌦',
  Escape: 'Esc',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  'Digit1-9': '1–9',
};

const SPECIAL_KEY_TO_CODEMIRROR: Record<string, string> = {
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Semicolon: ';',
  Quote: "'",
  Enter: 'Enter',
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
};

const VALID_SPECIAL_KEYS = new Set<string>(
  Object.keys(SPECIAL_KEY_TO_CODEMIRROR)
);

const KEY_CHAR_TO_CANONICAL: Record<string, string> = {
  '\\': 'Backslash',
  '|': 'Backslash',
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
  '-': 'Minus',
  _: 'Minus',
  '=': 'Equal',
  '+': 'Equal',
  '`': 'Backquote',
  '~': 'Backquote',
  ';': 'Semicolon',
  ':': 'Semicolon',
  "'": 'Quote',
  '"': 'Quote',
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  $: 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
};

const KEY_NAME_TO_CANONICAL: Record<string, string> = {
  Enter: 'Enter',
  ' ': 'Space',
  Space: 'Space',
  Spacebar: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  Esc: 'Escape',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
};

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/;
const LETTER_CODE_RE = /^Key([A-Z])$/;
const DIGIT_CODE_RE = /^Digit([0-9])$/;
const NUMPAD_DIGIT_CODE_RE = /^Numpad([0-9])$/;
const SINGLE_LETTER_RE = /^[a-zA-Z]$/;
const SINGLE_DIGIT_RE = /^[0-9]$/;
const SINGLE_FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;
const DIGIT_1_TO_9_RE = /^Digit([1-9])$/;

interface ParsedBinding {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

function isFunctionKeyToken(token: string): boolean {
  return FUNCTION_KEY_RE.test(token);
}

function isValidSingleKeyToken(token: string): boolean {
  return (
    LETTER_CODE_RE.test(token) ||
    DIGIT_CODE_RE.test(token) ||
    FUNCTION_KEY_RE.test(token) ||
    VALID_SPECIAL_KEYS.has(token)
  );
}

function parseCanonicalBinding(
  binding: string,
  options?: { strictOrder?: boolean }
): ParsedBinding | null {
  if (typeof binding !== 'string' || binding.length === 0) {
    return null;
  }
  const parts = binding.split('+');
  if (parts.length === 0) return null;

  const key = parts[parts.length - 1];
  const rawMods = parts.slice(0, -1);

  if (key !== 'Digit1-9' && !isValidSingleKeyToken(key)) {
    return null;
  }

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let lastOrderIdx = -1;

  for (const token of rawMods) {
    const orderIdx = MODIFIER_ORDER.indexOf(token as ModifierToken);
    if (orderIdx === -1) return null;
    if (options?.strictOrder && orderIdx <= lastOrderIdx) {
      return null;
    }
    if (token === 'Mod') {
      if (mod) return null;
      mod = true;
    } else if (token === 'Ctrl') {
      if (ctrl) return null;
      ctrl = true;
    } else if (token === 'Alt') {
      if (alt) return null;
      alt = true;
    } else if (token === 'Shift') {
      if (shift) return null;
      shift = true;
    }
    lastOrderIdx = orderIdx;
  }

  return { mod, ctrl, alt, shift, key };
}

function normalizeCodeToken(code: string): string | null {
  if (!code) return null;
  if (
    LETTER_CODE_RE.test(code) ||
    DIGIT_CODE_RE.test(code) ||
    FUNCTION_KEY_RE.test(code) ||
    VALID_SPECIAL_KEYS.has(code)
  ) {
    return code;
  }
  const numpadMatch = NUMPAD_DIGIT_CODE_RE.exec(code);
  if (numpadMatch) {
    return `Digit${numpadMatch[1]}`;
  }
  if (code === 'NumpadEnter') {
    return 'Enter';
  }
  return null;
}

function normalizeKeyFallbackToken(key: string): string | null {
  if (!key) return null;
  if (SINGLE_LETTER_RE.test(key)) {
    return `Key${key.toUpperCase()}`;
  }
  if (SINGLE_DIGIT_RE.test(key)) {
    return `Digit${key}`;
  }
  if (SINGLE_FUNCTION_KEY_RE.test(key)) {
    return key.toUpperCase();
  }
  if (Object.prototype.hasOwnProperty.call(KEY_CHAR_TO_CANONICAL, key)) {
    return KEY_CHAR_TO_CANONICAL[key];
  }
  if (Object.prototype.hasOwnProperty.call(KEY_NAME_TO_CANONICAL, key)) {
    return KEY_NAME_TO_CANONICAL[key];
  }
  return null;
}

function normalizeEventKeyToken(
  e: Pick<KeyboardEvent, 'code' | 'key'>
): string | null {
  if (typeof e.code === 'string' && e.code.length > 0) {
    const fromCode = normalizeCodeToken(e.code);
    if (fromCode) return fromCode;
  }
  if (typeof e.key === 'string' && e.key.length > 0) {
    return normalizeKeyFallbackToken(e.key);
  }
  return null;
}

function matchesModifiers(e: KeyboardEvent, parsed: ParsedBinding): boolean {
  return (
    Boolean(e.metaKey) === parsed.mod &&
    Boolean(e.ctrlKey) === parsed.ctrl &&
    Boolean(e.altKey) === parsed.alt &&
    Boolean(e.shiftKey) === parsed.shift
  );
}

function parsedBindingsOverlap(a: ParsedBinding, b: ParsedBinding): boolean {
  const sameMods =
    a.mod === b.mod &&
    a.ctrl === b.ctrl &&
    a.alt === b.alt &&
    a.shift === b.shift;
  if (!sameMods) return false;
  return (
    a.key === b.key ||
    (a.key === 'Digit1-9' && DIGIT_1_TO_9_RE.test(b.key)) ||
    (b.key === 'Digit1-9' && DIGIT_1_TO_9_RE.test(a.key))
  );
}

export interface EditorFormattingShortcutInfo {
  binding: string;
  codeMirrorKey: string;
  label: string;
}

function defineFormattingShortcut(
  binding: string,
  codeMirrorKey: string,
  zhLabel: string,
  enLabel: string
): EditorFormattingShortcutInfo {
  return {
    binding,
    codeMirrorKey,
    get label(): string {
      return t(zhLabel, enLabel);
    },
  };
}

export const LIVE_PREVIEW_FORMATTING_SHORTCUTS: readonly EditorFormattingShortcutInfo[] =
  [
    defineFormattingShortcut('Mod+KeyB', 'Mod-b', '加粗', 'Bold'),
    defineFormattingShortcut('Mod+KeyI', 'Mod-i', '斜体', 'Italic'),
    defineFormattingShortcut(
      'Mod+Shift+KeyX',
      'Mod-Shift-x',
      '删除线',
      'Strikethrough'
    ),
    defineFormattingShortcut('Mod+KeyE', 'Mod-e', '行内代码', 'Inline Code'),
    defineFormattingShortcut(
      'Mod+Shift+KeyH',
      'Mod-Shift-h',
      '高亮',
      'Highlight'
    ),
    defineFormattingShortcut('Mod+KeyK', 'Mod-k', '插入链接', 'Insert Link'),
    defineFormattingShortcut(
      'Mod+Alt+Digit0',
      'Mod-Alt-0',
      '正文段落',
      'Paragraph'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit1',
      'Mod-Alt-1',
      '一级标题',
      'Heading 1'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit2',
      'Mod-Alt-2',
      '二级标题',
      'Heading 2'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit3',
      'Mod-Alt-3',
      '三级标题',
      'Heading 3'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit4',
      'Mod-Alt-4',
      '四级标题',
      'Heading 4'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit5',
      'Mod-Alt-5',
      '五级标题',
      'Heading 5'
    ),
    defineFormattingShortcut(
      'Mod+Alt+Digit6',
      'Mod-Alt-6',
      '六级标题',
      'Heading 6'
    ),
    defineFormattingShortcut(
      'Mod+Shift+Digit7',
      'Mod-Shift-7',
      '有序列表',
      'Ordered List'
    ),
    defineFormattingShortcut(
      'Mod+Shift+Digit8',
      'Mod-Shift-8',
      '无序列表',
      'Bullet List'
    ),
    defineFormattingShortcut(
      'Mod+Shift+Digit9',
      'Mod-Shift-9',
      '任务列表',
      'Task List'
    ),
  ] as const;

export function isCustomizableShortcutId(
  value: unknown
): value is CustomizableShortcutId {
  return (
    typeof value === 'string' &&
    DEFINITION_BY_ID.has(value as CustomizableShortcutId)
  );
}

export function isValidShortcutBinding(
  value: unknown,
  kind: 'single' | 'family' = 'single'
): value is string {
  if (typeof value !== 'string') return false;
  const parsed = parseCanonicalBinding(value, { strictOrder: true });
  if (!parsed) return false;
  const hasPrimaryMod = parsed.mod || parsed.ctrl || parsed.alt;
  if (kind === 'family') {
    return parsed.key === 'Digit1-9' && hasPrimaryMod;
  }
  if (parsed.key === 'Digit1-9') return false;
  if (!hasPrimaryMod && !isFunctionKeyToken(parsed.key)) {
    return false;
  }
  return true;
}

export function getShortcutDefinition(
  id: CustomizableShortcutId
): ShortcutDefinition {
  const def = DEFINITION_BY_ID.get(id);
  if (!def) {
    throw new Error(`Unknown shortcut id: ${String(id)}`);
  }
  return def;
}

export function resolveShortcut(
  id: CustomizableShortcutId,
  overrides?: ShortcutOverrides
): string | null {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
    return overrides[id] ?? null;
  }
  return getShortcutDefinition(id).defaultBinding;
}

export function formatShortcutForDisplay(
  binding: string | null,
  options?: { enterSymbol?: boolean }
): string {
  if (!binding) return t('未设置', 'Not Set');
  const parsed = parseCanonicalBinding(binding);
  if (!parsed) return binding;

  const parts: string[] = [];
  if (parsed.mod) parts.push(MODIFIER_DISPLAY.Mod);
  if (parsed.ctrl) parts.push(MODIFIER_DISPLAY.Ctrl);
  if (parsed.alt) parts.push(MODIFIER_DISPLAY.Alt);
  if (parsed.shift) parts.push(MODIFIER_DISPLAY.Shift);

  let keyDisplay: string;
  if (parsed.key === 'Enter') {
    keyDisplay = options?.enterSymbol ? '↩' : 'Enter';
  } else {
    const letterMatch = LETTER_CODE_RE.exec(parsed.key);
    const digitMatch = DIGIT_CODE_RE.exec(parsed.key);
    if (letterMatch) {
      keyDisplay = letterMatch[1];
    } else if (digitMatch) {
      keyDisplay = digitMatch[1];
    } else if (Object.prototype.hasOwnProperty.call(SPECIAL_KEY_DISPLAY, parsed.key)) {
      keyDisplay = SPECIAL_KEY_DISPLAY[parsed.key];
    } else {
      keyDisplay = parsed.key;
    }
  }

  parts.push(keyDisplay);
  return parts.join('');
}

export function formatFamilyModifierPrefix(
  binding: string | null
): string | null {
  if (!binding) return null;
  const parsed = parseCanonicalBinding(binding);
  if (!parsed || parsed.key !== 'Digit1-9') return null;
  const parts: string[] = [];
  if (parsed.mod) parts.push(MODIFIER_DISPLAY.Mod);
  if (parsed.ctrl) parts.push(MODIFIER_DISPLAY.Ctrl);
  if (parsed.alt) parts.push(MODIFIER_DISPLAY.Alt);
  if (parsed.shift) parts.push(MODIFIER_DISPLAY.Shift);
  return parts.length > 0 ? parts.join('') : null;
}

export function formatShortcutTooltip(
  baseLabel: string,
  binding: string | null,
  separator: 'paren' | 'dot' = 'paren'
): string {
  if (!binding) return baseLabel;
  const disp = formatShortcutForDisplay(binding);
  if (!disp || disp === '未设置' || disp === t('未设置', 'Not Set')) {
    return baseLabel;
  }
  return separator === 'dot' ? `${baseLabel} · ${disp}` : `${baseLabel} (${disp})`;
}

export function keyboardEventToBinding(
  e: KeyboardEvent
):
  | { ok: true; binding: string }
  | { ok: false; reason: 'modifier-only' | 'needs-modifier' | 'reserved' } {
  const code = typeof e.code === 'string' ? e.code : '';
  const key = typeof e.key === 'string' ? e.key : '';

  if (MODIFIER_CODES.has(code)) {
    return { ok: false, reason: 'modifier-only' };
  }
  if (!code && MODIFIER_KEYS.has(key)) {
    return { ok: false, reason: 'modifier-only' };
  }

  const keyToken = normalizeEventKeyToken(e);
  if (!keyToken) {
    if (MODIFIER_KEYS.has(key)) {
      return { ok: false, reason: 'modifier-only' };
    }
    return { ok: false, reason: 'reserved' };
  }

  const hasPrimaryMod = Boolean(e.metaKey || e.ctrlKey || e.altKey);
  const hasAnyMod = hasPrimaryMod || Boolean(e.shiftKey);

  if (
    (keyToken === 'Escape' ||
      keyToken === 'Backspace' ||
      keyToken === 'Delete') &&
    !hasAnyMod
  ) {
    return { ok: false, reason: 'reserved' };
  }

  if (!hasPrimaryMod && !isFunctionKeyToken(keyToken)) {
    return { ok: false, reason: 'needs-modifier' };
  }

  const parts: string[] = [];
  if (e.metaKey) parts.push('Mod');
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(keyToken);

  return { ok: true, binding: parts.join('+') };
}

export function keyboardEventToFamilyBinding(
  e: KeyboardEvent
):
  | { ok: true; binding: string }
  | {
      ok: false;
      reason: 'modifier-only' | 'needs-modifier-and-digit' | 'reserved';
    } {
  const code = typeof e.code === 'string' ? e.code : '';
  const key = typeof e.key === 'string' ? e.key : '';

  if (MODIFIER_CODES.has(code)) {
    return { ok: false, reason: 'modifier-only' };
  }
  if (!code && MODIFIER_KEYS.has(key)) {
    return { ok: false, reason: 'modifier-only' };
  }

  const keyToken = normalizeEventKeyToken(e);
  if (!keyToken) {
    if (MODIFIER_KEYS.has(key)) {
      return { ok: false, reason: 'modifier-only' };
    }
    return { ok: false, reason: 'reserved' };
  }

  const hasPrimaryMod = Boolean(e.metaKey || e.ctrlKey || e.altKey);
  const hasAnyMod = hasPrimaryMod || Boolean(e.shiftKey);

  if (
    (keyToken === 'Escape' ||
      keyToken === 'Backspace' ||
      keyToken === 'Delete') &&
    !hasAnyMod
  ) {
    return { ok: false, reason: 'reserved' };
  }

  if (!hasPrimaryMod || !DIGIT_1_TO_9_RE.test(keyToken)) {
    return { ok: false, reason: 'needs-modifier-and-digit' };
  }

  const parts: string[] = [];
  if (e.metaKey) parts.push('Mod');
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push('Digit1-9');

  return { ok: true, binding: parts.join('+') };
}

export function matchesShortcut(
  e: KeyboardEvent,
  binding: string | null
): boolean {
  if (!binding) return false;
  const parsed = parseCanonicalBinding(binding);
  if (!parsed || parsed.key === 'Digit1-9') return false;
  if (!matchesModifiers(e, parsed)) return false;
  const eventKey = normalizeEventKeyToken(e);
  return eventKey === parsed.key;
}

export function matchesIndexedFamilyShortcut(
  e: KeyboardEvent,
  binding: string | null
): number | null {
  if (!binding) return null;
  const parsed = parseCanonicalBinding(binding);
  if (!parsed || parsed.key !== 'Digit1-9') return null;
  if (!matchesModifiers(e, parsed)) return null;
  const eventKey = normalizeEventKeyToken(e);
  if (!eventKey) return null;
  const digitMatch = DIGIT_1_TO_9_RE.exec(eventKey);
  return digitMatch ? Number(digitMatch[1]) : null;
}

export function findConflictingShortcuts(
  targetId: CustomizableShortcutId,
  candidateBinding: string,
  overrides?: ShortcutOverrides
): ShortcutDefinition[] {
  const candidate = parseCanonicalBinding(candidateBinding);
  if (!candidate) return [];

  const conflicts: ShortcutDefinition[] = [];
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === targetId) continue;
    const resolved = resolveShortcut(def.id, overrides);
    if (!resolved) continue;
    const other = parseCanonicalBinding(resolved);
    if (!other) continue;

    if (parsedBindingsOverlap(candidate, other)) {
      conflicts.push(def);
    }
  }
  return conflicts;
}

export function findEditorFormattingConflicts(
  candidateBinding: string
): EditorFormattingShortcutInfo[] {
  const candidate = parseCanonicalBinding(candidateBinding);
  if (!candidate) return [];

  const conflicts: EditorFormattingShortcutInfo[] = [];
  for (const item of LIVE_PREVIEW_FORMATTING_SHORTCUTS) {
    const parsed = parseCanonicalBinding(item.binding);
    if (parsed && parsedBindingsOverlap(candidate, parsed)) {
      conflicts.push(item);
    }
  }
  return conflicts;
}

const EDITOR_DIRECT_SHORTCUT_IDS: ReadonlySet<CustomizableShortcutId> = new Set([
  'sendSelectionToAi',
  'saveDocument',
  'undo',
  'redo',
]);

export function getSuppressedLivePreviewFormattingKeys(
  overrides?: ShortcutOverrides
): Set<string> {
  const suppressed = new Set<string>();
  for (const def of SHORTCUT_DEFINITIONS) {
    const isDirectEditorAction = EDITOR_DIRECT_SHORTCUT_IDS.has(def.id);
    const hasCustomOverride =
      Boolean(overrides) &&
      Object.prototype.hasOwnProperty.call(overrides, def.id) &&
      typeof overrides?.[def.id] === 'string';
    if (!isDirectEditorAction && !hasCustomOverride) {
      continue;
    }
    const resolved = resolveShortcut(def.id, overrides);
    if (!resolved) continue;
    for (const fmt of findEditorFormattingConflicts(resolved)) {
      suppressed.add(fmt.codeMirrorKey);
    }
  }
  return suppressed;
}

export function toCodeMirrorKey(binding: string | null): string | null {
  if (!binding) return null;
  const parsed = parseCanonicalBinding(binding);
  if (!parsed || parsed.key === 'Digit1-9') return null;

  const parts: string[] = [];
  if (parsed.mod) parts.push('Mod');
  if (parsed.ctrl) parts.push('Ctrl');
  if (parsed.alt) parts.push('Alt');
  if (parsed.shift) parts.push('Shift');

  const letterMatch = LETTER_CODE_RE.exec(parsed.key);
  const digitMatch = DIGIT_CODE_RE.exec(parsed.key);
  if (letterMatch) {
    parts.push(letterMatch[1].toLowerCase());
  } else if (digitMatch) {
    parts.push(digitMatch[1]);
  } else if (FUNCTION_KEY_RE.test(parsed.key)) {
    parts.push(parsed.key);
  } else if (
    Object.prototype.hasOwnProperty.call(SPECIAL_KEY_TO_CODEMIRROR, parsed.key)
  ) {
    parts.push(SPECIAL_KEY_TO_CODEMIRROR[parsed.key]);
  } else {
    return null;
  }

  return parts.join('-');
}
