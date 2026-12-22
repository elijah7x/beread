import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { history, redo, undo } from '@codemirror/commands';
import { EditorState, Text, Transaction, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applySurgicalPatchInMemory } from '../html_blocks/writeback';
import { utf8ByteLength } from '../html_blocks/offsetMapper';
import { useAgentStore } from '../stores/agentStore';
import { useVaultStore } from '../stores/vaultStore';
import {
  EditorOutlineHost,
  buildVisibleFindDecorations,
  computeMinimalChange,
  convertLfPatchToDiskPatch,
  createCursorLineChannel,
  createLineEndingsExtension,
  createScrollerMetricsCache,
  deriveMimeTypeFromPath,
  extractLineEndings,
  findHeadingAnchorLine,
  flushSurgicalSave,
  getHostTopClipOffset,
  getLineEndingsState,
  lineFlashField,
  normalizeLineEndingsToLf,
  scheduleTrailingScrollRestore,
  sendSelectionToAi,
  serializeStateWithLineEndings,
  setLineEndingsEffect,
  setLineFlashEffect,
  type SerializedDocCache,
} from './cmShared';

const INITIAL_VAULT_STATE = useVaultStore.getState();
const INITIAL_AGENT_STATE = useAgentStore.getState();
const mountedViews: EditorView[] = [];

function createEditorView(
  initialRawContent: string,
  extraExtensions: Extension[] = []
): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc: Text.of(initialRawContent.split(/\r\n?|\n/)),
    extensions: [
      history(),
      createLineEndingsExtension(initialRawContent),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent });
  mountedViews.push(view);
  return view;
}

afterEach(() => {
  while (mountedViews.length > 0) {
    const view = mountedViews.pop();
    if (view) {
      const parent = view.dom.parentElement;
      view.destroy();
      parent?.remove();
    }
  }
  useVaultStore.setState(INITIAL_VAULT_STATE, true);
  useAgentStore.setState(INITIAL_AGENT_STATE, true);
});

describe('cmShared', () => {
  describe('extractLineEndings & computeMinimalChange', () => {
    it('detects uniform LF, uniform CRLF, standalone CR, and mixed line endings', () => {
      expect(extractLineEndings('a\nb\nc')).toEqual({
        endings: ['\n', '\n'],
        defaultEnding: '\n',
        isUniformLf: true,
      });

      expect(extractLineEndings('a\r\nb\r\nc')).toEqual({
        endings: ['\r\n', '\r\n'],
        defaultEnding: '\r\n',
        isUniformLf: false,
      });

      expect(extractLineEndings('a\r\nb\nc\rd\r\ne')).toEqual({
        endings: ['\r\n', '\n', '\r', '\r\n'],
        defaultEnding: '\r\n',
        isUniformLf: false,
      });

      expect(extractLineEndings('single line')).toEqual({
        endings: [],
        defaultEnding: '\n',
        isUniformLf: true,
      });
    });

    it('computes minimal surrogate-pair-safe diffs', () => {
      expect(computeMinimalChange('same', 'same')).toBeNull();
      expect(computeMinimalChange('hello world', 'hello brave world')).toEqual({
        from: 6,
        to: 6,
        insert: 'brave ',
      });

      // Emoji pair sharing high surrogate (\uD83D) must never split surrogate pairs
      const oldEmoji = 'A 😀 B';
      const newEmoji = 'A 😎 B';
      const change = computeMinimalChange(oldEmoji, newEmoji);
      expect(change).not.toBeNull();
      const applied =
        oldEmoji.slice(0, change!.from) +
        change!.insert +
        oldEmoji.slice(change!.to);
      expect(applied).toBe(newEmoji);
      expect(change!.insert).toBe('😎');
    });
  });

  describe('lineEndingsField undo/redo preservation', () => {
    it('round-trips mixed line endings byte-for-byte across line-break edits, undo, and redo', () => {
      const original = 'Line 1\r\nLine 2\nLine 3\rLine 4\r\nLine 5';
      const view = createEditorView(original);

      expect(serializeStateWithLineEndings(view.state)).toBe(original);

      // Delete the LF break between Line 2 and Line 3 (merging lines 2 & 3)
      const line2 = view.state.doc.line(2);
      const line3 = view.state.doc.line(3);
      view.dispatch({
        changes: { from: line2.to, to: line3.from, insert: '' },
      });
      expect(serializeStateWithLineEndings(view.state)).toBe(
        'Line 1\r\nLine 2Line 3\rLine 4\r\nLine 5'
      );

      // Undo must restore Line 2's exact '\n' (not defaultEnding '\r\n')
      expect(undo(view)).toBe(true);
      expect(serializeStateWithLineEndings(view.state)).toBe(original);

      // Redo re-applies the merge cleanly
      expect(redo(view)).toBe(true);
      expect(serializeStateWithLineEndings(view.state)).toBe(
        'Line 1\r\nLine 2Line 3\rLine 4\r\nLine 5'
      );

      // Second undo restores original byte-for-byte again
      expect(undo(view)).toBe(true);
      expect(serializeStateWithLineEndings(view.state)).toBe(original);
    });

    it('restores the sole CRLF terminator after deleting it in a mostly-LF document and undoing', () => {
      const original = 'Line 1\r\nLine 2\nLine 3\nLine 4';
      const view = createEditorView(original);

      const line1 = view.state.doc.line(1);
      const line2 = view.state.doc.line(2);
      view.dispatch({
        changes: { from: line1.to, to: line2.from, insert: '' },
      });
      expect(serializeStateWithLineEndings(view.state)).toBe(
        'Line 1Line 2\nLine 3\nLine 4'
      );
      expect(getLineEndingsState(view.state).isUniformLf).toBe(true);

      // Undo must restore the deleted CRLF even though intermediate state became uniform LF
      expect(undo(view)).toBe(true);
      expect(serializeStateWithLineEndings(view.state)).toBe(original);
      expect(getLineEndingsState(view.state).isUniformLf).toBe(false);
    });

    it('restores mixed line endings accurately when undoing several sequential line-joining edits', () => {
      const original = 'L1\r\nL2\nL3\r\nL4';
      const view = createEditorView(original);

      // Two rapid edits merged into the same CM6 history event
      const l2 = view.state.doc.line(2);
      const l3 = view.state.doc.line(3);
      view.dispatch({
        changes: { from: l2.to, to: l3.from, insert: '' },
        userEvent: 'delete.backward',
      });
      const l1 = view.state.doc.line(1);
      const mergedL2 = view.state.doc.line(2);
      view.dispatch({
        changes: { from: l1.to, to: mergedL2.from, insert: '' },
        userEvent: 'delete.backward',
      });

      expect(serializeStateWithLineEndings(view.state)).toBe('L1L2L3\r\nL4');

      // CodeMirror joins non-adjacent deletions only sometimes; undo until both are
      // reverted and require exact bytes at every step.
      expect(undo(view)).toBe(true);
      if (view.state.doc.lines < 4) {
        expect(serializeStateWithLineEndings(view.state)).toBe('L1\r\nL2L3\r\nL4');
        expect(undo(view)).toBe(true);
      }
      expect(serializeStateWithLineEndings(view.state)).toBe(original);
    });

    it('updates endings on non-history external reload without corrupting history and caches serialization', () => {
      const original = 'Alpha\nBeta\n';
      const view = createEditorView(original);
      const cache: { current: SerializedDocCache | null } = { current: null };

      expect(serializeStateWithLineEndings(view.state, cache)).toBe(original);
      const cachedDocRef = cache.current;

      // Repeated serialization on unchanged doc/endings reuses cache entry
      expect(serializeStateWithLineEndings(view.state, cache)).toBe(original);
      expect(cache.current).toBe(cachedDocRef);

      const externalCrlf = 'Alpha\r\nGamma\r\n';
      const change = computeMinimalChange(
        view.state.doc.toString(),
        normalizeLineEndingsToLf(externalCrlf)
      );
      view.dispatch({
        changes: change!,
        effects: setLineEndingsEffect.of(extractLineEndings(externalCrlf)),
        annotations: Transaction.addToHistory.of(false),
      });

      expect(serializeStateWithLineEndings(view.state, cache)).toBe(externalCrlf);
      expect(undo(view)).toBe(false);
    });
  });

  describe('convertLfPatchToDiskPatch', () => {
    it('converts LF byte offsets to on-disk CRLF offsets for HTML block edits', () => {
      const diskContent = [
        '# Heading',
        '',
        'Intro paragraph with 中文 and 🚀.',
        '',
        '<div class="card">',
        '  <p>Original text</p>',
        '</div>',
        '',
        'Footer',
      ].join('\r\n');

      const lfContent = normalizeLineEndingsToLf(diskContent);
      const doc = Text.of(lfContent.split('\n'));
      const endings = extractLineEndings(diskContent);

      const targetText = 'Original text';
      const lfCharStart = lfContent.indexOf(targetText);
      const lfStartByte = utf8ByteLength(lfContent.slice(0, lfCharStart));
      const lfEndByte = lfStartByte + utf8ByteLength(targetText);

      const lfPatch = {
        filePath: '/DemoVault/crlf-html.md',
        startByte: lfStartByte,
        endByte: lfEndByte,
        expectedOldUtf8: targetText,
        newUtf8: 'Updated text',
      };

      const diskPatch = convertLfPatchToDiskPatch(doc, endings, lfPatch);

      // 5 CRLF line breaks precede `<p>Original text</p>`
      expect(diskPatch.startByte).toBe(lfStartByte + 5);
      expect(diskPatch.endByte).toBe(lfEndByte + 5);

      const applied = applySurgicalPatchInMemory(diskContent, diskPatch);
      expect(applied.nextSource).toBe(
        diskContent.replace('Original text', 'Updated text')
      );
    });

    it('converts multi-line expectedOldUtf8 and newUtf8 terminators in CRLF and mixed documents', () => {
      const diskContent =
        'Header\r\nNote\n<div>\r\nLine A\r\nLine B\nLine C\r\n</div>\r\nTail';
      const lfContent = normalizeLineEndingsToLf(diskContent);
      const doc = Text.of(lfContent.split('\n'));
      const endings = extractLineEndings(diskContent);

      const oldLfSlice = 'Line A\nLine B\nLine C';
      const lfCharStart = lfContent.indexOf(oldLfSlice);
      const lfStartByte = utf8ByteLength(lfContent.slice(0, lfCharStart));
      const lfEndByte = lfStartByte + utf8ByteLength(oldLfSlice);

      const diskPatch = convertLfPatchToDiskPatch(doc, endings, {
        filePath: '/DemoVault/mixed-html.md',
        startByte: lfStartByte,
        endByte: lfEndByte,
        expectedOldUtf8: oldLfSlice,
        newUtf8: 'New 1\nNew 2',
      });

      expect(diskPatch.expectedOldUtf8).toBe('Line A\r\nLine B\nLine C');
      expect(diskPatch.newUtf8).toBe('New 1\r\nNew 2');

      const applied = applySurgicalPatchInMemory(diskContent, diskPatch);
      expect(applied.nextSource).toBe(
        'Header\r\nNote\n<div>\r\nNew 1\r\nNew 2\r\n</div>\r\nTail'
      );
    });
  });

  describe('deriveMimeTypeFromPath', () => {
    it('derives accurate MIME types from extensions and strips query/hash fragments', () => {
      expect(deriveMimeTypeFromPath('assets/doc.pdf#page=3')).toBe(
        'application/pdf'
      );
      expect(deriveMimeTypeFromPath('assets/clip.MP4?v=2')).toBe('video/mp4');
      expect(deriveMimeTypeFromPath('assets/movie.mov')).toBe(
        'video/quicktime'
      );
      expect(deriveMimeTypeFromPath('assets/clip.webm')).toBe('video/webm');
      expect(deriveMimeTypeFromPath('assets/voice.mp3')).toBe('audio/mpeg');
      expect(deriveMimeTypeFromPath('assets/track.wav')).toBe('audio/wav');
      expect(deriveMimeTypeFromPath('assets/memo.m4a')).toBe('audio/mp4');
      expect(deriveMimeTypeFromPath('assets/shot.png')).toBe('image/png');
      expect(deriveMimeTypeFromPath('assets/photo.jpeg')).toBe('image/jpeg');
      expect(deriveMimeTypeFromPath('assets/icon.svg')).toBe('image/svg+xml');
      expect(deriveMimeTypeFromPath('assets/archive.bin')).toBe(
        'application/octet-stream'
      );
    });
  });

  describe('createScrollerMetricsCache & buildVisibleFindDecorations', () => {
    it('caches scroller computed style and rect reads until invalidated', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3');
      const styleSpy = vi.spyOn(window, 'getComputedStyle');
      const rectSpy = vi.spyOn(view.scrollDOM, 'getBoundingClientRect');

      const cache = createScrollerMetricsCache(60);
      cache.get(view);
      cache.get(view);
      cache.get(view);

      expect(styleSpy).toHaveBeenCalledTimes(1);
      expect(rectSpy).toHaveBeenCalledTimes(1);

      cache.invalidate();
      cache.get(view);
      expect(styleSpy).toHaveBeenCalledTimes(2);
      expect(rectSpy).toHaveBeenCalledTimes(2);

      styleSpy.mockRestore();
      rectSpy.mockRestore();
    });

    it('decorates only matches within visible ranges plus margin', () => {
      const lines = Array.from({ length: 200 }, (_, i) => `match line ${i}`);
      const view = createEditorView(lines.join('\n'));
      const docStr = view.state.doc.toString();
      const ranges: Array<{ from: number; to: number }> = [];
      let pos = 0;
      while (true) {
        const idx = docStr.indexOf('match', pos);
        if (idx === -1) break;
        ranges.push({ from: idx, to: idx + 5 });
        pos = idx + 5;
      }
      expect(ranges.length).toBe(200);

      // Mock a narrow visible range near the top with a 50-char margin
      vi.spyOn(view, 'visibleRanges', 'get').mockReturnValue([
        { from: 0, to: 100 },
      ]);

      const decos = buildVisibleFindDecorations(
        view,
        { ranges, activeIndex: 0 },
        50
      );
      const decorated: Array<{ from: number; to: number }> = [];
      const iter = decos.iter();
      while (iter.value) {
        decorated.push({ from: iter.from, to: iter.to });
        iter.next();
      }
      expect(decorated.length).toBeGreaterThan(0);
      expect(decorated.length).toBeLessThan(ranges.length);
      expect(decorated.every((d) => d.from < 150)).toBe(true);
    });
  });

  describe('shared editor helpers (channel, flash, anchors, save, AI selection)', () => {
    it('deduplicates emits and unsubscribes cleanly in createCursorLineChannel', () => {
      const channel = createCursorLineChannel(3);
      expect(channel.line).toBe(3);

      const listener = vi.fn();
      const unsubscribe = channel.subscribe(listener);

      channel.emit(3);
      expect(listener).not.toHaveBeenCalled();

      channel.emit(7);
      expect(channel.line).toBe(7);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(7);

      unsubscribe();
      channel.emit(9);
      expect(channel.line).toBe(9);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('applies, clamps, and clears lineFlashField decorations via setLineFlashEffect', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3', [lineFlashField]);

      view.dispatch({ effects: setLineFlashEffect.of(2) });
      let iter = view.state.field(lineFlashField).iter();
      expect(iter.value).not.toBeNull();
      expect(iter.from).toBe(view.state.doc.line(2).from);

      // Out-of-range line clamps to last line
      view.dispatch({ effects: setLineFlashEffect.of(999) });
      iter = view.state.field(lineFlashField).iter();
      expect(iter.value).not.toBeNull();
      expect(iter.from).toBe(view.state.doc.line(3).from);

      // Clearing removes all decorations
      view.dispatch({ effects: setLineFlashEffect.of(null) });
      iter = view.state.field(lineFlashField).iter();
      expect(iter.value).toBeNull();
    });

    it('resolves heading anchor lines via outlineParser while skipping frontmatter and code fences', () => {
      const doc = [
        '---',
        'title: Test',
        '---',
        '',
        '```md',
        '# Ignored Heading',
        '```',
        '',
        '# Intro Heading',
        '',
        '# Intro Heading',
        '',
        'Sub Section',
        '---',
      ].join('\n');

      expect(findHeadingAnchorLine(doc, '#ignored-heading')).toBeNull();
      expect(findHeadingAnchorLine(doc, '#intro-heading')).toBe(9);
      expect(findHeadingAnchorLine(doc, '#Intro%20Heading')).toBe(9);
      expect(findHeadingAnchorLine(doc, '#intro-heading-1')).toBe(11);
      expect(findHeadingAnchorLine(doc, '#sub-section')).toBeNull();
      expect(findHeadingAnchorLine(doc, '#')).toBeNull();
    });

    it('flushes dirty active and background tabs via flushSurgicalSave and skips clean tabs', async () => {
      const saveDocumentSurgical = vi.fn().mockResolvedValue(true);
      const activePath = '/DemoVault/active.md';
      const bgPath = '/DemoVault/bg.md';
      useVaultStore.setState({
        activePath,
        isDirty: false,
        saveDocumentSurgical,
        tabDocs: {
          [activePath]: {
            path: activePath,
            content: 'clean',
            savedContent: 'clean',
            lastDiskContent: 'clean',
            sha256: 'sha-1',
            isDirty: false,
            externalConflict: null,
            undoStack: [],
            redoStack: [],
            loaded: true,
          },
          [bgPath]: {
            path: bgPath,
            content: 'edited',
            savedContent: 'orig',
            lastDiskContent: 'orig',
            sha256: 'sha-2',
            isDirty: true,
            externalConflict: null,
            undoStack: [],
            redoStack: [],
            loaded: true,
          },
        },
      });

      expect(await flushSurgicalSave(activePath)).toBe(true);
      expect(saveDocumentSurgical).not.toHaveBeenCalled();

      expect(await flushSurgicalSave(bgPath)).toBe(true);
      expect(saveDocumentSurgical).toHaveBeenCalledWith(bgPath);

      useVaultStore.setState({ isDirty: true });
      expect(await flushSurgicalSave(activePath)).toBe(true);
      expect(saveDocumentSurgical).toHaveBeenCalledWith(activePath);
    });

    it('sends active selection or line to AI context chips and opens sidebar or assistant', () => {
      const view = createEditorView('First line\nSecond line\n\nFourth line');
      const addContextChip = vi.fn();
      const openAssistant = vi.fn();
      useVaultStore.setState({ activePath: '/DemoVault/note.md' });
      useAgentStore.setState({ addContextChip, openAssistant });

      const line2 = view.state.doc.line(2);
      view.dispatch({ selection: { anchor: line2.from, head: line2.to } });
      expect(sendSelectionToAi(view)).toBe(true);
      expect(addContextChip).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'selection',
          label: 'note.md L2',
          path: '/DemoVault/note.md',
          startLine: 2,
          endLine: 2,
          excerpt: 'Second line',
        })
      );
      expect(openAssistant).toHaveBeenCalledTimes(1);

      // Uses custom onOpenAiSidebar callback when provided
      const onOpenSidebar = vi.fn();
      expect(sendSelectionToAi(view, onOpenSidebar)).toBe(true);
      expect(onOpenSidebar).toHaveBeenCalledTimes(1);
      expect(openAssistant).toHaveBeenCalledTimes(1);

      // Returns false on blank line with collapsed cursor
      const blankLine = view.state.doc.line(3);
      view.dispatch({ selection: { anchor: blankLine.from } });
      expect(sendSelectionToAi(view)).toBe(false);
    });

    it('computes non-negative host top clip offset via getHostTopClipOffset', () => {
      const host = document.createElement('div');
      const scroller = document.createElement('div');
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
        top: 52,
        height: 548,
      } as DOMRect);
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
        top: 0,
        height: 600,
      } as DOMRect);
      expect(getHostTopClipOffset(host, scroller)).toBe(52);
      expect(getHostTopClipOffset(null, scroller)).toBe(0);
    });
  });

  it('EditorOutlineHost shows a new heading as soon as the store content changes', () => {
    Element.prototype.scrollIntoView ??= vi.fn();
    useVaultStore.setState({ content: '# Alpha\n\n# Beta' });
    const { container } = render(
      React.createElement(EditorOutlineHost, {
        activePath: '/DemoVault/outline.md',
        cursorLineChannel: createCursorLineChannel(1),
        onSelectHeading: vi.fn(),
      })
    );
    fireEvent.click(container.querySelector('.beread-outline-ticks')!);
    act(() => {
      useVaultStore.setState({ content: '# Alpha\n\n# Beta\n\n# Gamma' });
    });
    expect(
      Array.from(
        container.querySelectorAll('.beread-outline-item-label'),
        (el) => el.textContent
      )
    ).toEqual(['Alpha', 'Beta', 'Gamma']);
    cleanup();
  });

  describe('scheduleTrailingScrollRestore', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('runs apply on the trailing rAF when undisturbed and skips when a live pendingScrollTarget exists for mountedPath', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3');
      view.scrollDOM.scrollTop = 120;
      const viewRef: { current: EditorView | null } = { current: view };
      const apply = vi.fn();

      const cancel = scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/doc.md',
        expectedScrollTop: 120,
        apply,
      });

      expect(apply).not.toHaveBeenCalled();
      vi.advanceTimersByTime(50);
      expect(apply).toHaveBeenCalledTimes(1);
      cancel();

      // Live pendingScrollTarget for the same mountedPath cancels apply
      const applyWithPending = vi.fn();
      scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/doc.md',
        expectedScrollTop: 120,
        apply: applyWithPending,
      });
      useVaultStore.setState({
        pendingScrollTarget: { path: '/DemoVault/doc.md', line: 2, seq: 1 },
      });
      vi.advanceTimersByTime(50);
      expect(applyWithPending).not.toHaveBeenCalled();
    });

    it('cancels the trailing rAF on wheel, touchmove, or pointerdown user interaction', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3');
      const viewRef: { current: EditorView | null } = { current: view };

      for (const trigger of [
        () => fireEvent.wheel(view.scrollDOM, { deltaY: 120 }),
        () => fireEvent.touchMove(view.scrollDOM),
        () => fireEvent.pointerDown(view.scrollDOM),
      ]) {
        view.scrollDOM.scrollTop = 100;
        const apply = vi.fn();
        scheduleTrailingScrollRestore({
          view,
          viewRef,
          mountedPath: '/DemoVault/interact.md',
          expectedScrollTop: 100,
          apply,
        });
        trigger();
        vi.advanceTimersByTime(50);
        expect(apply).not.toHaveBeenCalled();
      }
    });

    it('cancels when scrollDOM.scrollTop drifts more than 1px from expectedScrollTop while allowing <= 1px subpixel jitter', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3');
      const viewRef: { current: EditorView | null } = { current: view };

      // > 1px drift cancels restore
      view.scrollDOM.scrollTop = 120;
      const driftedApply = vi.fn();
      scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/drift.md',
        expectedScrollTop: 120,
        apply: driftedApply,
      });
      view.scrollDOM.scrollTop = 135;
      fireEvent.scroll(view.scrollDOM);
      vi.advanceTimersByTime(50);
      expect(driftedApply).not.toHaveBeenCalled();

      // <= 1px jitter does not cancel restore
      view.scrollDOM.scrollTop = 120;
      const withinToleranceApply = vi.fn();
      scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/drift.md',
        expectedScrollTop: 120,
        apply: withinToleranceApply,
      });
      view.scrollDOM.scrollTop = 120.5;
      fireEvent.scroll(view.scrollDOM);
      vi.advanceTimersByTime(50);
      expect(withinToleranceApply).toHaveBeenCalledTimes(1);
    });

    it('cancels rAF and detaches all listeners on unmount cleanup or detached viewRef', () => {
      const view = createEditorView('Line 1\nLine 2\nLine 3');
      view.scrollDOM.scrollTop = 80;
      const viewRef: { current: EditorView | null } = { current: view };
      const removeListenerSpy = vi.spyOn(view.scrollDOM, 'removeEventListener');
      const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');

      const apply = vi.fn();
      const cleanupRestore = scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/unmount.md',
        expectedScrollTop: 80,
        apply,
      });
      cleanupRestore();

      expect(cancelRafSpy).toHaveBeenCalledTimes(1);
      const removedEvents = removeListenerSpy.mock.calls.map(([ev]) => ev);
      expect(removedEvents).toEqual(
        expect.arrayContaining(['wheel', 'touchmove', 'pointerdown', 'scroll'])
      );
      vi.advanceTimersByTime(50);
      expect(apply).not.toHaveBeenCalled();

      // Also skips apply if viewRef is cleared before rAF fires
      const unmountedApply = vi.fn();
      scheduleTrailingScrollRestore({
        view,
        viewRef,
        mountedPath: '/DemoVault/unmount.md',
        expectedScrollTop: 80,
        apply: unmountedApply,
      });
      viewRef.current = null;
      vi.advanceTimersByTime(50);
      expect(unmountedApply).not.toHaveBeenCalled();

      removeListenerSpy.mockRestore();
      cancelRafSpy.mockRestore();
    });
  });
});
