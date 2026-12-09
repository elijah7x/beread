import { describe, expect, it } from 'vitest';
import type { CustomizableShortcutId, ShortcutOverrides } from '../types';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  findConflictingShortcuts,
  findEditorFormattingConflicts,
  formatFamilyModifierPrefix,
  formatShortcutForDisplay,
  formatShortcutTooltip,
  getShortcutDefinition,
  getSuppressedLivePreviewFormattingKeys,
  isCustomizableShortcutId,
  isValidShortcutBinding,
  keyboardEventToBinding,
  keyboardEventToFamilyBinding,
  matchesIndexedFamilyShortcut,
  matchesShortcut,
  resolveShortcut,
  toCodeMirrorKey,
} from './shortcuts';

function makeKeyEvent(
  init: Partial<KeyboardEventInit> & { key?: string; code?: string }
): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    key: init.key ?? '',
    code: init.code ?? '',
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
  });
}

describe('shortcuts registry and utilities', () => {
  it('defines 4 categories and 33 unique, valid, conflict-free default shortcuts', () => {
    expect(SHORTCUT_CATEGORIES.map((c) => [c.id, c.title])).toEqual([
      ['reading_view', '阅读与视图'],
      ['document_tabs', '文档与页签'],
      ['nav_search', '导航与搜索'],
      ['ai_workspace', 'AI 与工作区'],
    ]);

    expect(SHORTCUT_DEFINITIONS).toHaveLength(33);
    const ids = new Set(SHORTCUT_DEFINITIONS.map((d) => d.id));
    expect(ids.size).toBe(33);

    const categoryIds = new Set(SHORTCUT_CATEGORIES.map((c) => c.id));
    for (const def of SHORTCUT_DEFINITIONS) {
      expect(categoryIds.has(def.category)).toBe(true);
      expect(isCustomizableShortcutId(def.id)).toBe(true);
      expect(isValidShortcutBinding(def.defaultBinding, def.kind)).toBe(true);
      expect(getShortcutDefinition(def.id)).toBe(def);
      expect(findConflictingShortcuts(def.id, def.defaultBinding)).toEqual([]);
    }

    expect(getShortcutDefinition('undo').defaultBinding).toBe('Mod+KeyZ');
    expect(getShortcutDefinition('redo').defaultBinding).toBe('Mod+Shift+KeyZ');
    expect(getShortcutDefinition('prevTabCycle').defaultBinding).toBe(
      'Ctrl+Shift+Tab'
    );
    expect(getShortcutDefinition('nextTabCycle').defaultBinding).toBe('Ctrl+Tab');
    expect(getShortcutDefinition('navBackAlt').defaultBinding).toBe(
      'Mod+Alt+ArrowLeft'
    );
    expect(getShortcutDefinition('navForwardAlt').defaultBinding).toBe(
      'Mod+Alt+ArrowRight'
    );
    expect(getShortcutDefinition('switchTabByIndex').kind).toBe('family');
    expect(getShortcutDefinition('pinnedVaultJump').kind).toBe('family');
    expect(isCustomizableShortcutId('notARealShortcut')).toBe(false);
  });

  it('resolves defaults, custom overrides, and explicit null unbound states', () => {
    expect(resolveShortcut('quickSwitcher')).toBe('Mod+KeyP');
    expect(resolveShortcut('quickSwitcher', {})).toBe('Mod+KeyP');

    const overrides: ShortcutOverrides = {
      quickSwitcher: 'Mod+KeyK',
      toggleFocusMode: null,
    };
    expect(resolveShortcut('quickSwitcher', overrides)).toBe('Mod+KeyK');
    expect(resolveShortcut('toggleFocusMode', overrides)).toBeNull();
    expect(resolveShortcut('saveDocument', overrides)).toBe('Mod+KeyS');
  });

  it('formats canonical bindings and tooltips for display cleanly', () => {
    expect(formatShortcutForDisplay(null)).toBe('未设置');
    expect(formatShortcutForDisplay('Mod+Digit1')).toBe('⌘1');
    expect(formatShortcutForDisplay('Mod+KeyA')).toBe('⌘A');
    expect(formatShortcutForDisplay('Mod+Backslash')).toBe('⌘\\');
    expect(formatShortcutForDisplay('Mod+Shift+BracketLeft')).toBe('⌘⇧[');
    expect(formatShortcutForDisplay('Mod+Shift+BracketRight')).toBe('⌘⇧]');
    expect(formatShortcutForDisplay('Mod+Comma')).toBe('⌘,');
    expect(formatShortcutForDisplay('Mod+Period')).toBe('⌘.');
    expect(formatShortcutForDisplay('Mod+Slash')).toBe('⌘/');
    expect(formatShortcutForDisplay('Mod+Minus')).toBe('⌘-');
    expect(formatShortcutForDisplay('Mod+Equal')).toBe('⌘=');
    expect(formatShortcutForDisplay('Mod+Backquote')).toBe('⌘`');
    expect(formatShortcutForDisplay('Mod+Semicolon')).toBe('⌘;');
    expect(formatShortcutForDisplay('Mod+Quote')).toBe("⌘'");
    expect(formatShortcutForDisplay('Mod+Shift+Enter')).toBe('⌘⇧Enter');
    expect(
      formatShortcutForDisplay('Mod+Shift+Enter', { enterSymbol: true })
    ).toBe('⌘⇧↩');
    expect(formatShortcutForDisplay('Mod+Space')).toBe('⌘Space');
    expect(formatShortcutForDisplay('Ctrl+Tab')).toBe('⌃Tab');
    expect(formatShortcutForDisplay('Mod+Alt+ArrowLeft')).toBe('⌘⌥←');
    expect(formatShortcutForDisplay('Mod+Alt+ArrowRight')).toBe('⌘⌥→');
    expect(formatShortcutForDisplay('Alt+ArrowUp')).toBe('⌥↑');
    expect(formatShortcutForDisplay('Alt+ArrowDown')).toBe('⌥↓');
    expect(formatShortcutForDisplay('Ctrl+Digit1-9')).toBe('⌃1–9');
    expect(formatShortcutForDisplay('Alt+Digit1-9')).toBe('⌥1–9');

    expect(formatFamilyModifierPrefix('Alt+Digit1-9')).toBe('⌥');
    expect(formatFamilyModifierPrefix('Ctrl+Digit1-9')).toBe('⌃');
    expect(formatFamilyModifierPrefix('Mod+KeyP')).toBeNull();
    expect(formatFamilyModifierPrefix(null)).toBeNull();

    expect(formatShortcutTooltip('展开侧栏', 'Mod+Backslash')).toBe(
      '展开侧栏 (⌘\\)'
    );
    expect(formatShortcutTooltip('阅读模式', 'Mod+Digit1', 'dot')).toBe(
      '阅读模式 · ⌘1'
    );
    expect(formatShortcutTooltip('展开侧栏', null)).toBe('展开侧栏');
    expect(formatShortcutTooltip('阅读模式', null, 'dot')).toBe('阅读模式');
  });

  it('converts keyboard events to canonical bindings with macOS Option e.code priority and jsdom e.key fallback', () => {
    // macOS Option+Cmd+F produces dead/symbol char 'ƒ' with code 'KeyF'
    expect(
      keyboardEventToBinding(
        makeKeyEvent({
          code: 'KeyF',
          key: 'ƒ',
          metaKey: true,
          altKey: true,
        })
      )
    ).toEqual({ ok: true, binding: 'Mod+Alt+KeyF' });

    // macOS Option+E produces Dead key with code 'KeyE'
    expect(
      keyboardEventToBinding(
        makeKeyEvent({
          code: 'KeyE',
          key: 'Dead',
          altKey: true,
        })
      )
    ).toEqual({ ok: true, binding: 'Alt+KeyE' });

    // jsdom synthetic event without e.code falls back to e.key
    expect(
      keyboardEventToBinding(
        makeKeyEvent({
          key: 'k',
          metaKey: true,
          shiftKey: true,
        })
      )
    ).toEqual({ ok: true, binding: 'Mod+Shift+KeyK' });

    expect(
      keyboardEventToBinding(
        makeKeyEvent({
          key: ',',
          metaKey: true,
        })
      )
    ).toEqual({ ok: true, binding: 'Mod+Comma' });

    // F1-F12 allowed with or without modifiers
    expect(
      keyboardEventToBinding(makeKeyEvent({ code: 'F5', key: 'F5' }))
    ).toEqual({ ok: true, binding: 'F5' });
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ code: 'F12', key: 'F12', shiftKey: true })
      )
    ).toEqual({ ok: true, binding: 'Shift+F12' });

    // Rejects pure modifiers
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ code: 'MetaLeft', key: 'Meta', metaKey: true })
      )
    ).toEqual({ ok: false, reason: 'modifier-only' });
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ key: 'Shift', shiftKey: true })
      )
    ).toEqual({ ok: false, reason: 'modifier-only' });

    // Rejects Escape / Backspace / Delete without modifiers as reserved
    expect(
      keyboardEventToBinding(makeKeyEvent({ code: 'Escape', key: 'Escape' }))
    ).toEqual({ ok: false, reason: 'reserved' });
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ code: 'Backspace', key: 'Backspace' })
      )
    ).toEqual({ ok: false, reason: 'reserved' });
    expect(
      keyboardEventToBinding(makeKeyEvent({ code: 'Delete', key: 'Delete' }))
    ).toEqual({ ok: false, reason: 'reserved' });

    // Allows Backspace with primary modifier
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ code: 'Backspace', key: 'Backspace', metaKey: true })
      )
    ).toEqual({ ok: true, binding: 'Mod+Backspace' });

    // Rejects unmodified or Shift-only letter keys
    expect(
      keyboardEventToBinding(makeKeyEvent({ code: 'KeyA', key: 'a' }))
    ).toEqual({ ok: false, reason: 'needs-modifier' });
    expect(
      keyboardEventToBinding(
        makeKeyEvent({ code: 'KeyA', key: 'A', shiftKey: true })
      )
    ).toEqual({ ok: false, reason: 'needs-modifier' });
  });

  it('matches single and indexed-family shortcuts accurately across meta/ctrl and code/key fallback', () => {
    expect(
      matchesShortcut(makeKeyEvent({ code: 'KeyP', key: 'p', metaKey: true }), null)
    ).toBe(false);

    // Mod (⌘) matches metaKey && !ctrlKey only, keeping Mod and Ctrl distinct in both matching and conflict detection
    expect(
      matchesShortcut(
        makeKeyEvent({ code: 'KeyP', key: 'p', metaKey: true }),
        'Mod+KeyP'
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        makeKeyEvent({ key: 'p', ctrlKey: true }),
        'Mod+KeyP'
      )
    ).toBe(false);
    expect(
      matchesShortcut(
        makeKeyEvent({ key: 'p', metaKey: true, ctrlKey: true }),
        'Mod+KeyP'
      )
    ).toBe(false);
    expect(
      matchesShortcut(
        makeKeyEvent({ key: 'p', metaKey: true, ctrlKey: true }),
        'Mod+Ctrl+KeyP'
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        makeKeyEvent({ key: 'p', metaKey: true, shiftKey: true }),
        'Mod+KeyP'
      )
    ).toBe(false);

    // macOS Option+Cmd+F matches via e.code even when e.key is 'ƒ'
    expect(
      matchesShortcut(
        makeKeyEvent({ code: 'KeyF', key: 'ƒ', metaKey: true, altKey: true }),
        'Mod+Alt+KeyF'
      )
    ).toBe(true);

    // Explicit Ctrl+ without Mod matches ctrlKey && !metaKey only
    expect(
      matchesShortcut(
        makeKeyEvent({ code: 'KeyK', key: 'k', ctrlKey: true }),
        'Ctrl+KeyK'
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        makeKeyEvent({ code: 'KeyK', key: 'k', metaKey: true }),
        'Ctrl+KeyK'
      )
    ).toBe(false);

    // Indexed family matching
    expect(
      matchesIndexedFamilyShortcut(
        makeKeyEvent({ code: 'Digit3', key: '£', altKey: true }),
        'Alt+Digit1-9'
      )
    ).toBe(3);
    expect(
      matchesIndexedFamilyShortcut(
        makeKeyEvent({ code: 'Digit0', key: '0', altKey: true }),
        'Alt+Digit1-9'
      )
    ).toBeNull();
    expect(
      matchesIndexedFamilyShortcut(
        makeKeyEvent({ key: '7', ctrlKey: true }),
        'Ctrl+Digit1-9'
      )
    ).toBe(7);
    expect(
      matchesIndexedFamilyShortcut(
        makeKeyEvent({ key: '7', metaKey: true }),
        'Ctrl+Digit1-9'
      )
    ).toBeNull();
    expect(
      matchesIndexedFamilyShortcut(
        makeKeyEvent({ key: '7', ctrlKey: true }),
        null
      )
    ).toBeNull();
  });

  it('finds conflicting shortcuts across defaults, custom overrides, and family bindings', () => {
    const conflicts = findConflictingShortcuts('toggleFocusMode', 'Mod+KeyP');
    expect(conflicts.map((d) => d.id)).toEqual(['quickSwitcher']);

    // Unbound shortcut does not conflict
    expect(
      findConflictingShortcuts('toggleFocusMode', 'Mod+KeyP', {
        quickSwitcher: null,
      })
    ).toEqual([]);

    // Rebound shortcut conflicts on its new binding
    const reboundConflicts = findConflictingShortcuts(
      'toggleFocusMode',
      'Mod+Shift+KeyK',
      {
        quickSwitcher: 'Mod+Shift+KeyK',
      }
    );
    expect(reboundConflicts.map((d) => d.id)).toEqual(['quickSwitcher']);

    // Single vs family overlap
    expect(
      findConflictingShortcuts('toggleFocusMode', 'Alt+Digit4').map((d) => d.id)
    ).toEqual(['pinnedVaultJump']);
    expect(
      findConflictingShortcuts('toggleFocusMode', 'Ctrl+Digit2').map((d) => d.id)
    ).toEqual(['switchTabByIndex']);

    // Mod+Digit1 does not conflict with Ctrl+Digit1-9
    expect(
      findConflictingShortcuts(
        'viewModeRead' as CustomizableShortcutId,
        'Mod+Digit1'
      )
    ).toEqual([]);

    // Explicit alias shortcuts (⌃Tab, ⌃⇧Tab, ⌘⌥←, ⌘⌥→) participate in conflict detection
    expect(
      findConflictingShortcuts('toggleAiAssistant', 'Ctrl+Tab').map((d) => d.id)
    ).toEqual(['nextTabCycle']);
    expect(
      findConflictingShortcuts('toggleAiAssistant', 'Ctrl+Shift+Tab').map(
        (d) => d.id
      )
    ).toEqual(['prevTabCycle']);

    // Editor internal formatting conflict detection & suppression
    expect(
      findEditorFormattingConflicts('Mod+KeyB').map((f) => f.label)
    ).toEqual(['加粗']);
    expect(
      findEditorFormattingConflicts('Mod+Alt+Digit1-9').map((f) => f.codeMirrorKey)
    ).toEqual([
      'Mod-Alt-1',
      'Mod-Alt-2',
      'Mod-Alt-3',
      'Mod-Alt-4',
      'Mod-Alt-5',
      'Mod-Alt-6',
    ]);
    // Unmodified default toggleReadSource (Mod+KeyE) does not suppress LivePreview Mod-e inline code
    expect(getSuppressedLivePreviewFormattingKeys({}).has('Mod-e')).toBe(false);
    // Custom override claiming Mod+KeyB or Mod+KeyE suppresses conflicting formatting key
    const suppressed = getSuppressedLivePreviewFormattingKeys({
      sendSelectionToAi: 'Mod+KeyB',
      toggleAiAssistant: 'Mod+KeyE',
    });
    expect(suppressed.has('Mod-b')).toBe(true);
    expect(suppressed.has('Mod-e')).toBe(true);
  });

  it('records indexed family bindings (<Mods>+Digit1-9) from modifier + digit 1..9 keypresses', () => {
    expect(
      keyboardEventToFamilyBinding(
        makeKeyEvent({ code: 'MetaLeft', key: 'Meta', metaKey: true })
      )
    ).toEqual({ ok: false, reason: 'modifier-only' });

    expect(
      keyboardEventToFamilyBinding(
        makeKeyEvent({ code: 'KeyK', key: 'k', metaKey: true })
      )
    ).toEqual({ ok: false, reason: 'needs-modifier-and-digit' });

    expect(
      keyboardEventToFamilyBinding(
        makeKeyEvent({ code: 'Digit0', key: '0', metaKey: true })
      )
    ).toEqual({ ok: false, reason: 'needs-modifier-and-digit' });

    expect(
      keyboardEventToFamilyBinding(makeKeyEvent({ code: 'Digit3', key: '3' }))
    ).toEqual({ ok: false, reason: 'needs-modifier-and-digit' });

    expect(
      keyboardEventToFamilyBinding(
        makeKeyEvent({
          code: 'Digit4',
          key: '¢',
          metaKey: true,
          altKey: true,
        })
      )
    ).toEqual({ ok: true, binding: 'Mod+Alt+Digit1-9' });
  });

  it('converts single canonical bindings to CodeMirror key strings and returns null for unbound/family', () => {
    expect(toCodeMirrorKey('Mod+KeyL')).toBe('Mod-l');
    expect(toCodeMirrorKey('Mod+Shift+KeyS')).toBe('Mod-Shift-s');
    expect(toCodeMirrorKey('Mod+Alt+KeyF')).toBe('Mod-Alt-f');
    expect(toCodeMirrorKey('Mod+Comma')).toBe('Mod-,');
    expect(toCodeMirrorKey('Mod+Shift+Enter')).toBe('Mod-Shift-Enter');
    expect(toCodeMirrorKey('F5')).toBe('F5');
    expect(toCodeMirrorKey('Ctrl+Digit1-9')).toBeNull();
    expect(toCodeMirrorKey(null)).toBeNull();
  });
});
