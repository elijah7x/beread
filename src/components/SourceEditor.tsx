import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
} from '@codemirror/view';
import { defaultKeymap, history } from '@codemirror/commands';
import {
  deleteMarkupBackward,
  insertNewlineContinueMarkupCommand,
  markdown,
  markdownLanguage,
} from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import {
  consumeModeSwitchViewportAnchor,
  getTabEditorViewState,
  markViewportPaneInteracted,
  setTabEditorViewState,
  useVaultStore,
} from '../stores/vaultStore';
import { OverlayScrollbar } from './OverlayScrollbar';
import { InPageFindBar, findTextMatches } from './InPageFindBar';
import type { OutlineHeadingItem } from '../utils/outlineParser';
import {
  EditorOutlineHost,
  FIND_DEBOUNCE_MIN_CHARS,
  attachScrollerMetricsObservers,
  buildCoreEditorShortcutBindings,
  createCursorLineChannel,
  createFindHighlightExtension,
  createHistoryBeforeInputGuard,
  createLineEndingsExtension,
  createScrollerMetricsCache,
  findHeadingAnchorLine,
  findHighlightStateField,
  getHostTopClipOffset,
  lineFlashField,
  normalizeLineEndingsToLf,
  registerEditorViewportSampler,
  resolveEditorShortcuts,
  restoreModeSwitchViewportAnchor,
  setFindHighlightEffect,
  setLineFlashEffect,
  useEditorSyncAndSave,
  type CursorLineChannel,
  type ScrollerMetricsCache,
} from '../editor/cmShared';
import { matchesShortcut, resolveShortcut } from '../utils/shortcuts';
import type { ColorMode, ShortcutOverrides } from '../types';

interface SourceEditorProps {
  colorMode: ColorMode;
}

type CodeMirrorHighlighter = Parameters<typeof syntaxHighlighting>[0];

const TAG_CLASS_MAP: Record<string, string> = {
  heading1: 'cm-md-h1',
  heading2: 'cm-md-h2',
  heading3: 'cm-md-h3',
  heading: 'cm-md-heading',
  strong: 'cm-md-strong',
  emphasis: 'cm-md-emphasis',
  strikethrough: 'cm-md-strike',
  quote: 'cm-md-quote',
  link: 'cm-md-link',
  url: 'cm-md-url',
  monospace: 'cm-md-code',
  labelName: 'cm-md-meta',
  string: 'cm-md-html',
  tagName: 'cm-md-html',
  attributeName: 'cm-md-html',
  attributeValue: 'cm-md-html',
  documentMeta: 'cm-md-html',
  angleBracket: 'cm-md-mark',
  definitionOperator: 'cm-md-mark',
  comment: 'cm-md-comment',
  processingInstruction: 'cm-md-mark',
  contentSeparator: 'cm-md-mark',
  atom: 'cm-md-mark',
};

const tagClassCache = new WeakMap<object, string | null>();

const markdownHighlighter: CodeMirrorHighlighter = {
  style(tags) {
    let result: string | null = null;
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      let cls = tagClassCache.get(tag);
      if (cls === undefined) {
        cls = null;
        for (let j = 0; j < tag.set.length; j++) {
          const mapped = TAG_CLASS_MAP[tag.set[j].toString()];
          if (mapped) {
            cls = mapped;
            break;
          }
        }
        tagClassCache.set(tag, cls);
      }
      if (cls) {
        result = result ? `${result} ${cls}` : cls;
      }
    }
    return result;
  },
};

function createEditorTheme(isDark: boolean) {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        backgroundColor: 'transparent',
        color: 'var(--beread-text-primary)',
        fontFamily: 'var(--beread-font-sans)',
        fontSize: 'var(--beread-font-size-base, 15px)',
        lineHeight: 'var(--beread-reading-line-height, 1.75)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        minWidth: '0px',
        fontFamily: 'var(--beread-font-sans)',
        lineHeight: 'var(--beread-reading-line-height, 1.75)',
        padding: '32px 0 72px',
      },
      '.cm-content': {
        caretColor: 'var(--beread-accent-primary)',
        width: '100%',
        minWidth: '0px',
        maxWidth: 'min(var(--beread-active-page-width, 820px), 100%)',
        margin: '0 auto',
        padding: '0 var(--page-pad-x, clamp(18px, calc(10cqi - 30px), 64px))',
        flexShrink: 1,
      },
      '.cm-line': {
        padding: '1px 6px',
      },
      '.cm-activeLine': {
        backgroundColor: 'var(--beread-bg-hover)',
        borderRadius: 'var(--beread-radius-xs)',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--beread-selection) !important',
      },
      '&.cm-focused': {
        outline: 'none',
      },
      '.cm-cursor': {
        borderLeftColor: 'var(--beread-accent-primary)',
        borderLeftWidth: '1.5px',
      },
      '.cm-md-quote': {
        color: 'var(--beread-text-secondary)',
      },
      '.cm-md-h1': {
        fontSize: 'var(--beread-doc-h1-size, 28px)',
        fontWeight: 'var(--beread-doc-h1-weight, 700)',
        lineHeight: 'var(--beread-doc-h1-lh, 1.28)',
        letterSpacing: '-0.025em',
        color: 'var(--beread-text-primary)',
      },
      '.cm-md-h2': {
        fontSize: 'var(--beread-doc-h2-size, 25px)',
        fontWeight: 'var(--beread-doc-h2-weight, 700)',
        lineHeight: 'var(--beread-doc-h2-lh, 1.32)',
        letterSpacing: '-0.02em',
        color: 'var(--beread-text-primary)',
      },
      '.cm-md-h3': {
        fontSize: 'var(--beread-doc-h3-size, 21px)',
        fontWeight: 'var(--beread-doc-h3-weight, 600)',
        lineHeight: 'var(--beread-doc-h3-lh, 1.36)',
        color: 'var(--beread-text-primary)',
      },
      '.cm-md-heading': {
        fontWeight: '600',
        color: 'var(--beread-text-primary)',
      },
      '.cm-md-strong': {
        fontWeight: '700',
      },
      '.cm-md-emphasis': {
        fontStyle: 'italic',
      },
      '.cm-md-strike': {
        textDecoration: 'line-through',
        color: 'var(--beread-text-secondary)',
      },
      '.cm-md-link': {
        color: 'var(--beread-doc-link, var(--beread-accent-primary))',
      },
      '.cm-md-code': {
        fontFamily: 'var(--beread-font-mono)',
        fontSize: '0.88em',
        color: 'var(--beread-text-code)',
        backgroundColor: 'var(--beread-bg-code-chip)',
        borderRadius: 'var(--beread-radius-xs)',
        padding: '1px 4px',
      },
      '.cm-md-html': {
        color: 'var(--beread-text-secondary)',
      },
      '.cm-md-comment': {
        color: 'var(--beread-text-tertiary)',
        fontStyle: 'italic',
      },
      '.cm-md-meta': {
        color: 'var(--beread-text-tertiary)',
        fontSize: '0.9em',
      },
      '.cm-md-url': {
        color: 'var(--beread-text-tertiary)',
        textDecoration: 'none',
      },
      '.cm-md-mark': {
        color: 'var(--beread-text-tertiary)',
        fontWeight: '400',
        fontStyle: 'normal',
        textDecoration: 'none',
      },
    },
    { dark: isDark }
  );
}

const LIGHT_EDITOR_THEME = createEditorTheme(false);
const DARK_EDITOR_THEME = createEditorTheme(true);

const sourceFindHighlightExtension = createFindHighlightExtension(1000);
const SOURCE_PERSIST_VIEW_STATE_MEASURE_KEY = {};

function buildSourceShortcutExtensions(
  overrides: ShortcutOverrides | undefined,
  onFlushForSave: () => void
): Extension {
  const resolved = resolveEditorShortcuts(overrides);
  const bindings = buildCoreEditorShortcutBindings(resolved, onFlushForSave, {
    includeSendToAi: true,
  });
  const extensions: Extension[] = [
    createHistoryBeforeInputGuard(resolved.undoBinding, resolved.redoBinding),
  ];
  if (bindings.length > 0) {
    extensions.push(Prec.high(keymap.of(bindings)));
  }
  return extensions;
}

const BASE_EXTENSIONS = [
  highlightActiveLine(),
  drawSelection(),
  history(),
  lineFlashField,
  sourceFindHighlightExtension,
  markdown({
    base: markdownLanguage,
    addKeymap: false,
    extensions: [{ remove: ['SetextHeading'] }],
  }),
  Prec.high(
    keymap.of([
      {
        key: 'Enter',
        run: insertNewlineContinueMarkupCommand({ nonTightLists: false }),
      },
      {
        key: 'Backspace',
        run: deleteMarkupBackward,
      },
    ])
  ),
  syntaxHighlighting(markdownHighlighter),
  EditorView.contentAttributes.of({
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'off',
  }),
  keymap.of([...defaultKeymap]),
  EditorView.lineWrapping,
];

const SOURCE_FIND_QUERY_DEBOUNCE_MS = 80;

const SourceEditorInner: React.FC<SourceEditorProps> = ({ colorMode }) => {
  const activeFilePath = useVaultStore((s) => s.activePath);
  const pendingScrollTarget = useVaultStore((s) => s.pendingScrollTarget);
  const clearPendingScrollTarget = useVaultStore(
    (s) => s.clearPendingScrollTarget
  );
  const inPageFind = useVaultStore((s) => s.inPageFind);
  const setInPageFindReplace = useVaultStore((s) => s.setInPageFindReplace);
  const closeInPageFind = useVaultStore((s) => s.closeInPageFind);
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);

  const [docVersion, setDocVersion] = useState(0);
  const [findQuery, setFindQuery] = useState('');
  const [debouncedFindQuery, setDebouncedFindQuery] = useState('');
  const [findReplaceText, setFindReplaceText] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(-1);
  const [findScrollSeq, setFindScrollSeq] = useState(0);

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mountedPathRef = useRef<string | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const shortcutKeymapCompartmentRef = useRef(new Compartment());
  const scrollerMetricsCacheRef = useRef<ScrollerMetricsCache | null>(null);
  const lastProgrammaticScrollTopRef = useRef(-1);
  const inPageFindOpenRef = useRef<boolean>(inPageFind.open);
  inPageFindOpenRef.current = inPageFind.open;
  const flashTimerRef = useRef<number | null>(null);
  const findQueryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const lastAppliedFindScrollKeyRef = useRef('');
  const lastSeedOpenSeqRef = useRef(inPageFind.openSeq);
  const cursorLineChannelRef = useRef<CursorLineChannel | null>(null);
  if (!cursorLineChannelRef.current) {
    cursorLineChannelRef.current = createCursorLineChannel(1);
  }
  const cursorLineChannel = cursorLineChannelRef.current;

  const {
    syncingFromStoreRef,
    scheduleStoreSync,
    flushAndSaveNow,
    markLocalEdit,
    subscribeExternalStoreContent,
    resetDocSyncState,
    clearDocSyncState,
  } = useEditorSyncAndSave({
    viewRef,
    mountedPathRef,
    scrollerMetricsCacheRef,
    lastProgrammaticScrollTopRef,
    preAiFlushId: 'source-editor',
    verifySerializedOnPreAi: true,
    onExternalContentSynced: (_view, changed) => {
      if (changed && inPageFindOpenRef.current) {
        setDocVersion((v) => v + 1);
      }
    },
  });

  const clearFlashTimer = useCallback(() => {
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  const jumpToSourceLine = useCallback(
    (
      rawLine: number,
      scrollAlignment: 'start' | 'center' = 'center',
      shouldFlash = true
    ) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(
        1,
        Math.min(Math.floor(rawLine), view.state.doc.lines)
      );
      const lineInfo = view.state.doc.line(clampedLine);

      clearFlashTimer();
      if (shouldFlash) {
        view.dispatch({
          effects: setLineFlashEffect.of(null),
        });
      }
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: [
          EditorView.scrollIntoView(lineInfo.from, { y: scrollAlignment }),
          ...(shouldFlash ? [setLineFlashEffect.of(clampedLine)] : []),
        ],
      });
      cursorLineChannel.emit(clampedLine);

      if (shouldFlash) {
        flashTimerRef.current = window.setTimeout(() => {
          flashTimerRef.current = null;
          const currentView = viewRef.current;
          if (currentView) {
            currentView.dispatch({
              effects: setLineFlashEffect.of(null),
            });
          }
        }, 1500);
      }
    },
    [clearFlashTimer, cursorLineChannel]
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!activeFilePath || !host) return;

    const mountedPath = activeFilePath;
    mountedPathRef.current = mountedPath;
    const initialContent = useVaultStore.getState().content;
    resetDocSyncState(initialContent);
    lastProgrammaticScrollTopRef.current = -1;

    const savedViewState = getTabEditorViewState(mountedPath);
    const normalizedDocLen = normalizeLineEndingsToLf(initialContent).length;
    const restoredSelection =
      savedViewState &&
      Number.isFinite(savedViewState.selectionAnchor) &&
      Number.isFinite(savedViewState.selectionHead)
        ? {
            anchor: Math.max(
              0,
              Math.min(normalizedDocLen, Math.floor(savedViewState.selectionAnchor))
            ),
            head: Math.max(
              0,
              Math.min(normalizedDocLen, Math.floor(savedViewState.selectionHead))
            ),
          }
        : undefined;

    const persistViewState = (targetView: EditorView | null = viewRef.current) => {
      if (!targetView) return;
      const { anchor, head } = targetView.state.selection.main;
      setTabEditorViewState(mountedPath, {
        scrollTop: targetView.scrollDOM.scrollTop,
        selectionAnchor: anchor,
        selectionHead: head,
      });
    };

    const state = EditorState.create({
      doc: initialContent,
      ...(restoredSelection ? { selection: restoredSelection } : {}),
      extensions: [
        ...BASE_EXTENSIONS,
        createLineEndingsExtension(initialContent),
        EditorView.scrollMargins.of((view) => {
          const clipTop = getHostTopClipOffset(hostRef.current, view.scrollDOM);
          return {
            top: Math.max(12, clipTop + 8),
            bottom: 24,
          };
        }),
        themeCompartmentRef.current.of(
          colorMode === 'dark' ? DARK_EDITOR_THEME : LIGHT_EDITOR_THEME
        ),
        shortcutKeymapCompartmentRef.current.of(
          buildSourceShortcutExtensions(
            useVaultStore.getState().shortcutOverrides,
            () => {
              void flushAndSaveNow({ targetPath: mountedPath, save: false });
            }
          )
        ),
        EditorView.domEventHandlers({
          pointerdown: () => {
            markViewportPaneInteracted('source');
            return false;
          },
          wheel: () => {
            markViewportPaneInteracted('source');
            return false;
          },
          focus: () => {
            markViewportPaneInteracted('source');
            return false;
          },
          focusout: (event, view) => {
            const nextFocused = event.relatedTarget as Node | null;
            if (nextFocused && view.dom.contains(nextFocused)) {
              return false;
            }
            void flushAndSaveNow({ targetPath: mountedPath });
            return false;
          },
          compositionend: () => {
            if (inPageFindOpenRef.current) {
              setDocVersion((v) => v + 1);
            }
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            const mainSel = update.state.selection.main;
            const headLine = update.state.doc.lineAt(mainSel.head).number;
            cursorLineChannel.emit(headLine);
            const anchor = mainSel.anchor;
            const head = mainSel.head;
            update.view.requestMeasure({
              key: SOURCE_PERSIST_VIEW_STATE_MEASURE_KEY,
              read(v) {
                return v.scrollDOM.scrollTop;
              },
              write(scrollTop) {
                setTabEditorViewState(mountedPath, {
                  scrollTop,
                  selectionAnchor: anchor,
                  selectionHead: head,
                });
              },
            });
          }
          if (!update.docChanged) return;
          if (inPageFindOpenRef.current) {
            setDocVersion((v) => v + 1);
          }
          if (syncingFromStoreRef.current) return;
          markLocalEdit(mountedPath);
          scheduleStoreSync(mountedPath);
        }),
      ],
    });

    resetDocSyncState(initialContent, state);

    const initialLine = state.doc.lineAt(state.selection.main.head).number;
    cursorLineChannel.emit(initialLine);

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;
    setDocVersion((v) => v + 1);

    const metricsCache = createScrollerMetricsCache(60);
    scrollerMetricsCacheRef.current = metricsCache;
    const detachMetricsObservers = attachScrollerMetricsObservers(
      host,
      metricsCache
    );

    const unregisterViewportSampler = registerEditorViewportSampler({
      pane: 'source',
      view,
      viewRef,
      mountedPathRef,
      fallbackPath: mountedPath,
      metricsCache,
    });

    let cancelRestoreScroll: (() => void) | null = null;
    const pendingTarget = useVaultStore.getState().pendingScrollTarget;
    const hasPendingTarget = pendingTarget?.path === mountedPath;
    const modeAnchor = consumeModeSwitchViewportAnchor(mountedPath);
    if (!hasPendingTarget && modeAnchor) {
      cancelRestoreScroll = restoreModeSwitchViewportAnchor({
        view,
        viewRef,
        mountedPath,
        mountedPathRef,
        modeAnchor,
        metricsCache,
        lastProgrammaticScrollTopRef,
        onAnchoredLine: (line) => cursorLineChannel.emit(line),
      });
    } else if (
      !hasPendingTarget &&
      savedViewState &&
      Number.isFinite(savedViewState.scrollTop) &&
      savedViewState.scrollTop > 0
    ) {
      const targetScrollTop = Math.max(0, savedViewState.scrollTop);
      const scrollDOM = view.scrollDOM;
      scrollDOM.scrollTop = targetScrollTop;
      const appliedScrollTop = scrollDOM.scrollTop;
      lastProgrammaticScrollTopRef.current = appliedScrollTop;

      let userScrolled = false;
      let restoreScrollRaf: number | null = null;
      let listenersAttached = false;

      const cleanupListeners = () => {
        if (!listenersAttached) return;
        listenersAttached = false;
        scrollDOM.removeEventListener('wheel', handleUserScrollIntent);
        scrollDOM.removeEventListener('touchmove', handleUserScrollIntent);
        scrollDOM.removeEventListener('pointerdown', handleUserScrollIntent);
      };

      function handleUserScrollIntent() {
        userScrolled = true;
        cleanupListeners();
        if (restoreScrollRaf !== null) {
          window.cancelAnimationFrame(restoreScrollRaf);
          restoreScrollRaf = null;
        }
      }

      listenersAttached = true;
      scrollDOM.addEventListener('wheel', handleUserScrollIntent, { passive: true });
      scrollDOM.addEventListener('touchmove', handleUserScrollIntent, { passive: true });
      scrollDOM.addEventListener('pointerdown', handleUserScrollIntent, { passive: true });

      restoreScrollRaf = window.requestAnimationFrame(() => {
        restoreScrollRaf = null;
        cleanupListeners();
        if (userScrolled || viewRef.current !== view) return;
        const livePending = useVaultStore.getState().pendingScrollTarget;
        if (livePending && livePending.path === mountedPath) return;
        if (Math.abs(scrollDOM.scrollTop - appliedScrollTop) > 2) return;
        scrollDOM.scrollTop = targetScrollTop;
        lastProgrammaticScrollTopRef.current = scrollDOM.scrollTop;
      });
      cancelRestoreScroll = () => {
        userScrolled = true;
        cleanupListeners();
        if (restoreScrollRaf !== null) {
          window.cancelAnimationFrame(restoreScrollRaf);
          restoreScrollRaf = null;
        }
      };
    }

    const handleWindowKeyDownCapture = (e: KeyboardEvent) => {
      if (document.body?.dataset?.bereadShortcutRecording === 'true') return;
      const saveBinding = resolveShortcut(
        'saveDocument',
        useVaultStore.getState().shortcutOverrides
      );
      if (matchesShortcut(e, saveBinding)) {
        void flushAndSaveNow({ targetPath: mountedPath, save: false });
      }
    };
    window.addEventListener('keydown', handleWindowKeyDownCapture, true);

    const unsubscribeStore = subscribeExternalStoreContent(mountedPath);

    const handleScroll = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const currentView = viewRef.current;
        if (!currentView) return;
        const scrollTop = currentView.scrollDOM.scrollTop;
        if (Math.abs(scrollTop - lastProgrammaticScrollTopRef.current) > 1) {
          lastProgrammaticScrollTopRef.current = -1;
          markViewportPaneInteracted('source');
        }
        const { topInset, docOffset } = metricsCache.get(currentView);
        const block = currentView.lineBlockAtHeight(
          Math.max(0, scrollTop + topInset + 20 - docOffset)
        );
        const lineNum = currentView.state.doc.lineAt(block.from).number;
        cursorLineChannel.emit(lineNum);
        const { anchor, head } = currentView.state.selection.main;
        setTabEditorViewState(mountedPath, {
          scrollTop,
          selectionAnchor: anchor,
          selectionHead: head,
        });
      });
    };

    view.scrollDOM.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      unregisterViewportSampler();
      detachMetricsObservers();
      if (scrollerMetricsCacheRef.current === metricsCache) {
        scrollerMetricsCacheRef.current = null;
      }
      unsubscribeStore();
      persistViewState(view);
      void flushAndSaveNow({
        targetPath: mountedPath,
        fallbackToActivePath: false,
      });
      clearFlashTimer();
      window.removeEventListener('keydown', handleWindowKeyDownCapture, true);
      cancelRestoreScroll?.();
      cancelRestoreScroll = null;
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      view.scrollDOM.removeEventListener('scroll', handleScroll);
      view.destroy();
      viewRef.current = null;
      mountedPathRef.current = null;
      clearDocSyncState();
    };
    // Re-create clean editor state when switching files
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilePath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    scrollerMetricsCacheRef.current?.invalidate();
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        colorMode === 'dark' ? DARK_EDITOR_THEME : LIGHT_EDITOR_THEME
      ),
    });
  }, [colorMode]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: shortcutKeymapCompartmentRef.current.reconfigure(
        buildSourceShortcutExtensions(shortcutOverrides, () => {
          void flushAndSaveNow({ targetPath: mountedPathRef.current, save: false });
        })
      ),
    });
  }, [shortcutOverrides, flushAndSaveNow]);

  // Handle PendingScrollTarget (from wikilinks, outline, vault search, etc.)
  useEffect(() => {
    if (!pendingScrollTarget || !activeFilePath) return;
    if (pendingScrollTarget.path !== activeFilePath) return;
    const view = viewRef.current;
    if (!view) return;

    let targetLine: number | null = null;

    if (
      pendingScrollTarget.line !== undefined &&
      Number.isFinite(pendingScrollTarget.line) &&
      pendingScrollTarget.line >= 1
    ) {
      targetLine = pendingScrollTarget.line;
    } else if (pendingScrollTarget.headingSlug) {
      targetLine = findHeadingAnchorLine(
        view.state.doc.toString(),
        pendingScrollTarget.headingSlug
      );
    } else if (pendingScrollTarget.highlightQuery) {
      const docText = view.state.doc.toString();
      const matches = findTextMatches(
        docText,
        pendingScrollTarget.highlightQuery,
        false
      );
      if (matches.length > 0) {
        targetLine = matches[0].line;
      }
    }

    if (targetLine !== null) {
      jumpToSourceLine(targetLine, 'center', true);
    }

    clearPendingScrollTarget(pendingScrollTarget.seq);
  }, [
    pendingScrollTarget,
    activeFilePath,
    jumpToSourceLine,
    clearPendingScrollTarget,
  ]);

  const handleSelectOutlineHeading = useCallback(
    (item: OutlineHeadingItem) => {
      jumpToSourceLine(item.line, 'start', true);
    },
    [jumpToSourceLine]
  );

  // In-page Find & Replace (debounced query ~80ms, visible-range decorations, exact total count)
  const clearFindQueryTimer = useCallback(() => {
    if (findQueryTimerRef.current !== null) {
      clearTimeout(findQueryTimerRef.current);
      findQueryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (inPageFind.open && inPageFind.openSeq !== lastSeedOpenSeqRef.current) {
      lastSeedOpenSeqRef.current = inPageFind.openSeq;
      if (inPageFind.seedQuery) {
        clearFindQueryTimer();
        setFindQuery(inPageFind.seedQuery);
        setDebouncedFindQuery(inPageFind.seedQuery);
        setFindActiveIndex(0);
        setFindScrollSeq((n) => n + 1);
      }
    }
  }, [inPageFind.open, inPageFind.openSeq, inPageFind.seedQuery, clearFindQueryTimer]);

  useEffect(() => {
    clearFindQueryTimer();
    if (!inPageFind.open || !findQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (findQuery === debouncedFindQuery) {
      return;
    }
    const view = viewRef.current;
    const docLength =
      view && mountedPathRef.current === activeFilePath
        ? view.state.doc.length
        : useVaultStore.getState().content.length;
    if (docLength <= FIND_DEBOUNCE_MIN_CHARS) {
      setDebouncedFindQuery(findQuery);
      return;
    }
    findQueryTimerRef.current = setTimeout(() => {
      findQueryTimerRef.current = null;
      setDebouncedFindQuery(findQuery);
    }, SOURCE_FIND_QUERY_DEBOUNCE_MS);
    return clearFindQueryTimer;
  }, [
    inPageFind.open,
    activeFilePath,
    findQuery,
    debouncedFindQuery,
    clearFindQueryTimer,
  ]);

  const findMatches = useMemo(() => {
    if (!inPageFind.open || !debouncedFindQuery || !activeFilePath) return [];
    const view = viewRef.current;
    const liveDoc =
      view && mountedPathRef.current === activeFilePath
        ? view.state.doc.toString()
        : useVaultStore.getState().content;
    return findTextMatches(liveDoc, debouncedFindQuery, findCaseSensitive);
  }, [
    inPageFind.open,
    activeFilePath,
    docVersion,
    debouncedFindQuery,
    findCaseSensitive,
  ]);

  const effectiveFindActiveIndex = useMemo(() => {
    if (findMatches.length === 0) return -1;
    if (findActiveIndex >= 0 && findActiveIndex < findMatches.length) {
      return findActiveIndex;
    }
    return 0;
  }, [findMatches.length, findActiveIndex]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;

    if (!inPageFind.open || !debouncedFindQuery || findMatches.length === 0) {
      const existing = view.state.field(findHighlightStateField, false);
      if (existing && existing.ranges.length > 0) {
        view.dispatch({
          effects: setFindHighlightEffect.of(null),
        });
      }
      return;
    }

    const activeMatch =
      effectiveFindActiveIndex >= 0
        ? findMatches[effectiveFindActiveIndex]
        : null;
    const scrollKey = `${inPageFind.openSeq}:${findScrollSeq}`;
    const shouldScroll =
      activeMatch !== null &&
      activeMatch.from <= view.state.doc.length &&
      lastAppliedFindScrollKeyRef.current !== scrollKey;

    if (shouldScroll) {
      lastAppliedFindScrollKeyRef.current = scrollKey;
    }

    view.dispatch({
      effects: [
        setFindHighlightEffect.of({
          ranges: findMatches,
          activeIndex: effectiveFindActiveIndex,
        }),
        ...(shouldScroll && activeMatch
          ? [EditorView.scrollIntoView(activeMatch.from, { y: 'center' })]
          : []),
      ],
    });
  }, [
    inPageFind.open,
    inPageFind.openSeq,
    activeFilePath,
    debouncedFindQuery,
    findMatches,
    effectiveFindActiveIndex,
    findScrollSeq,
  ]);

  const handleFindQueryChange = useCallback((q: string) => {
    setFindQuery(q);
    if (!q) {
      clearFindQueryTimer();
      setDebouncedFindQuery('');
    }
    setFindActiveIndex(q ? 0 : -1);
    setFindScrollSeq((n) => n + 1);
  }, [clearFindQueryTimer]);

  const handleToggleCaseSensitive = useCallback(() => {
    clearFindQueryTimer();
    if (findQuery !== debouncedFindQuery) {
      setDebouncedFindQuery(findQuery);
    }
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
    setFindScrollSeq((n) => n + 1);
  }, [clearFindQueryTimer, findQuery, debouncedFindQuery]);

  const handleFindNext = useCallback(() => {
    if (findQuery !== debouncedFindQuery) {
      clearFindQueryTimer();
      setDebouncedFindQuery(findQuery);
      setFindActiveIndex(0);
      setFindScrollSeq((n) => n + 1);
      return;
    }
    const count = findMatches.length;
    if (count === 0) return;
    setFindActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % count));
    setFindScrollSeq((n) => n + 1);
  }, [clearFindQueryTimer, debouncedFindQuery, findMatches.length, findQuery]);

  const handleFindPrev = useCallback(() => {
    if (findQuery !== debouncedFindQuery) {
      clearFindQueryTimer();
      setDebouncedFindQuery(findQuery);
      setFindActiveIndex(0);
      setFindScrollSeq((n) => n + 1);
      return;
    }
    const count = findMatches.length;
    if (count === 0) return;
    setFindActiveIndex((prev) =>
      prev < 0 ? count - 1 : (prev - 1 + count) % count
    );
    setFindScrollSeq((n) => n + 1);
  }, [clearFindQueryTimer, debouncedFindQuery, findMatches.length, findQuery]);

  const handleReplaceCurrent = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
    if (findQuery !== debouncedFindQuery) {
      clearFindQueryTimer();
      setDebouncedFindQuery(findQuery);
    }
    const liveMatches = findTextMatches(
      view.state.doc.toString(),
      findQuery,
      findCaseSensitive
    );
    if (liveMatches.length === 0) return;
    const targetIdx =
      effectiveFindActiveIndex >= 0 &&
      effectiveFindActiveIndex < liveMatches.length
        ? effectiveFindActiveIndex
        : 0;
    const match = liveMatches[targetIdx];
    const normalizedReplacement = normalizeLineEndingsToLf(findReplaceText);
    const nextSearchFrom = match.from + normalizedReplacement.length;

    view.dispatch({
      changes: { from: match.from, to: match.to, insert: findReplaceText },
    });

    const remainingMatches = findTextMatches(
      view.state.doc.toString(),
      findQuery,
      findCaseSensitive
    );
    if (remainingMatches.length === 0) {
      setFindActiveIndex(-1);
    } else {
      const nextIdx = remainingMatches.findIndex(
        (m) => m.from >= nextSearchFrom
      );
      setFindActiveIndex(nextIdx >= 0 ? nextIdx : 0);
    }

    void flushAndSaveNow({ targetPath: mountedPathRef.current });
    setFindScrollSeq((n) => n + 1);
  }, [
    clearFindQueryTimer,
    debouncedFindQuery,
    findQuery,
    findCaseSensitive,
    effectiveFindActiveIndex,
    findReplaceText,
    flushAndSaveNow,
  ]);

  const handleReplaceAll = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
    const liveMatches = findTextMatches(
      view.state.doc.toString(),
      findQuery,
      findCaseSensitive,
      Number.POSITIVE_INFINITY
    );
    if (liveMatches.length === 0) return;
    view.dispatch({
      changes: liveMatches.map((m) => ({
        from: m.from,
        to: m.to,
        insert: findReplaceText,
      })),
    });
    void flushAndSaveNow({ targetPath: mountedPathRef.current });
    setFindActiveIndex(-1);
  }, [findQuery, findCaseSensitive, findReplaceText, flushAndSaveNow]);

  const handleCloseFind = useCallback(() => {
    clearFindQueryTimer();
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        effects: setFindHighlightEffect.of(null),
      });
      view.focus();
    }
    closeInPageFind();
  }, [clearFindQueryTimer, closeInPageFind]);

  const getScrollElement = useCallback(
    () =>
      viewRef.current?.scrollDOM ??
      hostRef.current?.querySelector<HTMLElement>('.cm-scroller') ??
      null,
    []
  );

  if (!activeFilePath) {
    return (
      <div className="beread-empty-state">
        <span>选择一篇 Markdown 文档以编辑源码</span>
      </div>
    );
  }

  return (
    <div className="beread-source-wrap">
      <div className="beread-codemirror-host" ref={hostRef} />
      <OverlayScrollbar getScrollElement={getScrollElement} />
      <EditorOutlineHost
        activePath={activeFilePath}
        cursorLineChannel={cursorLineChannel}
        onSelectHeading={handleSelectOutlineHeading}
      />
      <InPageFindBar
        open={inPageFind.open}
        showReplace={inPageFind.showReplace}
        seedQuery={inPageFind.seedQuery}
        openSeq={inPageFind.openSeq}
        canReplace={Boolean(activeFilePath)}
        matchCount={findMatches.length}
        activeMatchIndex={effectiveFindActiveIndex}
        query={findQuery}
        replaceText={findReplaceText}
        caseSensitive={findCaseSensitive}
        onQueryChange={handleFindQueryChange}
        onReplaceTextChange={setFindReplaceText}
        onToggleCaseSensitive={handleToggleCaseSensitive}
        onToggleReplace={() => setInPageFindReplace(!inPageFind.showReplace)}
        onFindNext={handleFindNext}
        onFindPrev={handleFindPrev}
        onReplaceCurrent={handleReplaceCurrent}
        onReplaceAll={handleReplaceAll}
        onClose={handleCloseFind}
      />
    </div>
  );
};

export const SourceEditor = React.memo(SourceEditorInner);
SourceEditor.displayName = 'SourceEditor';
