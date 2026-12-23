import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { syntaxTree } from '@codemirror/language';
import { Text } from '@codemirror/state';
import { undo } from '@codemirror/commands';
import { BlockType, EditorView, RectangleMarker } from '@codemirror/view';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  LivePreviewEditor,
  detectMarkdownLinkAtPos,
} from './LivePreviewEditor';
import { forceRefreshInlineEffect } from '../editor/livePreview/inlineDecorations';
import { blockWidgetsBlocksFacet } from '../editor/livePreview/blockWidgets';
import { NORMALIZED_CARET_HEIGHT_RATIO } from '../utils/normalizedCaret';
import {
  handleSmartBackspace,
  handleSmartEnter,
  handleTabIndent,
} from '../editor/livePreview/commands';
import { SLASH_MENU_ITEMS } from '../editor/livePreview/overlays';
import { summarizeFrontmatterMeta } from '../editor/frontmatter';
import { applySurgicalPatchInMemory } from '../html_blocks/writeback';
import { estimateHtmlBlockHeight } from '../html_blocks/htmlHeightEstimate';
import {
  clearTabEditorViewState,
  setTabEditorViewState,
  useVaultStore,
} from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import * as bridge from '../services/bridge';
import {
  decodeHashHeadingSlug,
  formatHtmlBlockExcerpt,
  resolveVaultWikilinkAsset,
} from '../editor/navigationAndAssets';
import { clearAiTypingActivity } from '../utils/aiTypingActivity';
import { installCompositionRecovery } from '../utils/compositionRecovery';
import type { SurgicalPatchRequest } from '../types';

const INITIAL_STORE_STATE = useVaultStore.getState();

function makeZeroDomRect(): DOMRect {
  return {
    x: 0,
    y: 0,
    width: 100,
    height: 20,
    top: 100,
    left: 100,
    right: 200,
    bottom: 120,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeAll(() => {
  installCompositionRecovery();
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof Range !== 'undefined') {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 1,
          item: () => makeZeroDomRect(),
          [0]: makeZeroDomRect(),
          [Symbol.iterator]: function* () {
            yield makeZeroDomRect();
          },
        }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => makeZeroDomRect();
    }
  }
  if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
});

function setupDocument(content: string, activePath = '/DemoVault/test.md') {
  clearTabEditorViewState(activePath);
  const saveStub = vi.fn().mockResolvedValue(true);
  useVaultStore.setState({
    vaultPath: '/DemoVault',
    vaultName: 'DemoVault',
    activePath,
    content,
    savedContent: content,
    lastDiskContent: content,
    sha256: 'test-sha',
    isDirty: false,
    tree: [],
    openTabs: [activePath],
    tabDocs: {
      [activePath]: {
        path: activePath,
        content,
        savedContent: content,
        lastDiskContent: content,
        sha256: 'test-sha',
        isDirty: false,
        externalConflict: null,
        undoStack: [],
        redoStack: [],
        loaded: true,
      },
    },
    saveActiveDocument: vi.fn().mockResolvedValue(undefined),
    saveDocumentSurgical: saveStub,
    saveActiveDocumentSurgical: vi.fn(() => saveStub(useVaultStore.getState().activePath)),
  });
  return { saveStub };
}

function getEditorView(container: HTMLElement): EditorView {
  const cmEditor = container.querySelector<HTMLElement>('.cm-editor');
  expect(cmEditor).not.toBeNull();
  const view = EditorView.findFromDOM(cmEditor!);
  expect(view).not.toBeNull();
  return view!;
}

describe('LivePreviewEditor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    clearAiTypingActivity();
    vi.useRealTimers();
    useVaultStore.setState(INITIAL_STORE_STATE, true);
  });

  it('renders an empty document as editable and accepts input', () => {
    setupDocument('');
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const placeholder = screen.getByText('输入内容，或按 / 插入块...');
    expect(placeholder).toBeTruthy();

    fireEvent.click(placeholder);
    const view = getEditorView(container);

    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: 'Hello BeRead' },
        selection: { anchor: 12 },
      });
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.toString()).toBe('Hello BeRead');
    expect(useVaultStore.getState().content).toBe('Hello BeRead');
    expect(screen.queryByText('输入内容，或按 / 插入块...')).toBeNull();
  });

  it('toggles task checkbox between [ ] and [x] when clicked', () => {
    setupDocument('- [ ] Buy milk\n- [x] Walk dog');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'input.beread-lp-checkbox'
    );
    expect(checkboxes.length).toBe(2);
    expect(checkboxes[0].checked).toBe(false);
    expect(checkboxes[1].checked).toBe(true);

    act(() => {
      fireEvent.click(checkboxes[0]);
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.toString()).toBe('- [x] Buy milk\n- [x] Walk dog');
    expect(useVaultStore.getState().content).toBe('- [x] Buy milk\n- [x] Walk dog');

    const updatedCheckboxes = container.querySelectorAll<HTMLInputElement>(
      'input.beread-lp-checkbox'
    );
    act(() => {
      fireEvent.click(updatedCheckboxes[1]);
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.toString()).toBe('- [x] Buy milk\n- [ ] Walk dog');
    expect(useVaultStore.getState().content).toBe('- [x] Buy milk\n- [ ] Walk dog');
  });

  it('updates GFM table markdown when editing an interactive table cell', () => {
    setupDocument('| Name | Role |\n| --- | --- |\n| Alice | Dev |');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const cell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
    );
    expect(cell).not.toBeNull();
    expect(cell!.textContent).toBe('Alice');

    act(() => {
      cell!.textContent = 'Bob';
      fireEvent.blur(cell!);
      vi.advanceTimersByTime(160);
    });

    const nextDoc = view.state.doc.toString();
    expect(nextDoc).toMatch(/\|\s*Bob\s*\|\s*Dev\s*\|/);
    expect(useVaultStore.getState().content).toMatch(/\|\s*Bob\s*\|\s*Dev\s*\|/);
  });

  it('unfolds the YAML frontmatter pill into raw YAML lines on click and re-collapses when cursor returns to body', () => {
    setupDocument('---\ntitle: Old Title\ntags:\n  - alpha\n---\n\nBody text');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const pill = container.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(pill!.querySelector('.beread-lp-fm-pill-badge')?.textContent).toBe('YAML');
    expect(pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe(
      'title, tags'
    );

    act(() => {
      fireEvent.mouseDown(pill!);
    });

    expect(container.querySelector('.beread-lp-fm-pill')).toBeNull();
    const rawLines = container.querySelectorAll('.cm-line.beread-lp-fm-raw-line');
    expect(rawLines.length).toBeGreaterThanOrEqual(3);
    expect(rawLines[0].classList.contains('is-first')).toBe(true);
    expect(rawLines[rawLines.length - 1].classList.contains('is-last')).toBe(true);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);

    const titleLine = view.state.doc.line(2);
    act(() => {
      view.dispatch({
        changes: { from: titleLine.from, to: titleLine.to, insert: 'title: New Title' },
        selection: { anchor: titleLine.from + 'title: New Title'.length },
      });
      vi.advanceTimersByTime(160);
    });

    const nextDoc = view.state.doc.toString();
    expect(nextDoc).toContain('title: New Title');
    expect(nextDoc).toContain('Body text');
    expect(useVaultStore.getState().content).toContain('title: New Title');

    // Moving cursor back into body re-collapses frontmatter to the 1-line pill
    const bodyPos = view.state.doc.toString().indexOf('Body text');
    act(() => {
      view.dispatch({ selection: { anchor: bodyPos } });
    });
    expect(container.querySelector('.beread-lp-fm-pill')).not.toBeNull();
    expect(container.querySelector('.beread-lp-fm-raw-line')).toBeNull();
  });

  it('opens SlashMenu when typing / and inserts the selected snippet', () => {
    setupDocument('');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: '/' },
        selection: { anchor: 1 },
      });
      vi.advanceTimersByTime(20);
    });

    const listbox = screen.getByRole('listbox', { name: '插入块' });
    expect(listbox).toBeTruthy();

    const h2Option = screen.getByRole('option', { name: /标题 2/ });
    act(() => {
      fireEvent.click(h2Option);
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.toString()).toBe('## ');
    expect(useVaultStore.getState().content).toBe('## ');
    expect(screen.queryByRole('listbox', { name: '插入块' })).toBeNull();
  });

  it('shows BubbleToolbar on non-empty selection and applies bold formatting', () => {
    setupDocument('Hello world');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    act(() => {
      view.focus();
      view.dispatch({
        selection: { anchor: 6, head: 11 },
      });
      vi.advanceTimersByTime(20);
    });

    const toolbar = screen.getByRole('toolbar', { name: '文本格式工具栏' });
    expect(toolbar).toBeTruthy();

    const boldBtn = screen.getByRole('button', { name: '加粗' });
    act(() => {
      fireEvent.click(boldBtn);
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.toString()).toBe('Hello **world**');
    expect(useVaultStore.getState().content).toBe('Hello **world**');
  });

  it('preserves CRLF and mixed line endings byte-for-byte on edit', () => {
    const crlfDoc = '# Title\r\n\r\nFirst line\r\nSecond line\r\n';
    setupDocument(crlfDoc, '/DemoVault/crlf.md');
    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    act(() => {
      const line3 = view.state.doc.line(3);
      view.dispatch({
        changes: { from: line3.from, to: line3.from + 5, insert: 'Updated' },
      });
      vi.advanceTimersByTime(160);
    });

    expect(useVaultStore.getState().content).toBe(
      '# Title\r\n\r\nUpdated line\r\nSecond line\r\n'
    );

    // Inserting a new line in a CRLF document uses CRLF
    act(() => {
      const line3 = view.state.doc.line(3);
      view.dispatch({
        changes: { from: line3.to, to: line3.to, insert: '\nInserted' },
      });
      vi.advanceTimersByTime(160);
    });

    expect(useVaultStore.getState().content).toBe(
      '# Title\r\n\r\nUpdated line\r\nInserted\r\nSecond line\r\n'
    );
    unmount();

    // Mixed line endings: untouched lines keep their exact original endings
    const mixedDoc = 'Line 1\r\nLine 2\nLine 3\r\nLine 4';
    setupDocument(mixedDoc, '/DemoVault/mixed.md');
    const mixedRender = render(<LivePreviewEditor colorMode="light" />);
    const mixedView = getEditorView(mixedRender.container);

    act(() => {
      const line2 = mixedView.state.doc.line(2);
      mixedView.dispatch({
        changes: { from: line2.from, to: line2.to, insert: 'Edited 2' },
      });
      vi.advanceTimersByTime(160);
    });

    expect(useVaultStore.getState().content).toBe(
      'Line 1\r\nEdited 2\nLine 3\r\nLine 4'
    );
  });

  it('preserves untouched rows and padding on surgical single-cell table edit', () => {
    const tableDoc = [
      '| Name    |   Role   |',
      '| :------ | :------: |',
      '| Alice   |   Dev    |',
      '| Charlie |   PM     |',
    ].join('\n');
    setupDocument(tableDoc, '/DemoVault/table.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const cell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
    );
    expect(cell).not.toBeNull();

    act(() => {
      cell!.textContent = 'Bob';
      fireEvent.blur(cell!);
      vi.advanceTimersByTime(160);
    });

    const lines = useVaultStore.getState().content.split('\n');
    expect(lines[0]).toBe('| Name    |   Role   |');
    expect(lines[1]).toBe('| :------ | :------: |');
    expect(lines[2]).toMatch(/\|\s*Bob\s*\|\s*Dev\s*\|/);
    expect(lines[3]).toBe('| Charlie |   PM     |');
  });

  it('preserves YAML comments and untouched keys byte-for-byte when editing raw frontmatter lines', () => {
    const fmDoc = [
      '---',
      '# Document metadata comment',
      'title: Old Title',
      "author: 'Reader' # inline comment",
      'tags:',
      '  - alpha',
      '---',
      '',
      'Body text',
    ].join('\n');
    setupDocument(fmDoc, '/DemoVault/fm.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Starts collapsed into 1-line YAML pill
    const pill = container.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe(
      'title, author, tags'
    );

    // Enter frontmatter via click -> native raw YAML lines
    act(() => {
      fireEvent.mouseDown(pill!);
    });
    expect(container.querySelector('.beread-lp-fm-pill')).toBeNull();

    const titleLine = view.state.doc.line(3);
    expect(titleLine.text).toBe('title: Old Title');
    act(() => {
      view.dispatch({
        changes: { from: titleLine.from, to: titleLine.to, insert: 'title: New Title' },
        selection: { anchor: titleLine.from + 'title: New Title'.length },
      });
      vi.advanceTimersByTime(160);
    });

    const expected = [
      '---',
      '# Document metadata comment',
      'title: New Title',
      "author: 'Reader' # inline comment",
      'tags:',
      '  - alpha',
      '---',
      '',
      'Body text',
    ].join('\n');
    expect(view.state.doc.toString()).toBe(expected);
    expect(useVaultStore.getState().content).toBe(expected);
  });

  it('flushes previous tab unsaved edits via saveDocumentSurgical(oldPath) when switching activePath', () => {
    const oldPath = '/DemoVault/tab-a.md';
    const newPath = '/DemoVault/tab-b.md';
    const initialA = 'Tab A original\r\nLine 2';
    const initialB = 'Tab B content';
    const { saveStub } = setupDocument(initialA, oldPath);
    useVaultStore.setState((state) => ({
      openTabs: [oldPath, newPath],
      tabDocs: {
        ...state.tabDocs,
        [newPath]: {
          path: newPath,
          content: initialB,
          savedContent: initialB,
          lastDiskContent: initialB,
          sha256: 'sha-b',
          isDirty: false,
          externalConflict: null,
          undoStack: [],
          redoStack: [],
          loaded: true,
        },
      },
    }));

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Edit Tab A and switch to Tab B immediately (within 150ms debounce window)
    act(() => {
      view.dispatch({
        changes: { from: 6, to: 14, insert: 'edited' },
      });
    });

    // Store has not yet received the debounced edit
    expect(useVaultStore.getState().content).toBe(initialA);

    // Simulate switching activePath to Tab B before the 150ms timer fires
    act(() => {
      useVaultStore.setState((state) => ({
        activePath: newPath,
        content: initialB,
        savedContent: initialB,
        lastDiskContent: initialB,
        sha256: 'sha-b',
        isDirty: false,
        tabDocs: {
          ...state.tabDocs,
          [oldPath]: {
            ...state.tabDocs[oldPath],
            content: initialA,
            savedContent: initialA,
            isDirty: false,
          },
        },
      }));
    });

    // Cleanup for oldPath should have flushed CM6 doc into tabDocs[oldPath] with CRLF preserved
    // and invoked saveDocumentSurgical(oldPath).
    const tabAState = useVaultStore.getState().tabDocs[oldPath];
    expect(tabAState.content).toBe('Tab A edited\r\nLine 2');
    expect(tabAState.isDirty).toBe(true);
    expect(saveStub).toHaveBeenCalledWith(oldPath);
  });

  it('renders zero frontmatter UI for notes without frontmatter and omits 文档属性 from SlashMenu', () => {
    expect(SLASH_MENU_ITEMS.find((item) => item.id === 'frontmatter')).toBeUndefined();

    // Empty doc -> no ghost button, no pill
    setupDocument('', '/DemoVault/no-fm-empty.md');
    const emptyRender = render(<LivePreviewEditor colorMode="light" />);
    const emptyView = getEditorView(emptyRender.container);

    expect(screen.queryByRole('button', { name: '+ 添加文档属性' })).toBeNull();
    expect(emptyRender.container.querySelector('.beread-lp-fm-pill')).toBeNull();
    expect(emptyRender.container.querySelector('.beread-lp-top-affordance')).toBeNull();

    // Opening SlashMenu must not expose 文档属性 / Frontmatter
    act(() => {
      emptyView.dispatch({
        changes: { from: 0, to: 0, insert: '/' },
        selection: { anchor: 1 },
      });
      vi.advanceTimersByTime(20);
    });
    const listbox = screen.getByRole('listbox', { name: '插入块' });
    expect(listbox.textContent).not.toContain('文档属性');
    expect(listbox.textContent).not.toContain('Frontmatter');
    emptyRender.unmount();

    // Non-empty doc with BOM -> zero frontmatter UI
    setupDocument('\uFEFFParagraph line 1\n\nParagraph line 2', '/DemoVault/no-fm-bom.md');
    const bomRender = render(<LivePreviewEditor colorMode="light" />);
    expect(screen.queryByRole('button', { name: '+ 添加文档属性' })).toBeNull();
    expect(bomRender.container.querySelector('.beread-lp-fm-pill')).toBeNull();
    expect(bomRender.container.querySelector('.beread-lp-top-affordance')).toBeNull();
  });

  it('summarizes empty and >3-key YAML frontmatter in the 1-line pill and supports keyboard expand/collapse', () => {
    // Empty frontmatter -> `YAML` + `空`
    setupDocument('---\n---\n\nBody text', '/DemoVault/empty-fm.md');
    const emptyFm = render(<LivePreviewEditor colorMode="light" />);
    const emptyPill = emptyFm.container.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(emptyPill).not.toBeNull();
    expect(emptyPill!.querySelector('.beread-lp-fm-pill-badge')?.textContent).toBe('YAML');
    expect(emptyPill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe('空');
    emptyFm.unmount();

    // >3 keys -> first 3 keys + `等 N 项`, expandable via Enter key and re-collapsing when leaving
    const multiDoc = [
      '---',
      'title: Spec',
      'tags: [a, b]',
      'date: 2026-12-08',
      'aliases: [S1, "Spec Alias"]',
      '---',
      '',
      '# Heading',
    ].join('\n');
    setupDocument(multiDoc, '/DemoVault/multi-fm.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const pill = container.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(pill!.getAttribute('aria-label')).toBe('展开 YAML 元数据');
    expect(pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe(
      'title, tags, date 等 4 项'
    );

    act(() => {
      fireEvent.keyDown(pill!, { key: 'Enter' });
    });
    expect(container.querySelector('.beread-lp-fm-pill')).toBeNull();
    expect(container.querySelectorAll('.cm-line.beread-lp-fm-raw-line').length).toBe(6);

    // Move cursor to heading line -> collapses back to pill
    const headingLine = view.state.doc.line(8);
    act(() => {
      view.dispatch({ selection: { anchor: headingLine.from } });
    });
    expect(container.querySelector('.beread-lp-fm-pill')).not.toBeNull();
    expect(container.querySelector('.beread-lp-fm-raw-line')).toBeNull();
  });

  it('extracts ordered keys and aliases (flow array, scalar, and block list) via summarizeFrontmatterMeta', () => {
    const flowDoc = [
      '---',
      'title: Flow Note',
      'beread_width: wide',
      'aliases: [Foo, "Bar Baz", \'Qux\'\'s\']',
      'tags: [x]',
      '---',
      '',
      'Body',
    ].join('\n');
    expect(summarizeFrontmatterMeta(flowDoc)).toEqual({
      hasFrontmatter: true,
      title: 'Flow Note',
      width: 'wide',
      keys: ['title', 'beread_width', 'aliases', 'tags'],
      aliases: ['Foo', 'Bar Baz', "Qux's"],
    });

    const scalarDoc = '---\nalias: Quick Ref\n---\nBody';
    expect(summarizeFrontmatterMeta(scalarDoc)).toEqual({
      hasFrontmatter: true,
      keys: ['alias'],
      aliases: ['Quick Ref'],
    });

    const blockListDoc = [
      '---',
      'aliases:',
      '  - Alpha',
      '  - "Beta Gamma"',
      'date: 2026-12-08',
      '---',
      'Body',
    ].join('\n');
    expect(summarizeFrontmatterMeta(blockListDoc)).toEqual({
      hasFrontmatter: true,
      keys: ['aliases', 'date'],
      aliases: ['Alpha', 'Beta Gamma'],
    });

    expect(summarizeFrontmatterMeta('# Plain note')).toEqual({
      hasFrontmatter: false,
      keys: [],
      aliases: [],
    });
  });

  it('renders horizontal rule without a delete button and immediately reveals raw --- on click', () => {
    setupDocument('Intro line\n\n---\n\nOutro line', '/DemoVault/hr-direct.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const hrWidget = container.querySelector<HTMLElement>('.beread-lp-hr-widget');
    expect(hrWidget).not.toBeNull();
    expect(hrWidget!.querySelector('button')).toBeNull();
    expect(container.querySelector('.beread-lp-hr-delete')).toBeNull();

    act(() => {
      fireEvent.mouseDown(hrWidget!);
      if (hrWidget!.isConnected) {
        fireEvent.click(hrWidget!);
      }
    });

    const hrLine = view.state.doc.line(3);
    expect(hrLine.text).toBe('---');
    expect(view.state.selection.main.head).toBeGreaterThanOrEqual(hrLine.from);
    expect(view.state.selection.main.head).toBeLessThanOrEqual(hrLine.to);
    expect(container.querySelector('.beread-lp-hr-widget')).toBeNull();
    expect(container.querySelector('.cm-content')!.textContent).toContain('---');
  });

  it('keeps > hidden when clicking inside a blockquote line while rendering empty spacer on blank > lines', () => {
    setupDocument(
      'Intro\n\n> Quoted line\n>\n> Second quote line',
      '/DemoVault/blockquote-caret.md'
    );
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const quoteLine = view.state.doc.line(3);
    act(() => {
      view.dispatch({
        selection: { anchor: quoteLine.from + '> Quo'.length },
      });
    });

    const quoteLines = container.querySelectorAll<HTMLElement>(
      '.cm-line.beread-lp-quote-line'
    );
    expect(quoteLines.length).toBe(3);
    expect(quoteLines[0].textContent).toBe('Quoted line');
    expect(quoteLines[1].textContent ?? '').not.toContain('>');
    expect(quoteLines[1].firstElementChild).not.toBeNull();
  });

  it('renders inline markdown in table cells when unfocused, switches to raw on focus, and re-renders on blur', () => {
    setupDocument(
      '| Feature | Notes |\n| --- | --- |\n| **bold** text | plain |',
      '/DemoVault/table-inline-md.md'
    );
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const getCell = () =>
      container.querySelector<HTMLElement>(
        '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
      );

    const cell = getCell();
    expect(cell).not.toBeNull();
    const strongBefore = cell!.querySelector('strong');
    expect(strongBefore).not.toBeNull();
    expect(strongBefore!.textContent).toBe('bold');
    expect(cell!.textContent).toBe('bold text');

    act(() => {
      fireEvent.focus(cell!);
    });
    expect(cell!.querySelector('strong')).toBeNull();
    expect(cell!.textContent).toBe('**bold** text');

    act(() => {
      fireEvent.blur(cell!);
      vi.advanceTimersByTime(160);
    });
    const cellAfterBlur = getCell();
    expect(cellAfterBlur).not.toBeNull();
    const strongAfter = cellAfterBlur!.querySelector('strong');
    expect(strongAfter).not.toBeNull();
    expect(strongAfter!.textContent).toBe('bold');
    expect(cellAfterBlur!.textContent).toBe('bold text');
  });

  it('handles link titles, escaped punctuation, and images in table cells', () => {
    setupDocument(
      [
        '| Link | Escaped | Image |',
        '| --- | --- | --- |',
        '| [文档](guide.md "说明") | \\*literal\\* | ![图表](image.png "预览") |',
      ].join('\n'),
      '/DemoVault/table-edge-md.md'
    );
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const linkCell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
    );
    const link = linkCell?.querySelector<HTMLAnchorElement>('a.beread-lp-table-link');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('guide.md');
    expect(link!.title).toBe('说明');
    expect(link!.textContent).toBe('文档');

    const escapedCell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="1"][contenteditable="true"]'
    );
    expect(escapedCell?.querySelector('em')).toBeNull();
    expect(escapedCell?.textContent).toBe('*literal*');

    const imgCell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="2"][contenteditable="true"]'
    );
    const img = imgCell?.querySelector<HTMLImageElement>('img.beread-lp-table-img');
    expect(img).not.toBeNull();
    expect(img!.alt).toBe('图表');
    expect(img!.title).toBe('预览');
    expect(img!.getAttribute('src')).toContain('image.png');
    expect(imgCell?.querySelector('a')).toBeNull();
  });

  it('reveals raw callout header on click outside <select> while keeping <select> type switching working', () => {
    setupDocument(
      'Intro\n\n> [!quote] Custom Title\n> Body line',
      '/DemoVault/callout-click.md'
    );
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const header = container.querySelector<HTMLElement>('.beread-lp-callout-header');
    expect(header).not.toBeNull();
    const titleEl = header!.querySelector<HTMLElement>('.beread-lp-callout-title');
    expect(titleEl).not.toBeNull();

    act(() => {
      fireEvent.mouseDown(titleEl!, { button: 0 });
    });

    const calloutLine = view.state.doc.line(3);
    expect(calloutLine.text).toBe('> [!quote] Custom Title');
    expect(view.state.selection.main.head).toBeGreaterThanOrEqual(calloutLine.from);
    expect(view.state.selection.main.head).toBeLessThanOrEqual(calloutLine.to);
    expect(container.querySelector('.beread-lp-callout-header')).toBeNull();
    expect(container.querySelector('.cm-content')!.textContent).toContain(
      '> [!quote] Custom Title'
    );

    // Move cursor away so the callout header widget re-renders, then change type via <select>
    act(() => {
      view.dispatch({ selection: { anchor: 0 } });
    });

    const select = container.querySelector<HTMLSelectElement>(
      '.beread-lp-callout-header select.beread-lp-callout-select'
    );
    expect(select).not.toBeNull();

    act(() => {
      fireEvent.mouseDown(select!, { button: 0 });
      fireEvent.change(select!, { target: { value: 'tip' } });
      vi.advanceTimersByTime(160);
    });

    expect(view.state.doc.line(3).text).toBe('> [!TIP] Custom Title');
    expect(container.querySelector('.beread-lp-callout-header')).not.toBeNull();

    // Shift-clicking the callout header extends selection from anchor instead of collapsing
    act(() => {
      view.dispatch({ selection: { anchor: 0 } });
    });
    const refreshedTitle = container.querySelector<HTMLElement>(
      '.beread-lp-callout-header .beread-lp-callout-title'
    );
    expect(refreshedTitle).not.toBeNull();
    act(() => {
      fireEvent.mouseDown(refreshedTitle!, { button: 0, shiftKey: true });
    });
    expect(view.state.selection.main.anchor).toBe(0);
    expect(view.state.selection.main.head).toBeGreaterThan(0);
    expect(view.state.selection.main.empty).toBe(false);
  });

  it('preserves existing Text node when focusing a plain-text table header cell', () => {
    setupDocument(
      '| 场景 | 说明 |\n| --- | --- |\n| A | B |',
      '/DemoVault/table-header-focus.md'
    );
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const headerCell = container.querySelector<HTMLElement>(
      '.beread-lp-table th[data-row="-1"][data-col="0"][contenteditable="true"]'
    );
    expect(headerCell).not.toBeNull();
    expect(headerCell!.childNodes).toHaveLength(1);
    const originalTextNode = headerCell!.firstChild;
    expect(originalTextNode).not.toBeNull();
    expect(originalTextNode!.nodeType).toBe(Node.TEXT_NODE);

    act(() => {
      fireEvent.focus(headerCell!);
    });

    expect(headerCell!.firstChild).toBe(originalTextNode);
    expect(headerCell!.textContent).toBe('场景');
  });

  it('does not add external vaultStore content updates into CodeMirror undo history', () => {
    setupDocument('Original paragraph', '/DemoVault/undo-isolation.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    act(() => {
      useVaultStore.setState({
        content: 'AI updated paragraph',
        savedContent: 'AI updated paragraph',
        lastDiskContent: 'AI updated paragraph',
      });
    });

    expect(view.state.doc.toString()).toBe('AI updated paragraph');

    let didUndo = false;
    act(() => {
      didUndo = undo(view);
      vi.advanceTimersByTime(160);
    });

    expect(didUndo).toBe(false);
    expect(view.state.doc.toString()).toBe('AI updated paragraph');
  });

  it('registers a pre-AI flush callback that flushes unsynced CM6 edits into vaultStore immediately', async () => {
    const { saveStub } = setupDocument('Initial text', '/DemoVault/pre-ai-flush.md');
    let registeredFlush: (() => Promise<void> | void) | null = null;
    const unregisterSpy = vi.fn();
    const registerPreAiFlush = vi.fn((_id: string, fn: () => Promise<void> | void) => {
      registeredFlush = fn;
      return unregisterSpy;
    });
    useVaultStore.setState({ registerPreAiFlush });

    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    expect(registerPreAiFlush).toHaveBeenCalledWith(
      'live-preview-editor',
      expect.any(Function)
    );
    expect(registeredFlush).not.toBeNull();

    // Edit in CM6 without advancing the 150ms debounce timer
    act(() => {
      view.dispatch({
        changes: { from: 0, to: 7, insert: 'Edited' },
      });
    });
    expect(useVaultStore.getState().content).toBe('Initial text');

    await act(async () => {
      await registeredFlush?.();
    });

    expect(useVaultStore.getState().content).toBe('Edited text');
    expect(saveStub).toHaveBeenCalledWith('/DemoVault/pre-ai-flush.md');

    unmount();
    expect(unregisterSpy).toHaveBeenCalled();
  });

  it('suppresses SlashMenu and WikilinkSuggestMenu inside code, math, html, and frontmatter blocks via blockWidgetsBlocksFacet', () => {
    const doc = [
      '---',
      'title: Meta',
      '---',
      '',
      '```ts',
      'const a = 1;',
      '```',
      '',
      '$$',
      'x + y',
      '$$',
      '',
      '<div>hello</div>',
      '',
      'Normal prose',
    ].join('\n');

    setupDocument(doc, '/DemoVault/overlay-exclusions.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Inside fenced code block -> neither `/` nor `[[` should open menus
    const codeLine = view.state.doc.line(6);
    act(() => {
      view.dispatch({
        changes: { from: codeLine.to, to: codeLine.to, insert: ' /h' },
        selection: { anchor: codeLine.to + 3 },
      });
      vi.advanceTimersByTime(30);
    });
    expect(screen.queryByRole('listbox', { name: '插入块' })).toBeNull();

    const updatedCodeLine = view.state.doc.line(6);
    act(() => {
      view.dispatch({
        changes: {
          from: updatedCodeLine.to,
          to: updatedCodeLine.to,
          insert: ' [[note',
        },
        selection: { anchor: updatedCodeLine.to + 7 },
      });
      vi.advanceTimersByTime(30);
    });
    expect(screen.queryByRole('listbox', { name: '双链补全' })).toBeNull();

    // Inside display math block -> `/` suppressed
    const mathLine = view.state.doc.line(10);
    act(() => {
      view.dispatch({
        changes: { from: mathLine.to, to: mathLine.to, insert: ' /' },
        selection: { anchor: mathLine.to + 2 },
      });
      vi.advanceTimersByTime(30);
    });
    expect(screen.queryByRole('listbox', { name: '插入块' })).toBeNull();

    // Outside blocks in normal prose -> `/` opens SlashMenu
    const proseLine = view.state.doc.line(15);
    act(() => {
      view.dispatch({
        changes: { from: proseLine.to, to: proseLine.to, insert: ' /' },
        selection: { anchor: proseLine.to + 2 },
      });
      vi.advanceTimersByTime(30);
    });
    expect(screen.getByRole('listbox', { name: '插入块' })).toBeTruthy();
  });

  it('updates In-Page Find matches immediately for short docs and debounces by 100ms for docs > 20000 chars', () => {
    // 1. Short doc (<= 20000 chars): immediate recomputation on doc edit
    setupDocument('needle one\nneedle two\n', '/DemoVault/find-short.md');
    useVaultStore.setState({
      inPageFind: {
        open: true,
        showReplace: false,
        seedQuery: 'needle',
        openSeq: 1,
      },
    });
    const shortRender = render(<LivePreviewEditor colorMode="light" />);
    const shortView = getEditorView(shortRender.container);

    const getBadge = (root: HTMLElement) =>
      root.querySelector<HTMLElement>('.beread-find-badge')?.textContent ?? '';

    expect(getBadge(shortRender.container)).toBe('1 / 2');

    act(() => {
      const end = shortView.state.doc.length;
      shortView.dispatch({
        changes: { from: end, to: end, insert: 'needle three\n' },
      });
    });
    expect(getBadge(shortRender.container)).toBe('1 / 3');
    shortRender.unmount();

    // 2. Large doc (> 20000 chars): debounced by 100ms on doc edit
    const padding = 'lorem ipsum dolor sit amet '.repeat(850); // > 22000 chars
    setupDocument(
      `needle one\n${padding}\nneedle two\n`,
      '/DemoVault/find-large.md'
    );
    useVaultStore.setState({
      inPageFind: {
        open: true,
        showReplace: false,
        seedQuery: 'needle',
        openSeq: 2,
      },
    });
    const largeRender = render(<LivePreviewEditor colorMode="light" />);
    const largeView = getEditorView(largeRender.container);

    expect(getBadge(largeRender.container)).toBe('1 / 2');

    act(() => {
      const end = largeView.state.doc.length;
      largeView.dispatch({
        changes: { from: end, to: end, insert: 'needle three\n' },
      });
      vi.advanceTimersByTime(50);
    });
    // Still debouncing before 100ms
    expect(getBadge(largeRender.container)).toBe('1 / 2');

    act(() => {
      vi.advanceTimersByTime(60);
    });
    // Updated once 100ms debounce elapses
    expect(getBadge(largeRender.container)).toBe('1 / 3');

    // Editing before a match and immediately triggering Replace Current (before the 100ms debounce fires)
    // must recompute live offsets rather than replacing unrelated text at the stale offset.
    largeRender.unmount();
    setupDocument(
      `intro text\nneedle target\n${padding}\n`,
      '/DemoVault/find-replace-large.md'
    );
    useVaultStore.setState({
      inPageFind: {
        open: true,
        showReplace: true,
        seedQuery: 'needle',
        openSeq: 3,
      },
    });
    const replaceRender = render(<LivePreviewEditor colorMode="light" />);
    const replaceView = getEditorView(replaceRender.container);

    const replaceInput = replaceRender.container.querySelector<HTMLInputElement>(
      'input[aria-label="替换为"]'
    );
    expect(replaceInput).not.toBeNull();
    fireEvent.change(replaceInput!, { target: { value: 'REPLACED' } });

    // Insert prefix before the match (shifting its offset) and click Replace Current immediately (< 100ms).
    act(() => {
      replaceView.dispatch({
        changes: { from: 0, to: 0, insert: 'PREFIX_SHIFT_' },
      });
    });

    const replaceBtn = replaceRender.container.querySelector<HTMLButtonElement>(
      'button[title="替换当前项 (Enter)"]'
    );
    expect(replaceBtn).not.toBeNull();
    act(() => {
      fireEvent.click(replaceBtn!);
    });

    const updatedDoc = replaceView.state.doc.toString();
    expect(updatedDoc.startsWith('PREFIX_SHIFT_intro text\nREPLACED target\n')).toBe(
      true
    );
    expect(updatedDoc).not.toContain('needle');
  });

  it('does not set data-lp-typing on shell while notifying AI typing activity on edits and composition', () => {
    clearAiTypingActivity();
    setupDocument('Hello world');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const shell = container.querySelector<HTMLElement>('.beread-live-preview-shell');
    expect(shell).not.toBeNull();
    expect(document.documentElement.dataset.aiTyping).toBeUndefined();

    act(() => {
      view.dispatch({
        changes: { from: 11, to: 11, insert: '!' },
      });
    });
    expect(shell!.dataset.lpTyping).toBeUndefined();
    expect(shell!.hasAttribute('data-lp-typing')).toBe(false);
    expect(document.documentElement.dataset.aiTyping).toBe('true');

    clearAiTypingActivity();
    expect(document.documentElement.dataset.aiTyping).toBeUndefined();
    act(() => {
      fireEvent.compositionStart(view.contentDOM);
    });
    expect(shell!.dataset.lpTyping).toBeUndefined();
    expect(shell!.hasAttribute('data-lp-typing')).toBe(false);
    expect(document.documentElement.dataset.aiTyping).toBe('true');

    clearAiTypingActivity();
    expect(document.documentElement.dataset.aiTyping).toBeUndefined();
    act(() => {
      fireEvent.compositionUpdate(view.contentDOM);
    });
    expect(shell!.dataset.lpTyping).toBeUndefined();
    expect(shell!.hasAttribute('data-lp-typing')).toBe(false);
    expect(document.documentElement.dataset.aiTyping).toBe('true');

    act(() => {
      fireEvent.compositionEnd(view.contentDOM);
    });
  });

  it('resolves EditorView.scrollMargins from host top offset relative to .cm-scroller', () => {
    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number
    ): DOMRect =>
      ({
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
      }) as DOMRect;

    setupDocument('Line 1\nLine 2\nLine 3');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const host = container.querySelector<HTMLElement>('.beread-live-preview-host');
    const scroller = container.querySelector<HTMLElement>('.cm-scroller');
    expect(host).not.toBeNull();
    expect(scroller).toBe(view.scrollDOM);

    const providers = view.state.facet(EditorView.scrollMargins);
    expect(providers.length).toBeGreaterThan(0);

    const hostRectSpy = vi
      .spyOn(host!, 'getBoundingClientRect')
      .mockReturnValue(makeRect(0, 52, 800, 548));
    const scrollerRectSpy = vi
      .spyOn(scroller!, 'getBoundingClientRect')
      .mockReturnValue(makeRect(0, 0, 800, 600));

    expect(providers.map((fn) => fn(view))).toEqual([{ top: 60 }]);

    hostRectSpy.mockReturnValue(makeRect(0, 0, 800, 600));
    expect(providers.map((fn) => fn(view))).toEqual([null]);

    hostRectSpy.mockRestore();
    scrollerRectSpy.mockRestore();
  });

  it('hides floating BubbleToolbar when selection rect is above clipped host top edge', () => {
    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number
    ): DOMRect =>
      ({
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
      }) as DOMRect;

    setupDocument('Hello world');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const host = container.querySelector<HTMLElement>('.beread-live-preview-host');
    expect(host).not.toBeNull();

    const scrollerRectSpy = vi
      .spyOn(view.scrollDOM, 'getBoundingClientRect')
      .mockReturnValue(makeRect(0, 0, 800, 600));
    const hostRectSpy = vi
      .spyOn(host!, 'getBoundingClientRect')
      .mockReturnValue(makeRect(0, 52, 800, 548));
    const coordsSpy = vi
      .spyOn(view, 'coordsAtPos')
      .mockReturnValue({ left: 100, right: 180, top: 12, bottom: 32 });

    act(() => {
      view.focus();
      view.dispatch({
        selection: { anchor: 6, head: 11 },
      });
      vi.advanceTimersByTime(20);
    });

    expect(screen.queryByRole('toolbar', { name: '文本格式工具栏' })).toBeNull();

    coordsSpy.mockReturnValue({ left: 100, right: 180, top: 80, bottom: 100 });
    act(() => {
      view.focus();
      view.dispatch({
        selection: { anchor: 0, head: 5 },
      });
      vi.advanceTimersByTime(20);
    });

    expect(screen.getByRole('toolbar', { name: '文本格式工具栏' })).toBeTruthy();

    coordsSpy.mockRestore();
    hostRectSpy.mockRestore();
    scrollerRectSpy.mockRestore();
  });

  it('applies strikethrough only to checked task text without leading space or ordered prefix', () => {
    setupDocument('- [x] Finish report\n1. [x] Ordered task\n- [ ] Open item');
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    expect(container.querySelector('.beread-lp-task-checked')).toBeNull();

    const struckSpans = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-lp-task-checked-text')
    );
    expect(struckSpans.map((el) => el.textContent)).toEqual([
      'Finish report',
      'Ordered task',
    ]);

    const olMarkers = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-lp-ol-marker')
    );
    expect(olMarkers.some((el) => el.textContent === '1.')).toBe(true);
    expect(
      container.querySelectorAll('.cm-line.beread-lp-list-line').length
    ).toBe(3);
  });

  it('handles Smart Enter and Smart Backspace right after [ ] and on ordered/quoted tasks', () => {
    setupDocument('- [ ] text');
    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Caret right after `[ ]` before trailing space (`- [ ]| text`) -> Enter
    act(() => {
      view.dispatch({ selection: { anchor: 5 } });
      expect(handleSmartEnter(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('- [ ]\n- [ ] text');

    // Empty `- [ ]|` -> Enter clears prefix
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '- [ ]' },
        selection: { anchor: 5 },
      });
      expect(handleSmartEnter(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('');

    // `- [ ]| text` -> Backspace removes `- [ ] ` without leaving a leading space
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '- [ ] text' },
        selection: { anchor: 5 },
      });
      expect(handleSmartBackspace(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('text');

    // Empty `- [ ]|` -> Backspace removes `- [ ]`
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '- [ ]' },
        selection: { anchor: 5 },
      });
      expect(handleSmartBackspace(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('');

    // Ordered task `1. [ ] task` -> Enter increments to `2. [ ] `
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '1. [ ] task' },
        selection: { anchor: 11 },
      });
      expect(handleSmartEnter(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('1. [ ] task\n2. [ ] ');

    // Ordered task Backspace right after `[ ]`
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '1. [ ] task' },
        selection: { anchor: 6 },
      });
      expect(handleSmartBackspace(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('task');

    // Quoted task `> - [ ] task` -> Enter continues `> - [ ] `
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '> - [ ] task' },
        selection: { anchor: 12 },
      });
      expect(handleSmartEnter(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('> - [ ] task\n> - [ ] ');

    // Quoted task Backspace peels `- [ ] ` leaving `> task`
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '> - [ ] task' },
        selection: { anchor: 7 },
      });
      expect(handleSmartBackspace(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('> task');

    // Tab indent returns false while composing
    const composingSpy = vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    expect(handleTabIndent(view, 'indent')).toBe(false);
    composingSpy.mockRestore();

    unmount();
  });

  it('guards SlashMenu keymap during IME composition so Enter/Arrow/Escape are not hijacked', () => {
    setupDocument('');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: '/' },
        selection: { anchor: 1 },
      });
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByRole('listbox', { name: '插入块' })).toBeTruthy();

    act(() => {
      fireEvent.compositionStart(view.contentDOM);
    });

    act(() => {
      fireEvent.keyDown(view.contentDOM, {
        key: 'ArrowDown',
        isComposing: true,
        keyCode: 229,
      });
      fireEvent.keyDown(view.contentDOM, {
        key: 'Enter',
        isComposing: true,
        keyCode: 229,
      });
      fireEvent.keyDown(view.contentDOM, {
        key: 'Escape',
        isComposing: true,
        keyCode: 229,
      });
    });

    expect(view.state.doc.toString()).toBe('/');
    expect(screen.getByRole('listbox', { name: '插入块' })).toBeTruthy();

    act(() => {
      fireEvent.compositionEnd(view.contentDOM);
    });
  });

  it('recovers arrow and delete keys when WebKit drops compositionend', () => {
    const content = '第一段\n\n都在这儿了。<br>\n为什么？\n\n\n\n最后一段';
    setupDocument(content);
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const caret = content.indexOf('<br>') + 4;

    act(() => {
      view.dispatch({ selection: { anchor: caret } });
      fireEvent.compositionStart(view.contentDOM);
    });

    // Keys that belong to a live composition must not end it.
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: 'ArrowLeft', keyCode: 37, isComposing: true });
      fireEvent.keyDown(view.contentDOM, { key: 'Backspace', keyCode: 229 });
    });
    expect(view.compositionStarted).toBe(true);
    expect(view.state.selection.main.head).toBe(caret);

    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: 'ArrowLeft', keyCode: 37 });
    });
    expect(view.compositionStarted).toBe(false);
    expect(view.state.selection.main.head).toBe(caret - 1);

    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: 'Backspace', keyCode: 8 });
    });
    expect(view.state.doc.toString()).toBe(content.replace('<br>', '<b>'));

    // A printable key must reach the browser's default text insertion again.
    let notPrevented = false;
    act(() => {
      notPrevented = fireEvent.keyDown(view.contentDOM, { key: 'a', keyCode: 65 });
    });
    expect(notPrevented).toBe(true);
  });

  it('ends a silently cancelled composition once its text is committed as plain insertText', () => {
    setupDocument('都在这儿了。<br>');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const commit = () =>
      view.contentDOM.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '你' })
      );

    act(() => {
      fireEvent.compositionStart(view.contentDOM);
      commit();
      // The next word starts right away: its composition must survive the pending cleanup.
      fireEvent.compositionStart(view.contentDOM);
      vi.advanceTimersByTime(100);
    });
    expect(view.compositionStarted).toBe(true);

    act(() => {
      view.dispatch({ changes: { from: 3, insert: '你' } });
      commit();
      vi.advanceTimersByTime(1000);
    });
    expect(view.compositionStarted).toBe(false);
    expect(useVaultStore.getState().content).toBe('都在这你儿了。<br>');
  });

  it('saves and unblocks the editor when a click on another line abandons a composition', () => {
    setupDocument('都在这儿了。<br>\n\n第二段');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    act(() => {
      view.dispatch({ selection: { anchor: 3 } });
      fireEvent.compositionStart(view.contentDOM);
      view.dispatch({ changes: { from: 3, insert: 'ni' }, selection: { anchor: 5 } });
      view.dispatch({ selection: { anchor: 4 }, userEvent: 'select.pointer' });
      vi.advanceTimersByTime(100);
    });
    expect(view.compositionStarted).toBe(true);

    act(() => {
      view.dispatch({ selection: { anchor: view.state.doc.length }, userEvent: 'select.pointer' });
      vi.advanceTimersByTime(1000);
    });
    expect(view.compositionStarted).toBe(false);
    expect(useVaultStore.getState().content).toContain('都在这ni儿了');
  });

  it('draws no extra row for a <br> at the end of a line', () => {
    const content = '开头\n\n第一句<br>\n第二句<br/>  \n句中<br>换行\n空一行<br><br>\n结尾';
    setupDocument(content);
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    const widgetBrs = (n: number) =>
      container.querySelectorAll('.cm-line')[n - 1].querySelectorAll('span br').length;
    expect([3, 4, 5, 6].map(widgetBrs)).toEqual([0, 0, 1, 1]);
    expect(container.querySelector('.cm-content')!.textContent).not.toContain('<br');
    // The source is untouched and shows up again under the caret.
    act(() => view.dispatch({ selection: { anchor: content.indexOf('<br>') + 2 } }));
    expect(container.querySelector('.cm-content')!.textContent).toContain('第一句<br>');
    expect(view.state.doc.toString()).toBe(content);
  });

  it.each([
    ['**第一句<br>**\n第二句', 0],
    ['***~~第一句<br>~~***\n第二句', 0],
    ['==第一句<br>==\n第二句', 0],
    ['第一句<br>\\\n第二句', 0],
    ['第一句<br>**粗**\n第二句', 1],
    ['第一句<br>*\n第二句', 1],
    ['第一句<br>\\', 1],
  ])('treats invisible syntax after <br> as the line end: %j', (body, expected) => {
    setupDocument(`开头\n\n${body}`);
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    getEditorView(container);
    expect(container.querySelectorAll('.cm-line')[2].querySelectorAll('span br')).toHaveLength(expected);
  });

  it('keeps arrows and deletion working at every caret position around <br> and blank lines', () => {
    const content = '第一段\n\n都在这儿了。<br>\n为什么？\n\n\n\n<br>\n\n最后一段\n';
    setupDocument(content);
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);
    for (let pos = 1; pos <= content.length; pos += 1) {
      act(() => {
        view.dispatch({ selection: { anchor: pos } });
        fireEvent.keyDown(view.contentDOM, { key: 'ArrowLeft', keyCode: 37 });
      });
      expect(view.state.selection.main.head).toBe(pos - 1);
    }
    act(() => {
      view.dispatch({ selection: { anchor: content.length } });
    });
    for (let left = content.length - 1; left >= 0; left -= 1) {
      act(() => {
        fireEvent.keyDown(view.contentDOM, { key: 'Backspace', keyCode: 8 });
      });
      expect(view.state.doc.length).toBe(left);
    }
  });

  it('detects Markdown links with balanced parentheses in URLs', () => {
    const wikiLine =
      'See [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)) for details.';
    const wikiDoc = Text.of([wikiLine]);
    const hit = detectMarkdownLinkAtPos(wikiDoc, 6, 6);
    expect(hit).toEqual({
      from: 4,
      to: 69,
      label: 'Rust',
      href: 'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    });

    const nestedDoc = Text.of([
      '[Doc](https://example.com/a_(b_(c)) "Title") and ![img](a_(b).png)',
    ]);
    const nestedHit = detectMarkdownLinkAtPos(nestedDoc, 2, 2);
    expect(nestedHit).toEqual({
      from: 0,
      to: 44,
      label: 'Doc',
      href: 'https://example.com/a_(b_(c))',
    });

    // Image syntax must not be detected as a regular Markdown link
    expect(detectMarkdownLinkAtPos(nestedDoc, 52, 52)).toBeNull();
  });

  it('skips YAML frontmatter fences and GFM table delimiter rows during In-Page Replace All', () => {
    const doc = [
      '---',
      'title: a-b',
      '---',
      '',
      '| Col-1 | Col-2 |',
      '| --- | :---: |',
      '| x-y | z-w |',
      '',
      'prose-text',
    ].join('\n');

    setupDocument(doc, '/DemoVault/safe-replace-all.md');
    useVaultStore.setState({
      inPageFind: {
        open: true,
        showReplace: true,
        seedQuery: '-',
        openSeq: 10,
      },
    });

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const replaceInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="替换为"]'
    );
    expect(replaceInput).not.toBeNull();
    fireEvent.change(replaceInput!, { target: { value: '_' } });

    const replaceAllBtn = container.querySelector<HTMLButtonElement>(
      'button[title="全部替换 (⌘/Ctrl+Enter)"]'
    );
    expect(replaceAllBtn).not.toBeNull();
    act(() => {
      fireEvent.click(replaceAllBtn!);
    });

    expect(view.state.doc.toString()).toBe(
      [
        '---',
        'title: a_b',
        '---',
        '',
        '| Col_1 | Col_2 |',
        '| --- | :---: |',
        '| x_y | z_w |',
        '',
        'prose_text',
      ].join('\n')
    );
  });

  it('enables drawSelection and normalizedCursorLayer unconditionally for single cursor and handles shell margin clicks without scroll jump', () => {
    setupDocument('# Heading\n\nHello 世界\n\nFooter', '/DemoVault/cursor-layer.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    expect(view.state.selection.ranges).toHaveLength(1);
    expect(container.querySelector('.cm-selectionLayer')).not.toBeNull();
    const normalizedLayer = container.querySelector<HTMLElement>(
      '.cm-cursorLayer.beread-cm-normalized-cursor-layer'
    );
    expect(normalizedLayer).not.toBeNull();

    const shell = container.querySelector<HTMLElement>('.beread-live-preview-shell');
    expect(shell).not.toBeNull();

    const contentRectSpy = vi
      .spyOn(view.contentDOM, 'getBoundingClientRect')
      .mockReturnValue({
        x: 200,
        y: 0,
        left: 200,
        right: 800,
        top: 0,
        bottom: 500,
        width: 600,
        height: 500,
        toJSON: () => ({}),
      } as DOMRect);
    const targetPos = view.state.doc.line(3).from;
    const posAtCoordsSpy = vi
      .spyOn(view, 'posAtCoords')
      .mockReturnValue(targetPos);
    const focusSpy = vi.spyOn(view.contentDOM, 'focus');

    view.scrollDOM.scrollTop = 120;

    act(() => {
      fireEvent.mouseDown(shell!, { button: 0, clientX: 40, clientY: 160 });
    });

    expect(posAtCoordsSpy).toHaveBeenCalledWith({ x: 204, y: 160 });
    expect(view.state.selection.main.head).toBe(targetPos);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(view.scrollDOM.scrollTop).toBe(120);

    act(() => {
      fireEvent.mouseDown(shell!, { button: 0, clientX: 950, clientY: 160 });
    });
    expect(posAtCoordsSpy).toHaveBeenCalledWith({ x: 796, y: 160 });

    focusSpy.mockRestore();
    posAtCoordsSpy.mockRestore();
    contentRectSpy.mockRestore();
  });

  it('applies C1 callout first/mid/last boundary classes for multi-line, single-line, and adjacent callouts plus clean list indents and empty quote lines', () => {
    const doc = [
      'Intro',
      '',
      '> [!note] Multi',
      '> Middle line',
      '> Last line',
      '',
      '> [!tip] Solo',
      '',
      '> [!info] First',
      '> First body',
      '> [!warning] Second',
      '> Second body',
      '',
      '> [!note] Tasks',
      '>',
      '> - item inside callout',
    ].join('\n');
    setupDocument(doc, '/DemoVault/c1-callouts.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const calloutLines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-callout-line')
    );
    expect(calloutLines).toHaveLength(11);

    // 3-line callout: first / mid / last
    expect(calloutLines[0].classList.contains('beread-lp-callout-first')).toBe(true);
    expect(calloutLines[0].classList.contains('beread-lp-callout-mid')).toBe(false);
    expect(calloutLines[0].classList.contains('beread-lp-callout-last')).toBe(false);

    expect(calloutLines[1].classList.contains('beread-lp-callout-first')).toBe(false);
    expect(calloutLines[1].classList.contains('beread-lp-callout-mid')).toBe(true);
    expect(calloutLines[1].classList.contains('beread-lp-callout-last')).toBe(false);

    expect(calloutLines[2].classList.contains('beread-lp-callout-first')).toBe(false);
    expect(calloutLines[2].classList.contains('beread-lp-callout-mid')).toBe(false);
    expect(calloutLines[2].classList.contains('beread-lp-callout-last')).toBe(true);

    // Single-line callout: both first and last
    expect(calloutLines[3].classList.contains('beread-lp-callout-first')).toBe(true);
    expect(calloutLines[3].classList.contains('beread-lp-callout-mid')).toBe(false);
    expect(calloutLines[3].classList.contains('beread-lp-callout-last')).toBe(true);

    // Adjacent callouts: first / last, then first / last
    expect(calloutLines[4].classList.contains('beread-lp-callout-first')).toBe(true);
    expect(calloutLines[4].classList.contains('beread-lp-callout-last')).toBe(false);
    expect(calloutLines[5].classList.contains('beread-lp-callout-last')).toBe(true);
    expect(calloutLines[5].classList.contains('beread-lp-callout-mid')).toBe(false);
    expect(calloutLines[6].classList.contains('beread-lp-callout-first')).toBe(true);
    expect(calloutLines[6].classList.contains('beread-lp-callout-last')).toBe(false);
    expect(calloutLines[7].classList.contains('beread-lp-callout-last')).toBe(true);

    // List inside callout uses CALLOUT_INDENT_PX (26) + BULLET_HANG_PX (23) = 49px
    const calloutListLineEl = calloutLines[10];
    expect(calloutListLineEl.classList.contains('beread-lp-list-line')).toBe(true);
    expect(calloutListLineEl.getAttribute('style')).toContain(
      '--lp-list-indent: 49px'
    );
    expect(calloutListLineEl.getAttribute('style')).toContain(
      '--lp-list-hang: 23px'
    );

    // Revealing raw list prefix sets --lp-list-hang: 0px
    const listDocLine = view.state.doc.line(16);
    act(() => {
      view.dispatch({
        selection: { anchor: listDocLine.from + '> '.length },
      });
    });
    const updatedCalloutListEl = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-callout-line')
    )[10];
    expect(updatedCalloutListEl.getAttribute('style')).toContain(
      '--lp-list-hang: 0px'
    );

    // Empty `>` line inside callout keeps spacer at line end and only reveals `>` strictly before prefixEnd
    const emptyQuoteLine = view.state.doc.line(15);
    act(() => {
      view.dispatch({ selection: { anchor: emptyQuoteLine.to } });
    });
    const emptyLineAtEnd = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-callout-line')
    )[9];
    expect(emptyLineAtEnd.querySelector('.beread-lp-quote-empty-spacer')).not.toBeNull();
    expect(emptyLineAtEnd.textContent ?? '').not.toContain('>');

    act(() => {
      view.dispatch({ selection: { anchor: emptyQuoteLine.from } });
    });
    const emptyLineAtStart = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-callout-line')
    )[9];
    expect(emptyLineAtStart.textContent).toBe('>');
  });

  it('renders TableBlockWidget with V2 smart table frame, hover xbar, and clean disposal while preserving surgical cell edits, IME Enter guard, and keyboard exit', () => {
    // jsdom has no layout: give table containers a width so smart layout runs.
    const tableWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return /beread-(?:lp-)?table-(?:wrap|scroll|frame)/.test(this.className) ? 720 : 0;
      });
    onTestFinished(() => tableWidthSpy.mockRestore());
    const tableDoc = [
      'Before table',
      '',
      '| Name    |   Role   | Notes |',
      '| :------ | :------: | ----- |',
      '| Alice   |   Dev    | Writes code |',
      '| Charlie |   PM     | Plans roadmap |',
      '',
      'After table',
    ].join('\n');
    setupDocument(tableDoc, '/DemoVault/v2-smart-table.md');
    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const wrap = container.querySelector<HTMLElement>('.beread-lp-table-wrap');
    expect(wrap).not.toBeNull();
    expect(wrap!.classList.contains('is-breakout')).toBe(false);

    const frame = wrap!.querySelector<HTMLElement>('.beread-lp-table-frame');
    expect(frame).not.toBeNull();
    expect(frame!.hasAttribute('data-overflow')).toBe(true);
    expect(frame!.hasAttribute('data-can-scroll-left')).toBe(true);
    expect(frame!.hasAttribute('data-can-scroll-right')).toBe(true);

    const scroll = frame!.querySelector<HTMLElement>('.beread-lp-table-scroll');
    expect(scroll).not.toBeNull();
    expect(frame!.querySelector('.beread-table-xbar')).not.toBeNull();
    expect(frame!.querySelector('.beread-table-xbar-track')).not.toBeNull();
    expect(frame!.querySelector('.beread-table-xbar-thumb')).not.toBeNull();

    const table = scroll!.querySelector<HTMLTableElement>(
      'table.beread-lp-table'
    );
    expect(table).not.toBeNull();
    expect(table!.dataset.smartCols).toBe('true');
    expect(table!.querySelector('colgroup[data-smart-colgroup="true"]')).not.toBeNull();

    // Surgical cell edit preserves untouched rows/padding and keeps smart table layout active
    const cell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
    );
    expect(cell).not.toBeNull();
    act(() => {
      cell!.textContent = 'Bob';
      fireEvent.blur(cell!);
      vi.advanceTimersByTime(160);
    });

    const lines = useVaultStore.getState().content.split('\n');
    expect(lines[2]).toBe('| Name    |   Role   | Notes |');
    expect(lines[3]).toBe('| :------ | :------: | ----- |');
    expect(lines[4]).toMatch(/\|\s*Bob\s*\|\s*Dev\s*\|\s*Writes code\s*\|/);
    expect(lines[5]).toBe('| Charlie |   PM     | Plans roadmap |');
    expect(
      container.querySelector('.beread-lp-table colgroup[data-smart-colgroup="true"]')
    ).not.toBeNull();
    expect(wrap!.classList.contains('is-breakout')).toBe(false);

    // Post-compositionend Enter within 100ms prevents default newline insertion and does not append a new row
    const lastRowCell = container.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="1"][data-col="0"][contenteditable="true"]'
    );
    expect(lastRowCell).not.toBeNull();
    const docBeforeIme = view.state.doc.toString();
    const postImeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      fireEvent.compositionStart(lastRowCell!);
      fireEvent.compositionEnd(lastRowCell!);
      lastRowCell!.dispatchEvent(postImeEnter);
    });
    expect(postImeEnter.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(docBeforeIme);

    // Non-collapsed selection in header row does NOT exit the table on ArrowUp
    const headerCell = container.querySelector<HTMLElement>(
      '.beread-lp-table th[data-row="-1"][data-col="0"][contenteditable="true"]'
    );
    expect(headerCell).not.toBeNull();
    const posBeforeNonCollapsed = view.state.selection.main.head;
    act(() => {
      fireEvent.focus(headerCell!);
      const sel = window.getSelection();
      const textNode = headerCell!.firstChild;
      if (sel && textNode) {
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, 2);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      fireEvent.keyDown(headerCell!, { key: 'ArrowUp' });
    });
    expect(view.state.selection.main.head).toBe(posBeforeNonCollapsed);

    // Collapsed caret on header row exits cleanly before the table on ArrowUp
    act(() => {
      window.getSelection()?.removeAllRanges();
      fireEvent.keyDown(headerCell!, { key: 'ArrowUp' });
    });
    expect(view.state.selection.main.head).toBeLessThan(
      view.state.doc.line(3).from
    );

    // ArrowDown on last row exits cleanly after the table
    act(() => {
      fireEvent.keyDown(lastRowCell!, { key: 'ArrowDown' });
    });
    expect(view.state.selection.main.head).toBeGreaterThan(
      view.state.doc.line(6).to
    );

    // Escape cancels edit and places CM6 selection after the table
    act(() => {
      fireEvent.focus(cell!);
      cell!.textContent = 'Unsaved';
      fireEvent.keyDown(cell!, { key: 'Escape' });
    });
    expect(view.state.selection.main.head).toBeGreaterThan(
      view.state.doc.line(6).to
    );
    expect(view.state.doc.toString()).not.toContain('Unsaved');

    // Smart table frame scroll listener is active and cleanly disposed on unmount
    act(() => {
      scroll!.dispatchEvent(new Event('scroll'));
    });
    expect(frame!.classList.contains('is-scrolling-x')).toBe(true);

    unmount();
    expect(frame!.classList.contains('is-scrolling-x')).toBe(false);
    scroll!.dispatchEvent(new Event('scroll'));
    expect(frame!.classList.contains('is-scrolling-x')).toBe(false);
  });

  describe('table cell edited while the document changes externally', () => {
    const base = ['| A | B |', '| --- | --- |', '| one | two |', '| three | four |', '', 'End'].join('\n');
    const setup = () => {
      setupDocument(base);
      const notifyStatus = vi.fn();
      useVaultStore.setState({ notifyStatus });
      const { container } = render(<LivePreviewEditor colorMode="light" />);
      const view = getEditorView(container);
      const cell = (row: number, col: number) =>
        container.querySelector<HTMLElement>(`[data-lp-table-cell][data-row="${row}"][data-col="${col}"]`)!;
      const replace = async (from: string, to: string) => {
        await act(async () => {
          const at = view.state.doc.toString().indexOf(from);
          view.dispatch({ changes: { from: at, to: at + from.length, insert: to } });
          for (let i = 0; i < 10; i++) await Promise.resolve();
        });
      };
      return { container, view, cell, replace, notifyStatus };
    };

    it('follows the external value when the focused cell is untouched', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      act(() => cell(0, 0).focus());
      await replace('one', 'ONE');
      act(() => cell(0, 0).blur());
      expect(view.state.doc.toString()).toContain('| ONE | two |');
      expect(notifyStatus).not.toHaveBeenCalled();
    });

    it('keeps the user version and says so when both changed the cell', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      act(() => cell(0, 0).focus());
      cell(0, 0).textContent = 'mine';
      await replace('one', 'ONE');
      act(() => cell(0, 0).blur());
      expect(view.state.doc.toString()).toContain('| mine | two |');
      expect(notifyStatus).toHaveBeenCalledTimes(1);
    });

    it('moves the draft along when a row is inserted above, and reports it when its row is gone', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      act(() => cell(1, 0).focus());
      cell(1, 0).textContent = 'draft';
      await replace('| one | two |', '| new | row |\n| one | two |');
      expect(document.activeElement).toBe(cell(2, 0));
      expect(cell(2, 0).textContent).toBe('draft');
      const backup = vi.spyOn(bridge, 'saveUnsavedBackup').mockResolvedValue('/v/.beread/snapshots/unsaved-1-a.md');
      onTestFinished(() => backup.mockRestore());
      await replace('| three | four |\n', '');
      expect(notifyStatus).toHaveBeenCalledTimes(1);
      expect(notifyStatus.mock.calls[0][0]).toContain('draft');
      expect(notifyStatus.mock.calls[0][0]).toMatch(/冲突|conflict/);
      expect(notifyStatus.mock.calls[0][0]).toContain('unsaved-1-a.md');
      expect(backup.mock.calls[0][1]).toContain('| draft | four |');
      expect(backup.mock.calls[0][1]).toContain('End');
      expect(view.state.doc.toString()).not.toContain('draft');
    });

    it('does not move a draft into the row that replaced its deleted row', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      await replace('| three | four |', '| one | four |');
      const backup = vi.spyOn(bridge, 'saveUnsavedBackup').mockRejectedValue(new Error('disk full'));
      onTestFinished(() => backup.mockRestore());
      act(() => cell(0, 0).focus());
      cell(0, 0).textContent = 'draft';
      await replace('| one | two |\n', '');
      expect(notifyStatus).toHaveBeenCalledTimes(1);
      expect(notifyStatus.mock.calls[0][0]).toContain('draft');
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(view.state.doc.toString()).toContain('| one | four |');
      expect(view.state.doc.toString()).not.toContain('draft');
    });

    it('keeps the draft with its row when rows are reordered', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      act(() => cell(0, 0).focus());
      cell(0, 0).textContent = 'draft';
      await replace('| one | two |\n| three | four |', '| three | four |\n| one | two |');
      expect(document.activeElement).toBe(cell(1, 0));
      act(() => cell(1, 0).blur());
      expect(view.state.doc.toString()).toContain('| three | four |\n| draft | two |');
      expect(notifyStatus).not.toHaveBeenCalled();
    });

    it('backs up the draft when its row cannot be told apart after a same-size change', async () => {
      const { view, cell, replace, notifyStatus } = setup();
      const backup = vi.spyOn(bridge, 'saveUnsavedBackup').mockResolvedValue('/v/.beread/snapshots/unsaved-1-a.md');
      onTestFinished(() => backup.mockRestore());
      act(() => cell(0, 0).focus());
      cell(0, 0).textContent = 'draft';
      await replace('| one | two |', '| five | six |');
      expect(notifyStatus).toHaveBeenCalledTimes(1);
      expect(backup.mock.calls[0][1]).toContain('| draft | two |');
      expect(view.state.doc.toString()).toContain('| five | six |');
      expect(view.state.doc.toString()).not.toContain('draft');
    });

    it('commits the focused cell before a table button rewrites the table', () => {
      const { container, view, cell } = setup();
      act(() => cell(0, 0).focus());
      cell(0, 0).textContent = 'mine';
      act(() => container.querySelector<HTMLElement>('.beread-lp-table-btn')!.click());
      const text = view.state.doc.toString();
      expect(text).toContain('mine');
      expect(text.split('\n').filter((l) => l.startsWith('|'))).toHaveLength(5);
    });
  });

  it('places CM6 cursor inside the fence when clicking a rendered DiagramBlockWidget body', () => {
    const doc = ['Intro', '', '$$', 'E = mc^2', '$$', '', 'Outro'].join('\n');
    setupDocument(doc, '/DemoVault/diagram-click.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const diagramBody = container.querySelector<HTMLElement>(
      '.beread-lp-diagram-body'
    );
    expect(diagramBody).not.toBeNull();

    act(() => {
      fireEvent.click(diagramBody!, { button: 0 });
    });

    const mathBodyLine = view.state.doc.line(4);
    expect(mathBodyLine.text).toBe('E = mc^2');
    expect(view.state.selection.main.head).toBe(mathBodyLine.from);
    expect(container.querySelector('.beread-lp-diagram')).toBeNull();
  });

  it('immediately decorates trailing empty line 2 with .beread-lp-blank-line on first Enter after # Heading and keeps decorating on second Enter', () => {
    setupDocument('# Heading', '/DemoVault/h1-double-enter.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const endOfH1 = view.state.doc.line(1).to;
    // First Enter at EOF after `# Heading` creates trailing empty line 2
    act(() => {
      view.dispatch({
        changes: { from: endOfH1, to: endOfH1, insert: '\n' },
        selection: { anchor: endOfH1 + 1 },
        userEvent: 'input',
      });
    });

    expect(view.state.doc.lines).toBe(2);
    const linesAfterFirstEnter = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line')
    );
    expect(linesAfterFirstEnter).toHaveLength(2);
    expect(linesAfterFirstEnter[0].classList.contains('beread-lp-h1')).toBe(true);
    expect(
      linesAfterFirstEnter[1].classList.contains('beread-lp-blank-line')
    ).toBe(true);

    // Second Enter creates trailing empty line 3; both lines 2 and 3 carry .beread-lp-blank-line
    act(() => {
      view.dispatch({
        changes: { from: endOfH1 + 1, to: endOfH1 + 1, insert: '\n' },
        selection: { anchor: endOfH1 + 2 },
        userEvent: 'input',
      });
    });

    expect(view.state.doc.lines).toBe(3);
    const linesAfterSecondEnter = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line')
    );
    expect(linesAfterSecondEnter).toHaveLength(3);
    expect(
      linesAfterSecondEnter[1].classList.contains('beread-lp-blank-line')
    ).toBe(true);
    expect(
      linesAfterSecondEnter[2].classList.contains('beread-lp-blank-line')
    ).toBe(true);
  });

  it('applies Q3 plain blockquote first/mid/last classes and recognizes all official Obsidian Callout aliases', () => {
    const doc = [
      'Intro',
      '',
      '> Multi quote 1',
      '> Multi quote 2',
      '> Multi quote 3',
      '',
      '> Solo quote',
      '',
      '> [!tldr] Quick summary',
      '> [!hint] Helpful hint',
      '> [!done] Completed item',
      '> [!faq] Common question',
      '> [!attention] Watch out',
      '> [!fail] Build failed',
      '> [!missing] File missing',
      '> [!cite] Source citation',
    ].join('\n');
    setupDocument(doc, '/DemoVault/q3-quotes-callouts.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);

    const plainQuotes = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.cm-line.beread-lp-quote-line:not(.beread-lp-callout-line)'
      )
    );
    expect(plainQuotes).toHaveLength(4);

    // 3-line quote: first / mid / last
    expect(plainQuotes[0].classList.contains('beread-lp-quote-first')).toBe(true);
    expect(plainQuotes[0].classList.contains('beread-lp-quote-mid')).toBe(false);
    expect(plainQuotes[0].classList.contains('beread-lp-quote-last')).toBe(false);

    expect(plainQuotes[1].classList.contains('beread-lp-quote-first')).toBe(false);
    expect(plainQuotes[1].classList.contains('beread-lp-quote-mid')).toBe(true);
    expect(plainQuotes[1].classList.contains('beread-lp-quote-last')).toBe(false);

    expect(plainQuotes[2].classList.contains('beread-lp-quote-first')).toBe(false);
    expect(plainQuotes[2].classList.contains('beread-lp-quote-mid')).toBe(false);
    expect(plainQuotes[2].classList.contains('beread-lp-quote-last')).toBe(true);

    // Single-line quote: both first and last
    expect(plainQuotes[3].classList.contains('beread-lp-quote-first')).toBe(true);
    expect(plainQuotes[3].classList.contains('beread-lp-quote-mid')).toBe(false);
    expect(plainQuotes[3].classList.contains('beread-lp-quote-last')).toBe(true);

    // Callout lines must not carry plain quote boundary classes
    const calloutLines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-callout-line')
    );
    expect(calloutLines).toHaveLength(8);
    for (const cl of calloutLines) {
      expect(cl.classList.contains('beread-lp-quote-first')).toBe(false);
      expect(cl.classList.contains('beread-lp-quote-mid')).toBe(false);
      expect(cl.classList.contains('beread-lp-quote-last')).toBe(false);
    }

    const headers = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-lp-callout-header')
    );
    expect(headers).toHaveLength(8);
    expect(headers[0].classList.contains('beread-lp-callout-tone-abstract')).toBe(true);
    expect(headers[1].classList.contains('beread-lp-callout-tone-tip')).toBe(true);
    expect(headers[2].classList.contains('beread-lp-callout-tone-success')).toBe(true);
    expect(headers[3].classList.contains('beread-lp-callout-tone-question')).toBe(true);
    expect(headers[4].classList.contains('beread-lp-callout-tone-warning')).toBe(true);
    expect(headers[5].classList.contains('beread-lp-callout-tone-danger')).toBe(true);
    expect(headers[6].classList.contains('beread-lp-callout-tone-danger')).toBe(true);
    expect(headers[7].classList.contains('beread-lp-callout-tone-quote')).toBe(true);
  });

  it('decorates E2 hierarchical and priority #tags while excluding headings, links, code, and pure digits, revealing source on caret overlap', () => {
    const doc = [
      'Intro',
      '',
      '# Heading Should Not Tag',
      'Tags: #project/frontend #p0 #p2 and #123 and `#code-tag` and [link](https://example.com/#frag)',
    ].join('\n');
    setupDocument(doc, '/DemoVault/e2-tags.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const tags = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-tag.beread-lp-tag')
    );
    expect(tags).toHaveLength(3);
    expect(tags[0].dataset.tag).toBe('project/frontend');
    expect(tags[0].querySelector('.beread-tag-parent')?.textContent).toBe('project');
    expect(tags[0].querySelector('.beread-tag-sep')?.textContent).toBe('/');
    expect(tags[0].querySelector('.beread-tag-leaf')?.textContent).toBe('frontend');
    expect(tags[1].dataset.tag).toBe('p0');
    expect(tags[1].dataset.tagPriority).toBe('p0');
    expect(tags[2].dataset.tag).toBe('p2');
    expect(tags[2].dataset.tagPriority).toBe('p2');

    // Moving caret inside #project/frontend reveals its raw source while keeping #p0/#p2 decorated
    const tagPos = doc.indexOf('#project/frontend') + 3;
    act(() => {
      view.dispatch({ selection: { anchor: tagPos } });
    });
    const remainingTags = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-tag.beread-lp-tag')
    );
    expect(remainingTags.map((el) => el.dataset.tag)).toEqual(['p0', 'p2']);
  });

  it('renders E3 note embed cards for resolved and missing targets, opens on button click, and reveals raw syntax on caret focus', () => {
    const doc = [
      'Intro',
      '',
      '![[TargetNote]]',
      '',
      '![[MissingNote]]',
    ].join('\n');
    setupDocument(doc, '/DemoVault/e3-embeds.md');
    const openFileAtTarget = vi.fn().mockResolvedValue(undefined);
    useVaultStore.setState({
      tree: [
        {
          name: 'e3-embeds.md',
          path: '/DemoVault/e3-embeds.md',
          isDir: false,
        },
        {
          name: 'TargetNote.md',
          path: '/DemoVault/TargetNote.md',
          isDir: false,
        },
      ],
      tabDocs: {
        ...useVaultStore.getState().tabDocs,
        '/DemoVault/TargetNote.md': {
          path: '/DemoVault/TargetNote.md',
          content: '# Target Heading\n\nEmbedded preview paragraph.',
          savedContent: '# Target Heading\n\nEmbedded preview paragraph.',
          lastDiskContent: '# Target Heading\n\nEmbedded preview paragraph.',
          sha256: 'target-sha',
          isDirty: false,
          externalConflict: null,
          undoStack: [],
          redoStack: [],
          loaded: true,
        },
      },
      openFileAtTarget,
    });

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const cards = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-embed-card.beread-lp-embed-card')
    );
    expect(cards).toHaveLength(2);
    expect(cards[0].classList.contains('is-missing')).toBe(false);
    expect(cards[0].querySelector('.beread-embed-title')?.textContent).toBe('TargetNote');
    expect(cards[0].querySelector('.beread-embed-body')?.textContent).toContain(
      'Embedded preview paragraph.'
    );

    expect(cards[1].classList.contains('is-missing')).toBe(true);
    expect(cards[1].querySelector('.beread-embed-missing')?.textContent).toContain(
      'MissingNote'
    );

    // Clicking the open button dispatches existing wikilink navigation
    const openBtn = cards[0].querySelector<HTMLButtonElement>('.beread-embed-open-btn');
    expect(openBtn).not.toBeNull();
    act(() => {
      fireEvent.click(openBtn!, { button: 0 });
    });
    expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/TargetNote.md', undefined);

    // Moving caret onto the embed line reveals raw `![[TargetNote]]`
    const embedLinePos = view.state.doc.line(3).from + 4;
    act(() => {
      view.dispatch({ selection: { anchor: embedLinePos } });
    });
    const remainingCards = container.querySelectorAll<HTMLElement>(
      '.beread-embed-card.beread-lp-embed-card'
    );
    expect(remainingCards).toHaveLength(1);
    expect(remainingCards[0].dataset.embedTarget).toBe('MissingNote');
  });

  it('preserves standalone media embeds inside E3 note embed previews and shows missing-heading state for ![[Note#Missing]]', () => {
    const doc = [
      'Intro',
      '',
      '![[TargetNote]]',
      '',
      '![[TargetNote#NonExistentSection]]',
    ].join('\n');
    setupDocument(doc, '/DemoVault/e3-media-and-missing-heading.md');
    useVaultStore.setState({
      tree: [
        {
          name: 'e3-media-and-missing-heading.md',
          path: '/DemoVault/e3-media-and-missing-heading.md',
          isDir: false,
        },
        {
          name: 'TargetNote.md',
          path: '/DemoVault/TargetNote.md',
          isDir: false,
        },
        {
          name: 'diagram.png',
          path: '/DemoVault/diagram.png',
          isDir: false,
        },
      ],
      tabDocs: {
        ...useVaultStore.getState().tabDocs,
        '/DemoVault/TargetNote.md': {
          path: '/DemoVault/TargetNote.md',
          content: '# Real Section\n\n![[diagram.png]]\n\n![[NestedNote]]\n\nBody text.',
          savedContent: '# Real Section\n\n![[diagram.png]]\n\n![[NestedNote]]\n\nBody text.',
          lastDiskContent: '# Real Section\n\n![[diagram.png]]\n\n![[NestedNote]]\n\nBody text.',
          sha256: 'target-sha-2',
          isDirty: false,
          externalConflict: null,
          undoStack: [],
          redoStack: [],
          loaded: true,
        },
      },
    });

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const cards = Array.from(
      container.querySelectorAll<HTMLElement>('.beread-embed-card.beread-lp-embed-card')
    );
    expect(cards).toHaveLength(2);

    // Finding 3: standalone image embed ![[diagram.png]] is preserved as <img>, while nested note embed flattens to wikilink
    expect(cards[0].classList.contains('is-missing')).toBe(false);
    expect(cards[0].querySelector('.beread-embed-body img')).not.toBeNull();
    expect(cards[0].querySelector('.beread-embed-body a.beread-wikilink')?.textContent).toBe(
      'NestedNote'
    );

    // Finding 4: ![[TargetNote#NonExistentSection]] renders missing-heading state instead of full note
    expect(cards[1].classList.contains('is-missing')).toBe(true);
    expect(cards[1].querySelector('.beread-embed-missing')?.textContent).toContain(
      '#NonExistentSection'
    );
    expect(cards[1].querySelector('.beread-embed-body')?.textContent).not.toContain(
      'Body text.'
    );
  });

  it('decorates E4 <abbr> tooltips, E5 diff and E7 dataview fenced widgets, E6 dual-state Obsidian comments, and E7 inline fields with raw reveal on selection', () => {
    const doc = [
      'Intro',
      '',
      'Use <abbr title="Large Language Model">LLM</abbr> wisely.',
      '',
      '```diff',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '```',
      '',
      '```dataview',
      'TABLE status FROM "Projects"',
      '```',
      '',
      'Visible %%private note%% end',
      '',
      '%%',
      'Multiline private comment',
      '%%',
      '',
      'status:: Active',
      'Meta [owner:: Alice] and (due:: 2026-12-31)',
    ].join('\n');
    setupDocument(doc, '/DemoVault/e4-e7-parity.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // E4: <abbr> tooltip markup
    const abbrEl = container.querySelector<HTMLElement>(
      '.beread-lp-inline-html abbr.beread-abbr'
    );
    expect(abbrEl).not.toBeNull();
    expect(abbrEl!.getAttribute('data-tooltip')).toBe('Large Language Model');
    expect(abbrEl!.textContent).toBe('LLM');

    // E5: diff block widget
    const diffWidget = container.querySelector<HTMLElement>('.beread-lp-diff-widget');
    expect(diffWidget).not.toBeNull();
    expect(diffWidget!.querySelector('.beread-code-block.is-diff')).not.toBeNull();
    expect(diffWidget!.querySelector('.beread-diff-line.is-del')).not.toBeNull();
    expect(diffWidget!.querySelector('.beread-diff-line.is-add')).not.toBeNull();

    // E7: dataview card widget
    const dvWidget = container.querySelector<HTMLElement>('.beread-lp-dataview-widget');
    expect(dvWidget).not.toBeNull();
    expect(dvWidget!.querySelector('.beread-dataview-card')).not.toBeNull();
    expect(dvWidget!.querySelector('.beread-dv-badge')?.textContent).toBe(
      'TABLE'
    );

    // E6: inline Obsidian comment pill & multiline comment block
    const inlineCommentSpans = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.beread-lp-obs-comment:not(.cm-line)'
      )
    );
    expect(inlineCommentSpans).toHaveLength(3);
    expect(inlineCommentSpans.map((el) => el.textContent).join('')).toBe(
      '%%private note%%'
    );
    expect(
      inlineCommentSpans[0].classList.contains('beread-lp-obs-comment-open')
    ).toBe(true);
    expect(
      inlineCommentSpans[0].classList.contains('beread-lp-obs-comment-delim')
    ).toBe(true);
    expect(
      inlineCommentSpans[1].classList.contains('beread-lp-obs-comment-body')
    ).toBe(true);
    expect(
      inlineCommentSpans[2].classList.contains('beread-lp-obs-comment-close')
    ).toBe(true);
    expect(
      inlineCommentSpans[2].classList.contains('beread-lp-obs-comment-delim')
    ).toBe(true);

    const multilineCommentLines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-obs-comment-block')
    );
    expect(multilineCommentLines).toHaveLength(3);
    expect(
      multilineCommentLines[0].classList.contains('beread-lp-obs-comment-first')
    ).toBe(true);
    expect(
      multilineCommentLines[1].classList.contains('beread-lp-obs-comment-mid')
    ).toBe(true);
    expect(
      multilineCommentLines[2].classList.contains('beread-lp-obs-comment-last')
    ).toBe(true);

    // E7: inline field split chips (line-leading, bracketed, parenthesized)
    const fields = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.beread-inline-field.beread-lp-inline-field'
      )
    );
    expect(fields).toHaveLength(3);
    expect(
      fields.map((el) => [
        el.querySelector('.beread-inline-field-key')?.textContent,
        el.querySelector('.beread-inline-field-val')?.textContent,
      ])
    ).toEqual([
      ['status', 'Active'],
      ['owner', 'Alice'],
      ['due', '2026-12-31'],
    ]);

    // Caret inside inline comment reveals raw unadorned text
    const commentPos = doc.indexOf('private note') + 2;
    act(() => {
      view.dispatch({ selection: { anchor: commentPos } });
    });
    expect(
      container.querySelectorAll('.beread-lp-obs-comment:not(.cm-line)')
    ).toHaveLength(0);

    // Caret inside [owner:: Alice] reveals raw markdown while keeping other fields decorated
    const ownerPos = doc.indexOf('[owner:: Alice]') + 3;
    act(() => {
      view.dispatch({ selection: { anchor: ownerPos } });
    });
    const remainingFields = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.beread-inline-field.beread-lp-inline-field'
      )
    );
    expect(remainingFields.map((el) => el.dataset.fieldKey)).toEqual([
      'status',
      'due',
    ]);

    // Clicking diff widget moves caret into the fenced block body and reveals raw lines
    const diffWidgetToClick = container.querySelector<HTMLElement>(
      '.beread-lp-diff-widget .beread-code-block'
    );
    expect(diffWidgetToClick).not.toBeNull();
    act(() => {
      fireEvent.click(diffWidgetToClick!, { button: 0 });
    });
    const diffBodyLine = view.state.doc.line(6);
    expect(diffBodyLine.text).toBe('-const oldVal = 1;');
    expect(view.state.selection.main.head).toBe(diffBodyLine.from);
    expect(container.querySelector('.beread-lp-diff-widget')).toBeNull();
  });

  it('applies beread-lp-quote-blank-line on unfocused empty quote separator lines and non-header-adjacent callout separators', () => {
    const doc = [
      'Intro paragraph',
      '',
      '> Quote paragraph one',
      '>',
      '> Quote paragraph two',
      '',
      '> [!note] Callout Title',
      '>',
      '> Callout paragraph one',
      '>',
      '> Callout paragraph two',
    ].join('\n');

    setupDocument(doc, '/DemoVault/quote-spacing.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const cmContent = container.querySelector('.cm-content') as HTMLElement;
    const view = EditorView.findFromDOM(cmContent)!;
    expect(view).not.toBeNull();

    // Place caret on line 1 so all blockquote/callout lines are unfocused
    act(() => {
      view.dispatch({ selection: { anchor: 0 } });
    });

    const lines = Array.from(container.querySelectorAll<HTMLElement>('.cm-line'));
    // Line 4 (`>` between plain quote paragraphs) gets `.beread-lp-quote-blank-line`
    expect(lines[3].classList.contains('beread-lp-quote-line')).toBe(true);
    expect(lines[3].classList.contains('beread-lp-quote-blank-line')).toBe(true);

    // Line 8 (`>` directly below callout header) stays `.beread-lp-callout-sep-line`, NOT quote-blank-line
    expect(lines[7].classList.contains('beread-lp-callout-sep-line')).toBe(true);
    expect(lines[7].classList.contains('beread-lp-quote-blank-line')).toBe(false);

    // Line 10 (`>` between callout body paragraphs) gets `.beread-lp-quote-blank-line`
    expect(lines[9].classList.contains('beread-lp-callout-line')).toBe(true);
    expect(lines[9].classList.contains('beread-lp-quote-blank-line')).toBe(true);
    expect(lines[9].classList.contains('beread-lp-callout-sep-line')).toBe(false);

    // Focusing the empty plain quote separator removes `.beread-lp-quote-blank-line`
    const emptyQuoteLine = view.state.doc.line(4);
    act(() => {
      view.dispatch({ selection: { anchor: emptyQuoteLine.from } });
    });
    const updatedLines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line')
    );
    expect(updatedLines[3].classList.contains('beread-lp-quote-blank-line')).toBe(
      false
    );

    cleanup();

    // Consecutive > paragraphs get beread-lp-quote-para-gap, while hard breaks and multi-line list continuations do not
    const listAndPoemDoc = [
      'Caret anchor',
      '',
      '> 第一段摘要。',
      '> 第二段裁决。',
      '',
      '> 床前明月光  ',
      '> 疑是地上霜',
      '',
      '> - 列表项首行',
      '>   列表续行二',
      '>   列表续行三',
    ].join('\n');
    setupDocument(listAndPoemDoc, '/DemoVault/quote-list-cont.md');
    const { container: c2 } = render(<LivePreviewEditor colorMode="light" />);
    const v2 = EditorView.findFromDOM(c2.querySelector('.cm-content') as HTMLElement)!;
    act(() => {
      v2.dispatch({ selection: { anchor: 0 } });
    });
    const l2 = Array.from(c2.querySelectorAll<HTMLElement>('.cm-line'));
    // Consecutive paragraphs: line 3 has para-gap, line 4 (last) does not
    expect(l2[2].classList.contains('beread-lp-quote-para-gap')).toBe(true);
    expect(l2[3].classList.contains('beread-lp-quote-para-gap')).toBe(false);
    // Hard break (`  ` at end of line 6): NO para-gap
    expect(l2[5].classList.contains('beread-lp-quote-para-gap')).toBe(false);
    // Multi-line list item + continuations (lines 9, 10, 11): NO para-gap on any line
    expect(l2[8].classList.contains('beread-lp-quote-para-gap')).toBe(false);
    expect(l2[9].classList.contains('beread-lp-quote-para-gap')).toBe(false);
    expect(l2[10].classList.contains('beread-lp-quote-para-gap')).toBe(false);
  });

  it('decorates bare URLs, <autolinks>, and [label][ref] / [label][] reference links and opens https:// and file:// .md on Cmd+click', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const selectFileMock = vi.fn().mockResolvedValue(undefined);

    try {
      const doc = [
        'Caret anchor line',
        '',
        'Bare url https://example.com/bare and CJK详见https://example.com/cjk。',
        'Angle <https://example.com/auto> and <mailto:dev@example.com> here.',
        'Refs [Guide][ref-docs] and [LocalNote][] plus `https://ignored.example/code`.',
        '',
        '[ref-docs]: https://example.com/ref-target',
        '[LocalNote]: file:///Users/reader/OtherVault/ref-note.md',
      ].join('\n');

      setupDocument(doc, '/DemoVault/links-live.md');
      useVaultStore.setState({
        selectFile: selectFileMock as unknown as ReturnType<
          typeof useVaultStore.getState
        >['selectFile'],
      });

      const { container } = render(<LivePreviewEditor colorMode="light" />);
      const cmContent = container.querySelector('.cm-content') as HTMLElement;
      const view = EditorView.findFromDOM(cmContent)!;

      // Keep caret on line 1 so all link lines are unfocused
      act(() => {
        view.dispatch({ selection: { anchor: 0 } });
      });

      const decoratedLinks = Array.from(
        container.querySelectorAll<HTMLElement>('.beread-lp-link[data-lp-link="true"]')
      );
      const hrefs = decoratedLinks.map((el) => el.getAttribute('data-lp-href'));
      expect(hrefs).toEqual([
        'https://example.com/bare',
        'https://example.com/cjk',
        'https://example.com/auto',
        'mailto:dev@example.com',
        'https://example.com/ref-target',
        'file:///Users/reader/OtherVault/ref-note.md',
      ]);

      // Inline code URL must NOT be decorated as a link
      expect(hrefs).not.toContain('https://ignored.example/code');

      // Angle-bracket autolinks hide `<` and `>` when unfocused
      const angleLine = container.querySelectorAll<HTMLElement>('.cm-line')[3];
      expect(angleLine.textContent).not.toContain('<');
      expect(angleLine.textContent).not.toContain('>');

      // Reference links hide `[` and `][ref]` / `][]` when unfocused
      const refLinkEl = decoratedLinks.find(
        (el) => el.getAttribute('data-lp-href') === 'https://example.com/ref-target'
      )!;
      expect(refLinkEl.textContent).toBe('Guide');

      const fileRefLinkEl = decoratedLinks.find(
        (el) =>
          el.getAttribute('data-lp-href') ===
          'file:///Users/reader/OtherVault/ref-note.md'
      )!;
      expect(fileRefLinkEl.textContent).toBe('LocalNote');

      // Cmd+click on bare URL opens via window.open
      const bareEl = decoratedLinks[0];
      fireEvent.mouseDown(bareEl, { button: 0, metaKey: true });
      fireEvent.click(bareEl, { button: 0, metaKey: true });
      expect(openSpy).toHaveBeenCalledWith(
        'https://example.com/bare',
        '_blank',
        'noopener,noreferrer'
      );

      // Cmd+click on file:// .md reference link opens via selectFile
      fireEvent.mouseDown(fileRefLinkEl, { button: 0, metaKey: true });
      fireEvent.click(fileRefLinkEl, { button: 0, metaKey: true });
      expect(selectFileMock).toHaveBeenCalledWith(
        '/Users/reader/OtherVault/ref-note.md'
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('preserves mixed line endings byte-for-byte through line-break edit and undo', () => {
    const mixedDoc = 'Line 1\r\nLine 2\nLine 3\r\nLine 4';
    setupDocument(mixedDoc, '/DemoVault/mixed-undo.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Delete the LF terminator between Line 2 and Line 3
    act(() => {
      const line2 = view.state.doc.line(2);
      const line3 = view.state.doc.line(3);
      view.dispatch({
        changes: { from: line2.to, to: line3.from, insert: '' },
      });
      vi.advanceTimersByTime(160);
    });
    expect(useVaultStore.getState().content).toBe(
      'Line 1\r\nLine 2Line 3\r\nLine 4'
    );

    // Undo restores Line 2's original LF instead of rewriting it to CRLF
    act(() => {
      expect(undo(view)).toBe(true);
      vi.advanceTimersByTime(160);
    });
    expect(useVaultStore.getState().content).toBe(mixedDoc);
  });

  it('converts LF-normalized HTML block patch byte offsets to on-disk CRLF offsets before calling applyHtmlBlockPatch', async () => {
    const crlfHtmlDoc = [
      '# Title',
      '',
      'Intro with 中文',
      '',
      '<div class="card">',
      '  <p>Original text</p>',
      '</div>',
      '',
      'Outro',
    ].join('\r\n');
    const filePath = '/DemoVault/crlf-html-patch.md';
    setupDocument(crlfHtmlDoc, filePath);

    let capturedPatch: SurgicalPatchRequest | null = null;
    const applyPatchMock = vi.fn(
      async (patch: SurgicalPatchRequest, _label: string) => {
        capturedPatch = patch;
        const { nextSource } = applySurgicalPatchInMemory(crlfHtmlDoc, patch);
        useVaultStore.setState({
          content: nextSource,
          savedContent: nextSource,
          lastDiskContent: nextSource,
          isDirty: false,
        });
      }
    );
    useVaultStore.setState({ applyHtmlBlockPatch: applyPatchMock });

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    await act(async () => {
      vi.advanceTimersByTime(20);
    });

    const htmlWrap = container.querySelector<HTMLElement>('.beread-lp-html-block');
    expect(htmlWrap).not.toBeNull();
    const shadowHost = htmlWrap!.querySelector<HTMLElement>(
      '.beread-html-shadow-host'
    );
    const editableSpan = shadowHost?.shadowRoot?.querySelector<HTMLElement>(
      '[data-beread-text-id]'
    );
    expect(editableSpan).not.toBeNull();
    expect(editableSpan!.textContent).toBe('Original text');

    await act(async () => {
      fireEvent.click(editableSpan!, { button: 0 });
      editableSpan!.textContent = 'Patched text';
      fireEvent.focusOut(editableSpan!);
      await Promise.resolve();
    });

    expect(applyPatchMock).toHaveBeenCalledTimes(1);
    expect(capturedPatch).not.toBeNull();
    expect(useVaultStore.getState().content).toBe(
      crlfHtmlDoc.replace('Original text', 'Patched text')
    );
  });

  it('preserves pre-edit baseline sha256 and savedContent and routes into externalConflict when disk changes inside the 150ms debounce', () => {
    const initialContent = 'Original line\nSecond line';
    const filePath = '/DemoVault/conflict-baseline.md';
    const { saveStub } = setupDocument(initialContent, filePath);
    useVaultStore.setState((s) => ({
      sha256: 'sha-base',
      tabDocs: {
        ...s.tabDocs,
        [filePath]: {
          ...s.tabDocs[filePath],
          sha256: 'sha-base',
        },
      },
    }));

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Start a local edit (still inside the 150ms store sync debounce window)
    act(() => {
      view.dispatch({
        changes: { from: 0, to: 8, insert: 'LocalEdit' },
      });
    });

    // External change arrives before 150ms debounce fires
    const externalContent = 'External change\nSecond line';
    act(() => {
      useVaultStore.setState((s) => ({
        content: externalContent,
        savedContent: externalContent,
        lastDiskContent: externalContent,
        sha256: 'sha-external',
        isDirty: false,
        tabDocs: {
          ...s.tabDocs,
          [filePath]: {
            ...s.tabDocs[filePath],
            content: externalContent,
            savedContent: externalContent,
            lastDiskContent: externalContent,
            sha256: 'sha-external',
            isDirty: false,
          },
        },
      }));
      vi.advanceTimersByTime(500);
    });

    const state = useVaultStore.getState();
    expect(state.content).toBe('LocalEdit line\nSecond line');
    expect(state.savedContent).toBe(initialContent);
    expect(state.sha256).toBe('sha-base');
    expect(state.lastDiskContent).toBe(externalContent);
    expect(state.isDirty).toBe(true);
    expect(state.externalConflict).toEqual({ diskContent: externalContent });
    expect(saveStub).not.toHaveBeenCalled();
  });

  it('maps selection via minimal change and preserves scroll anchor on external reload', () => {
    const initial = 'Line 1\nLine 2\nLine 3\nTarget line\nLine 5';
    const filePath = '/DemoVault/external-reload-anchor.md';
    setupDocument(initial, filePath);

    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const targetPos = initial.indexOf('Target');
    act(() => {
      view.dispatch({ selection: { anchor: targetPos } });
    });

    // Simulate external prepend above the cursor/viewport
    const prefix = 'Inserted 1\nInserted 2\n';
    const updated = prefix + initial;
    act(() => {
      useVaultStore.setState({
        content: updated,
        savedContent: updated,
        lastDiskContent: updated,
        sha256: 'sha-updated',
        isDirty: false,
      });
    });

    expect(view.state.doc.toString()).toBe(updated);
    // Selection maps cleanly across the minimal prepend diff
    expect(view.state.selection.main.head).toBe(targetPos + prefix.length);
  });

  it('throttles outline active cursor line updates with immediate leading emit and one trailing update', () => {
    const doc = [
      '# Section 1',
      'Body 1',
      '# Section 2',
      'Body 2',
      '# Section 3',
      'Body 3',
      '# Section 4',
      'Body 4',
    ].join('\n');
    setupDocument(doc, '/DemoVault/outline-throttle.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const outlineToggle = container.querySelector<HTMLButtonElement>(
      '.beread-outline-ticks'
    );
    expect(outlineToggle).not.toBeNull();
    act(() => {
      fireEvent.click(outlineToggle!);
    });

    const getActiveOutlineHeading = () =>
      container.querySelector<HTMLElement>(
        '.beread-outline-item[aria-current="location"] .beread-outline-item-label'
      )?.textContent ?? null;

    expect(getActiveOutlineHeading()).toBe('Section 1');

    // First cursor line change reaches the outline without advancing time
    act(() => {
      view.dispatch({
        selection: { anchor: view.state.doc.line(3).from },
      });
    });
    expect(getActiveOutlineHeading()).toBe('Section 2');

    // Further changes within the 110ms interval wait until its end
    act(() => {
      vi.advanceTimersByTime(30);
      view.dispatch({
        selection: { anchor: view.state.doc.line(5).from },
      });
    });
    expect(getActiveOutlineHeading()).toBe('Section 2');

    act(() => {
      vi.advanceTimersByTime(30);
      view.dispatch({
        selection: { anchor: view.state.doc.line(7).from },
      });
    });
    expect(getActiveOutlineHeading()).toBe('Section 2');

    act(() => {
      vi.advanceTimersByTime(49);
    });
    expect(getActiveOutlineHeading()).toBe('Section 2');

    // End of interval emits once with the latest line
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(getActiveOutlineHeading()).toBe('Section 4');

    // After a quiet interval, the next change emits immediately again
    act(() => {
      vi.advanceTimersByTime(110);
      view.dispatch({
        selection: { anchor: view.state.doc.line(1).from },
      });
    });
    expect(getActiveOutlineHeading()).toBe('Section 1');
  });

  it('does not treat Setext underlines as headings in LivePreviewEditor while preserving ATX headings, HR after paragraph, and YAML frontmatter', () => {
    const doc = [
      '---',
      'title: Note',
      '---',
      '',
      '# H1',
      '## H2',
      '',
      '手机端：',
      '-',
      '',
      'Title',
      '===',
      '',
      '段落',
      '---',
      '',
      'End',
    ].join('\n');

    setupDocument(doc, '/DemoVault/no-setext.md');
    const { container } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Move caret to the trailing line so frontmatter, headings, and HR are unfocused
    act(() => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });

    // Leading YAML frontmatter continues to render as the collapsed YAML pill
    const pill = container.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(pill!.querySelector('.beread-lp-fm-pill-badge')?.textContent).toBe('YAML');
    expect(pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe('title');

    // Syntax tree has no SetextHeading nodes, and `---` after `段落` parses as HorizontalRule
    const nodeNames = new Set<string>();
    const hrNodes: Array<{ from: number; to: number }> = [];
    syntaxTree(view.state).iterate({
      enter(node) {
        nodeNames.add(node.name);
        if (node.name === 'HorizontalRule') {
          hrNodes.push({ from: node.from, to: node.to });
        }
      },
    });
    expect(nodeNames.has('SetextHeading1')).toBe(false);
    expect(nodeNames.has('SetextHeading2')).toBe(false);

    const paragraphHrLine = view.state.doc.line(15);
    expect(paragraphHrLine.text).toBe('---');
    expect(
      hrNodes.some(
        (n) => n.from === paragraphHrLine.from && n.to === paragraphHrLine.to
      )
    ).toBe(true);

    // Only ATX `# H1` and `## H2` receive heading classes
    const h1Lines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-h1')
    );
    const h2Lines = Array.from(
      container.querySelectorAll<HTMLElement>('.cm-line.beread-lp-h2')
    );
    expect(h1Lines.map((el) => el.textContent)).toEqual(['H1']);
    expect(h2Lines.map((el) => el.textContent)).toEqual(['H2']);

    // `手机端：\n-`, `Title\n===`, and `段落` do not receive H1/H2 classes
    const cmLines = Array.from(container.querySelectorAll<HTMLElement>('.cm-line'));
    for (const label of ['手机端：', 'Title', '段落']) {
      const lineEl = cmLines.find((el) => el.textContent === label);
      expect(lineEl).toBeDefined();
      expect(lineEl!.classList.contains('beread-lp-h1')).toBe(false);
      expect(lineEl!.classList.contains('beread-lp-h2')).toBe(false);
    }

    // `---` immediately after `段落` renders as a HorizontalRule widget
    const hrWidgets = container.querySelectorAll<HTMLElement>('.beread-lp-hr-widget');
    expect(hrWidgets).toHaveLength(1);
  });

  it('wires shared navigationAndAssets helpers for heading slug navigation, wikilink assets, and HTML block AI chips', async () => {
    const openFileAtTarget = vi.fn().mockResolvedValue(undefined);
    const addContextChip = vi.fn();
    const openAssistant = vi.fn();
    const prevAgentState = useAgentStore.getState();

    const tree = [
      { name: 'shared-helpers.md', path: '/DemoVault/shared-helpers.md', isDir: false },
      { name: 'Target.md', path: '/DemoVault/Target.md', isDir: false },
      {
        name: 'assets',
        path: '/DemoVault/assets',
        isDir: true,
        children: [
          { name: 'hero.png', path: '/DemoVault/assets/hero.png', isDir: false },
        ],
      },
    ];

    const doc = [
      'Caret anchor line',
      '',
      'Jump [Section](Target.md#%E4%B8%AD%E6%96%87%20Heading)',
      '',
      '![[hero.png]]',
      '',
      '<div class="card"><p>Ask AI HTML block</p></div>',
    ].join('\n');

    try {
      setupDocument(doc, '/DemoVault/shared-helpers.md');
      useVaultStore.setState({
        tree,
        openFileAtTarget,
      });
      useAgentStore.setState({
        addContextChip,
        openAssistant,
      });

      const { container } = render(<LivePreviewEditor colorMode="light" />);
      await act(async () => {
        vi.advanceTimersByTime(20);
      });

      // 1. Relative markdown link with encoded hash uses shared decodeHashHeadingSlug
      const linkEl = container.querySelector<HTMLElement>(
        '.beread-lp-link[data-lp-href="Target.md#%E4%B8%AD%E6%96%87%20Heading"]'
      );
      expect(linkEl).not.toBeNull();
      fireEvent.mouseDown(linkEl!, { button: 0, metaKey: true });
      fireEvent.click(linkEl!, { button: 0, metaKey: true });
      expect(openFileAtTarget).toHaveBeenCalledWith('/DemoVault/Target.md', {
        headingSlug: decodeHashHeadingSlug('Target.md#%E4%B8%AD%E6%96%87%20Heading'),
      });

      // 2. Wikilink image uses shared resolveVaultWikilinkAsset
      const imgEl = container.querySelector<HTMLImageElement>('img.beread-lp-image');
      expect(imgEl).not.toBeNull();
      expect(imgEl!.getAttribute('src')).toBe(
        resolveVaultWikilinkAsset('hero.png', tree, '/DemoVault/shared-helpers.md', '/DemoVault')
      );

      // 3. HTML block "问 AI" button builds context chip via shared buildHtmlBlockChip
      const askAiBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.beread-html-toolbar-btn')
      ).find((btn) => btn.textContent?.trim() === '问 AI');
      expect(askAiBtn).toBeDefined();
      fireEvent.click(askAiBtn!);

      expect(addContextChip).toHaveBeenCalledTimes(1);
      const chip = addContextChip.mock.calls[0][0];
      expect(chip).toMatchObject({
        kind: 'html_block',
        label: 'shared-helpers.md L7-7',
        path: '/DemoVault/shared-helpers.md',
        startLine: 7,
        endLine: 7,
        excerpt: formatHtmlBlockExcerpt('<div class="card"><p>Ask AI HTML block</p></div>'),
      });
      expect(openAssistant).toHaveBeenCalledTimes(1);
    } finally {
      useAgentStore.setState({
        addContextChip: prevAgentState.addContextChip,
        openAssistant: prevAgentState.openAssistant,
      });
    }
  });

  it('exits a single-item bullet/ordered/task list cleanly on the 2nd Enter keypress via CM6 keymap without inserting a loose-list blank line', () => {
    setupDocument('一\n- 1');
    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    // Place caret at end of `- 1`
    act(() => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });

    // 1st real Enter keydown -> continues bullet list (`一\n- 1\n- `)
    act(() => {
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('一\n- 1\n- ');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);

    // 2nd real Enter keydown -> immediately clears `- ` to column 0 (`一\n- 1\n`) without sinking/inserting `\n` above `- `
    act(() => {
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('一\n- 1\n');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);

    // Real Backspace keydown right after `- ` also hits handleSmartBackspace instead of default deleteMarkupBackward
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '- [ ] item' },
        selection: { anchor: 5 },
      });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('item');

    // Indented code block `    - ` is NOT cleared as an empty list item on Enter
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '正文\n\n    - ' },
        selection: { anchor: 10 },
      });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toContain('    - \n');

    // Quoted bullet list `> - item` continues `> - ` on 1st Enter and peels to `> ` on 2nd Enter
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '> - item' },
        selection: { anchor: 8 },
      });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('> - item\n> - ');
    act(() => {
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('> - item\n> ');

    // Mid-list ordered Enter on `1. a\n2. b` inserts `2. ` and renumbers `2. b` -> `3. b`
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '1. a\n2. b' },
        selection: { anchor: 4 },
      });
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(view.state.doc.toString()).toBe('1. a\n2. \n3. b');

    unmount();
  });

  it('scales uncached TableBlockWidget estimatedHeight by rows and holds HtmlBlockWidget pending height without caching the 40px pre-commit shell', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => `| Row ${i + 1} | Val ${i + 1} |`);
    const doc = [
      'Caret anchor line',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      ...rows,
      '',
      '<div class="card"><p>Pending height regression</p></div>',
    ].join('\n');

    const OriginalResizeObserver = globalThis.ResizeObserver;
    const captured: {
      preCommitMinHeight: string | null;
      preCommitPending: string | undefined;
      htmlResizeCallback: ResizeObserverCallback | null;
      htmlObserverInstance: ResizeObserver | null;
    } = {
      preCommitMinHeight: null,
      preCommitPending: undefined,
      htmlResizeCallback: null,
      htmlObserverInstance: null,
    };

    class CapturingResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element): void {
        if (target instanceof HTMLElement && target.classList.contains('beread-lp-html-block')) {
          captured.preCommitMinHeight = target.style.minHeight;
          captured.preCommitPending = target.dataset.heightPending;
          captured.htmlResizeCallback = this.cb;
          captured.htmlObserverInstance = this;
          this.cb(
            [
              {
                target,
                borderBoxSize: [{ blockSize: 40, inlineSize: 600 }],
                contentRect: { height: 40 },
              } as unknown as ResizeObserverEntry,
            ],
            this
          );
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    }

    const findWidget = (view: EditorView, className: string) => {
      const matched: Array<{ estimatedHeight: number }> = [];
      for (const source of view.state.facet(EditorView.decorations)) {
        const set = typeof source === 'function' ? source(view) : source;
        set.between(0, view.state.doc.length, (_from, _to, deco) => {
          const widget = (deco.spec as { widget?: { estimatedHeight: number } }).widget;
          if (widget && widget.constructor.name === className) {
            matched.push(widget);
          }
        });
      }
      return matched[0] ?? null;
    };

    globalThis.ResizeObserver = CapturingResizeObserver;
    try {
      setupDocument(doc, '/DemoVault/widget-height-estimates-regression.md');
      const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
      const view = getEditorView(container);

      const tableWidget = findWidget(view, 'TableBlockWidget');
      expect(tableWidget).not.toBeNull();
      expect(tableWidget!.estimatedHeight).toBe(Math.min(1200, 46 + (1 + 10) * 37));

      const expectedHtmlEstimate = estimateHtmlBlockHeight(
        '<div class="card"><p>Pending height regression</p></div>'
      );
      expect(captured.preCommitMinHeight).toBe(`${expectedHtmlEstimate}px`);
      expect(captured.preCommitPending).toBe('true');

      await act(async () => {
        vi.advanceTimersByTime(20);
      });

      const htmlWrapper = container.querySelector<HTMLElement>('.beread-lp-html-block');
      expect(htmlWrapper).not.toBeNull();
      expect(htmlWrapper!.style.minHeight).toBe('');
      expect(htmlWrapper!.dataset.heightPending).toBeUndefined();

      const htmlWidget = findWidget(view, 'HtmlBlockWidget');
      expect(htmlWidget).not.toBeNull();
      expect(htmlWidget!.estimatedHeight).toBe(expectedHtmlEstimate);

      expect(captured.htmlResizeCallback).not.toBeNull();
      act(() => {
        captured.htmlResizeCallback!(
          [
            {
              target: htmlWrapper!,
              borderBoxSize: [{ blockSize: 312, inlineSize: 600 }],
              contentRect: { height: 312 },
            } as unknown as ResizeObserverEntry,
          ],
          captured.htmlObserverInstance!
        );
      });
      expect(htmlWidget!.estimatedHeight).toBe(312);

      unmount();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it('retains heading and list line decorations on an offscreen selection line when visibleRanges moves far down', () => {
    const fillerLines = Array.from({ length: 120 }, (_, i) => `Body paragraph line ${i + 1}`);
    const doc = ['# Top Heading', '- Top List Item', '', ...fillerLines].join('\n');

    setupDocument(doc, '/DemoVault/offscreen-selection-line-deco.md');
    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    const line1 = view.state.doc.line(1);
    const line2 = view.state.doc.line(2);
    const farLine = view.state.doc.line(100);

    const collectLineDecoClasses = (lineFrom: number): string[] => {
      const classes: string[] = [];
      for (const source of view.state.facet(EditorView.decorations)) {
        const set = typeof source === 'function' ? source(view) : source;
        set.between(lineFrom, lineFrom, (from, to, deco) => {
          if (from === lineFrom && to === lineFrom) {
            const spec = deco.spec as { class?: string; attributes?: { class?: string } };
            if (spec.class) classes.push(spec.class);
            if (spec.attributes?.class) classes.push(spec.attributes.class);
          }
        });
      }
      return classes;
    };

    const visibleRangesSpy = vi
      .spyOn(view, 'visibleRanges', 'get')
      .mockReturnValue([{ from: farLine.from, to: view.state.doc.length }]);

    try {
      act(() => {
        view.dispatch({
          selection: { anchor: line1.from + 2 },
          effects: forceRefreshInlineEffect.of(null),
        });
      });
      expect(
        collectLineDecoClasses(line1.from).some((cls) => cls.includes('beread-lp-h1'))
      ).toBe(true);

      act(() => {
        view.dispatch({
          selection: { anchor: line2.from + 2 },
          effects: forceRefreshInlineEffect.of(null),
        });
      });
      expect(
        collectLineDecoClasses(line2.from).some((cls) => cls.includes('beread-lp-list-line'))
      ).toBe(true);
    } finally {
      visibleRangesSpy.mockRestore();
      unmount();
    }
  });

  it('skips the trailing mount scrollTop restore rAF when the user wheel-scrolls before it fires', () => {
    const docPath = '/DemoVault/mount-scroll-restore-wheel.md';
    const doc = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} content`).join('\n');
    setupDocument(doc, docPath);
    setTabEditorViewState(docPath, {
      scrollTop: 320,
      selectionAnchor: 0,
      selectionHead: 0,
    });

    const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
    const view = getEditorView(container);

    expect(view.scrollDOM.scrollTop).toBe(320);

    act(() => {
      fireEvent.wheel(view.scrollDOM, { deltaY: 160 });
      view.scrollDOM.scrollTop = 640;
      fireEvent.scroll(view.scrollDOM);
    });

    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(view.scrollDOM.scrollTop).toBe(640);

    unmount();
  });

  it('coalesces ResizeObserver widget measures during wheel bursts while keeping measured height caching synchronous', async () => {
    const doc = [
      'Caret anchor line',
      '',
      '<div class="card"><p>Coalesced wheel burst widget resize</p></div>',
    ].join('\n');

    const OriginalResizeObserver = globalThis.ResizeObserver;
    const captured: {
      htmlResizeCallback: ResizeObserverCallback | null;
      htmlObserverInstance: ResizeObserver | null;
    } = {
      htmlResizeCallback: null,
      htmlObserverInstance: null,
    };

    class CapturingResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element): void {
        if (target instanceof HTMLElement && target.classList.contains('beread-lp-html-block')) {
          captured.htmlResizeCallback = this.cb;
          captured.htmlObserverInstance = this;
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    }

    const findHtmlWidget = (view: EditorView) => {
      const matched: Array<{ estimatedHeight: number }> = [];
      for (const source of view.state.facet(EditorView.decorations)) {
        const set = typeof source === 'function' ? source(view) : source;
        set.between(0, view.state.doc.length, (_from, _to, deco) => {
          const widget = (deco.spec as { widget?: { estimatedHeight: number } }).widget;
          if (widget && widget.constructor.name === 'HtmlBlockWidget') {
            matched.push(widget);
          }
        });
      }
      return matched[0] ?? null;
    };

    globalThis.ResizeObserver = CapturingResizeObserver;
    try {
      setupDocument(doc, '/DemoVault/widget-resize-wheel-coalesce.md');
      const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
      const view = getEditorView(container);

      await act(async () => {
        vi.advanceTimersByTime(50);
      });

      const htmlWrapper = container.querySelector<HTMLElement>('.beread-lp-html-block');
      expect(htmlWrapper).not.toBeNull();
      expect(htmlWrapper!.dataset.heightPending).toBeUndefined();
      expect(captured.htmlResizeCallback).not.toBeNull();

      const htmlWidget = findHtmlWidget(view);
      expect(htmlWidget).not.toBeNull();

      const emitResize = (height: number) => {
        captured.htmlResizeCallback!(
          [
            {
              target: htmlWrapper!,
              borderBoxSize: [{ blockSize: height, inlineSize: 600 }],
              contentRect: { height },
            } as unknown as ResizeObserverEntry,
          ],
          captured.htmlObserverInstance!
        );
      };

      const requestMeasureSpy = vi.spyOn(view, 'requestMeasure');
      try {
        requestMeasureSpy.mockClear();

        // Active wheel burst: multiple resizes update the height cache synchronously
        // while deferring and coalescing view.requestMeasure() until wheel-quiet (160ms).
        act(() => {
          fireEvent.wheel(view.scrollDOM, { deltaY: 120 });
          emitResize(220);
          emitResize(260);
          emitResize(318);
        });

        expect(htmlWidget!.estimatedHeight).toBe(318);
        expect(requestMeasureSpy).not.toHaveBeenCalled();

        act(() => {
          vi.advanceTimersByTime(80);
        });
        expect(requestMeasureSpy).not.toHaveBeenCalled();

        // Another wheel event extends the quiet window while height caching stays immediate
        act(() => {
          fireEvent.wheel(view.scrollDOM, { deltaY: 90 });
          emitResize(342);
        });
        expect(htmlWidget!.estimatedHeight).toBe(342);

        act(() => {
          vi.advanceTimersByTime(100);
        });
        expect(requestMeasureSpy).not.toHaveBeenCalled();

        const bareMeasureCalls = () =>
          requestMeasureSpy.mock.calls.filter((call) => call.length === 0).length;

        act(() => {
          vi.advanceTimersByTime(70);
        });
        expect(bareMeasureCalls()).toBe(1);

        // Flush CM6's scheduled rAF from the prior measure before testing quiet coalescing
        act(() => {
          vi.advanceTimersByTime(25);
        });

        // When quiet, rapid ResizeObserver bursts coalesce into a single rAF measure
        requestMeasureSpy.mockClear();
        act(() => {
          emitResize(360);
          emitResize(385);
          emitResize(410);
        });
        expect(htmlWidget!.estimatedHeight).toBe(410);
        expect(bareMeasureCalls()).toBe(0);

        act(() => {
          vi.advanceTimersByTime(25);
        });
        expect(bareMeasureCalls()).toBe(1);
      } finally {
        requestMeasureSpy.mockRestore();
      }

      unmount();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it('suppresses CM6 normalized cursor markers on TableBlockWidget ranges and guards non-cell table padding mousedown', () => {
    const doc = [
      'Intro paragraph',
      '',
      '| Name | Role |',
      '| --- | --- |',
      '| Alice | Dev |',
      '',
      'Outro paragraph',
    ].join('\n');

    const forRangeSpy = vi
      .spyOn(RectangleMarker, 'forRange')
      .mockImplementation((_view, className) => [
        new RectangleMarker(className, 24, 80, null, 28),
      ]);

    try {
      setupDocument(doc, '/DemoVault/table-cursor-suppression.md');
      const { container, unmount } = render(<LivePreviewEditor colorMode="light" />);
      const view = getEditorView(container);

      const normalizedLayer = container.querySelector<HTMLElement>(
        '.cm-cursorLayer.beread-cm-normalized-cursor-layer'
      );
      expect(normalizedLayer).not.toBeNull();

      // Cursor on Intro paragraph renders normalized cursor marker
      act(() => {
        vi.advanceTimersByTime(50);
      });
      const introCursors = normalizedLayer!.querySelectorAll<HTMLElement>('.cm-cursor');
      expect(introCursors).toHaveLength(1);
      expect(introCursors[0].style.height).toBe(
        `${Math.round(15 * NORMALIZED_CARET_HEIGHT_RATIO)}px`
      );

      // Cursor placed on TableBlockWidget boundary must emit zero CM6 cursors
      const tableBlock = view.state
        .facet(blockWidgetsBlocksFacet)
        .find((b) => b.kind === 'table');
      expect(tableBlock).toBeDefined();
      expect(view.lineBlockAt(tableBlock!.from).type).toBe(BlockType.WidgetRange);

      act(() => {
        view.dispatch({ selection: { anchor: tableBlock!.from } });
        vi.advanceTimersByTime(50);
      });
      expect(normalizedLayer!.querySelectorAll('.cm-cursor')).toHaveLength(0);

      // Clicking dead padding on table wrapper prevents stealing focus to .cm-content
      const tableWrap = container.querySelector<HTMLElement>('.beread-lp-table-wrap');
      expect(tableWrap).not.toBeNull();
      const paddingMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      tableWrap!.dispatchEvent(paddingMouseDown);
      expect(paddingMouseDown.defaultPrevented).toBe(true);

      // Moving cursor back to Outro paragraph restores normalized cursor
      const outroPos = doc.indexOf('Outro paragraph');
      act(() => {
        view.dispatch({ selection: { anchor: outroPos } });
        vi.advanceTimersByTime(50);
      });
      expect(normalizedLayer!.querySelectorAll('.cm-cursor')).toHaveLength(1);

      unmount();
    } finally {
      forRangeSpy.mockRestore();
    }
  });
});
