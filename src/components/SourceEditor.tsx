import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSet,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import {
  consumeModeSwitchViewportAnchor,
  getTabEditorViewState,
  markViewportPaneInteracted,
  registerActiveViewportSampler,
  setTabEditorViewState,
  useVaultStore,
} from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import { OutlineToc } from './OutlineToc';
import { OverlayScrollbar } from './OverlayScrollbar';
import { InPageFindBar, findTextMatches } from './InPageFindBar';
import {
  extractDocumentOutline,
  type OutlineHeadingItem,
} from '../utils/outlineParser';
import { slugifyHeading } from '../utils/markdownLink';
import type { ColorMode } from '../types';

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

const sendSelectionToAiKeymap = {
  key: 'Mod-l',
  run: (view: EditorView) => {
    const currentPath = useVaultStore.getState().activePath;
    if (!currentPath) return false;

    const { from, to } = view.state.selection.main;
    const doc = view.state.doc;
    let selectedText = '';
    let startLine: number;
    let endLine: number;

    if (from < to) {
      selectedText = doc.sliceString(from, to).trim();
      startLine = doc.lineAt(from).number;
      const endPos = to > from && doc.lineAt(to).from === to ? to - 1 : to;
      endLine = doc.lineAt(endPos).number;
    } else {
      const line = doc.lineAt(from);
      selectedText = line.text.trim();
      startLine = line.number;
      endLine = line.number;
    }

    if (!selectedText) return false;

    const fileName = currentPath.split('/').pop() ?? currentPath;
    const cursorLine = doc.lineAt(view.state.selection.main.head).number;
    useAgentStore.getState().addContextChip({
      id: `selection:${currentPath}:${startLine}-${endLine}:${Date.now()}`,
      kind: 'selection',
      label:
        startLine === endLine
          ? `${fileName} L${startLine}`
          : `${fileName} L${startLine}-${endLine}`,
      path: currentPath,
      startLine,
      endLine,
      cursorLine,
      excerpt: selectedText.slice(0, 800),
    });
    useAgentStore.getState().openAssistant();
    return true;
  },
};

const setFlashLineEffect = StateEffect.define<number | null>();

const flashLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setFlashLineEffect)) {
        const lineNum = effect.value;
        if (lineNum == null || lineNum < 1 || lineNum > tr.state.doc.lines) {
          next = Decoration.none;
        } else {
          const line = tr.state.doc.line(lineNum);
          next = Decoration.set([
            Decoration.line({ class: 'beread-line-flash' }).range(line.from),
          ]);
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

interface SourceFindHighlightPayload {
  ranges: Array<{ from: number; to: number }>;
  activeIndex: number;
}

const setFindHighlightsEffect =
  StateEffect.define<SourceFindHighlightPayload | null>();

const sourceFindMark = Decoration.mark({ class: 'beread-reading-find-mark' });
const sourceFindCurrentMark = Decoration.mark({
  class: 'beread-reading-find-mark is-current',
});

const findHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setFindHighlightsEffect)) {
        const payload = effect.value;
        if (!payload || payload.ranges.length === 0) {
          next = Decoration.none;
        } else {
          const docLen = tr.state.doc.length;
          const decos = [];
          for (let i = 0; i < payload.ranges.length; i++) {
            const range = payload.ranges[i];
            if (range.from >= 0 && range.to > range.from && range.to <= docLen) {
              decos.push(
                (i === payload.activeIndex
                  ? sourceFindCurrentMark
                  : sourceFindMark
                ).range(range.from, range.to)
              );
            }
          }
          next = Decoration.set(decos, true);
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const BASE_EXTENSIONS = [
  highlightActiveLine(),
  drawSelection(),
  history(),
  flashLineField,
  findHighlightField,
  markdown({ base: markdownLanguage }),
  syntaxHighlighting(markdownHighlighter),
  EditorView.contentAttributes.of({
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'off',
  }),
  keymap.of([sendSelectionToAiKeymap, ...defaultKeymap, ...historyKeymap]),
  EditorView.lineWrapping,
];

function computeMinimalChange(
  oldText: string,
  newText: string
): { from: number; to: number; insert: string } | null {
  if (oldText === newText) return null;

  const oldLen = oldText.length;
  const newLen = newText.length;
  const minLen = Math.min(oldLen, newLen);

  let prefixLen = 0;
  while (
    prefixLen < minLen &&
    oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)
  ) {
    prefixLen += 1;
  }
  if (prefixLen > 0) {
    const prevCode = oldText.charCodeAt(prefixLen - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      prefixLen -= 1;
    }
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffixLen) ===
      newText.charCodeAt(newLen - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  if (suffixLen > 0) {
    const firstSuffixCode = oldText.charCodeAt(oldLen - suffixLen);
    if (firstSuffixCode >= 0xdc00 && firstSuffixCode <= 0xdfff) {
      suffixLen -= 1;
    }
  }

  return {
    from: prefixLen,
    to: oldLen - suffixLen,
    insert: newText.slice(prefixLen, newLen - suffixLen),
  };
}

type LineEnding = '\r\n' | '\n' | '\r';

function extractLineEndings(text: string): {
  endings: LineEnding[];
  defaultEnding: '\r\n' | '\n';
  isUniformLf: boolean;
} {
  const endings: LineEnding[] = [];
  let crlfCount = 0;
  let crCount = 0;
  let lfCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        endings.push('\r\n');
        crlfCount += 1;
        i += 1;
      } else {
        endings.push('\r');
        crCount += 1;
      }
    } else if (ch === 10) {
      endings.push('\n');
      lfCount += 1;
    }
  }
  const defaultEnding: '\r\n' | '\n' =
    crlfCount > 0 && crlfCount >= lfCount ? '\r\n' : '\n';
  const isUniformLf = crlfCount === 0 && crCount === 0;
  return { endings, defaultEnding, isUniformLf };
}

function applyChangesToLineEndings(
  prevEndings: readonly LineEnding[],
  prevDoc: Text,
  changes: ChangeSet,
  defaultEnding: '\r\n' | '\n'
): LineEnding[] {
  let affectsLines = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (affectsLines) return;
    if (inserted.lines > 1) {
      affectsLines = true;
      return;
    }
    if (fromA < toA) {
      const startLine = prevDoc.lineAt(fromA).number;
      const endLine = prevDoc.lineAt(toA).number;
      if (endLine > startLine) {
        affectsLines = true;
      }
    }
  });
  if (!affectsLines) {
    return prevEndings as LineEnding[];
  }

  const nextEndings: LineEnding[] = [];
  let cursor = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = prevDoc.lineAt(fromA).number;
    const endLine = prevDoc.lineAt(toA).number;
    const removeStart = Math.max(
      cursor,
      Math.min(prevEndings.length, startLine - 1)
    );
    const removeEnd = Math.max(
      removeStart,
      Math.min(prevEndings.length, endLine - 1)
    );
    for (let i = cursor; i < removeStart; i += 1) {
      nextEndings.push(prevEndings[i]);
    }
    const insertedBreaks = inserted.lines - 1;
    for (let i = 0; i < insertedBreaks; i += 1) {
      nextEndings.push(defaultEnding);
    }
    cursor = removeEnd;
  });
  for (let i = cursor; i < prevEndings.length; i += 1) {
    nextEndings.push(prevEndings[i]);
  }
  return nextEndings;
}

function serializeDocWithLineEndings(
  doc: Text,
  endings: readonly LineEnding[],
  defaultEnding: '\r\n' | '\n',
  isUniformLf?: boolean
): string {
  if (isUniformLf === true || doc.lines <= 1) {
    return doc.toString();
  }
  const parts: string[] = [];
  for (let ln = 1; ln <= doc.lines; ln += 1) {
    parts.push(doc.line(ln).text);
    if (ln < doc.lines) {
      parts.push(endings[ln - 1] ?? defaultEnding);
    }
  }
  return parts.join('');
}

function getHostTopClipOffset(
  host: HTMLElement | null,
  scrollDOM: HTMLElement | null
): number {
  if (!host || !scrollDOM) return 0;
  const hostRect = host.getBoundingClientRect();
  const scrollerRect = scrollDOM.getBoundingClientRect();
  if (hostRect.height <= 0 || scrollerRect.height <= 0) {
    return 0;
  }
  return Math.max(0, hostRect.top - scrollerRect.top);
}

const SOURCE_STORE_SYNC_DEBOUNCE_MS = 150;
const SOURCE_SAVE_DEBOUNCE_MS = 280;
const SOURCE_SAVE_MAX_WAIT_MS = 1500;
const SOURCE_OUTLINE_DEBOUNCE_MS = 250;

async function flushSourceSurgicalSave(targetPath?: string | null): Promise<boolean> {
  const state = useVaultStore.getState() as ReturnType<
    typeof useVaultStore.getState
  > & {
    saveDocumentSurgical?: (path?: string) => Promise<boolean>;
    saveActiveDocumentSurgical?: () => Promise<boolean>;
  };
  const resolvedPath = targetPath ?? state.activePath;
  if (!resolvedPath) return true;
  const isTargetDirty =
    state.activePath === resolvedPath
      ? state.isDirty
      : Boolean(state.tabDocs[resolvedPath]?.isDirty);
  if (!isTargetDirty) return true;
  if (typeof state.saveDocumentSurgical === 'function') {
    return state.saveDocumentSurgical(resolvedPath);
  }
  if (
    state.activePath === resolvedPath &&
    typeof state.saveActiveDocumentSurgical === 'function'
  ) {
    return state.saveActiveDocumentSurgical();
  }
  if (state.activePath === resolvedPath) {
    await state.saveActiveDocument();
  }
  return true;
}

interface SourceCursorLineChannel {
  line: number;
  emit: (line: number) => void;
  subscribe: (listener: (line: number) => void) => () => void;
}

function createSourceCursorLineChannel(initialLine = 1): SourceCursorLineChannel {
  const listeners = new Set<(line: number) => void>();
  const channel: SourceCursorLineChannel = {
    line: initialLine,
    emit(nextLine: number) {
      if (channel.line === nextLine) return;
      channel.line = nextLine;
      for (const listener of listeners) {
        listener(nextLine);
      }
    },
    subscribe(listener: (line: number) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return channel;
}

interface SourceOutlineHostProps {
  activePath: string | null;
  cursorLineChannel: SourceCursorLineChannel;
  onSelectHeading: (item: OutlineHeadingItem) => void;
}

const SourceOutlineHost = React.memo<SourceOutlineHostProps>(
  ({ activePath, cursorLineChannel, onSelectHeading }) => {
    const storeContent = useVaultStore((s) => s.content);
    const [debouncedContent, setDebouncedContent] = useState(storeContent);
    const [activeLine, setActiveLine] = useState(() => cursorLineChannel.line);
    const lastPathRef = useRef(activePath);

    useEffect(() => {
      setActiveLine(cursorLineChannel.line);
      return cursorLineChannel.subscribe(setActiveLine);
    }, [cursorLineChannel]);

    useEffect(() => {
      if (lastPathRef.current !== activePath) {
        lastPathRef.current = activePath;
        setDebouncedContent(storeContent);
        return;
      }
      const timer = setTimeout(() => {
        setDebouncedContent(storeContent);
      }, SOURCE_OUTLINE_DEBOUNCE_MS);
      return () => clearTimeout(timer);
    }, [activePath, storeContent]);

    return (
      <OutlineToc
        content={debouncedContent}
        activeLine={activeLine}
        hidden={!activePath}
        onSelectHeading={onSelectHeading}
      />
    );
  }
);
SourceOutlineHost.displayName = 'SourceOutlineHost';

const SourceEditorInner: React.FC<SourceEditorProps> = ({ colorMode }) => {
  const activeFilePath = useVaultStore((s) => s.activePath);
  const pendingScrollTarget = useVaultStore((s) => s.pendingScrollTarget);
  const clearPendingScrollTarget = useVaultStore(
    (s) => s.clearPendingScrollTarget
  );
  const inPageFind = useVaultStore((s) => s.inPageFind);
  const setInPageFindReplace = useVaultStore((s) => s.setInPageFindReplace);
  const closeInPageFind = useVaultStore((s) => s.closeInPageFind);

  const [docVersion, setDocVersion] = useState(0);
  const [findQuery, setFindQuery] = useState('');
  const [findReplaceText, setFindReplaceText] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(-1);
  const [findScrollSeq, setFindScrollSeq] = useState(0);

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mountedPathRef = useRef<string | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const syncingFromStoreRef = useRef(false);
  const lastEmittedContentRef = useRef<string | null>(null);
  const lineEndingsRef = useRef<LineEnding[]>([]);
  const defaultLineEndingRef = useRef<'\r\n' | '\n'>('\n');
  const isUniformLfRef = useRef<boolean>(true);
  const inPageFindOpenRef = useRef<boolean>(inPageFind.open);
  inPageFindOpenRef.current = inPageFind.open;
  const flashTimerRef = useRef<number | null>(null);
  const storeSyncTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasUnsyncedDocRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const lastAppliedFindScrollKeyRef = useRef('');
  const cursorLineChannelRef = useRef<SourceCursorLineChannel | null>(null);
  if (!cursorLineChannelRef.current) {
    cursorLineChannelRef.current = createSourceCursorLineChannel(1);
  }
  const cursorLineChannel = cursorLineChannelRef.current;

  const clearStoreSyncTimer = useCallback(() => {
    if (storeSyncTimerRef.current !== null) {
      window.clearTimeout(storeSyncTimerRef.current);
      storeSyncTimerRef.current = null;
    }
  }, []);

  const clearSaveTimers = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (saveMaxWaitTimerRef.current !== null) {
      clearTimeout(saveMaxWaitTimerRef.current);
      saveMaxWaitTimerRef.current = null;
    }
  }, []);

  const flushEditorToStoreRef = useRef<
    (targetPath?: string | null, scheduleSave?: boolean) => void
  >(() => {});

  const ensureSaveMaxWaitTimer = useCallback((targetPath?: string | null) => {
    if (saveMaxWaitTimerRef.current !== null) return;
    saveMaxWaitTimerRef.current = setTimeout(() => {
      saveMaxWaitTimerRef.current = null;
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const effectivePath = targetPath ?? mountedPathRef.current;
      if (hasUnsyncedDocRef.current && effectivePath) {
        flushEditorToStoreRef.current(effectivePath, false);
      }
      void flushSourceSurgicalSave(effectivePath);
    }, SOURCE_SAVE_MAX_WAIT_MS);
  }, []);

  const scheduleDebouncedSave = useCallback(
    (targetPath?: string | null) => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (saveMaxWaitTimerRef.current !== null) {
          clearTimeout(saveMaxWaitTimerRef.current);
          saveMaxWaitTimerRef.current = null;
        }
        void flushSourceSurgicalSave(targetPath ?? mountedPathRef.current);
      }, SOURCE_SAVE_DEBOUNCE_MS);
      ensureSaveMaxWaitTimer(targetPath);
    },
    [ensureSaveMaxWaitTimer]
  );

  const flushEditorToStore = useCallback(
    (targetPath?: string | null, scheduleSave = true) => {
      clearStoreSyncTimer();
      const view = viewRef.current;
      const effectivePath = targetPath ?? mountedPathRef.current;
      if (!view || !hasUnsyncedDocRef.current || !effectivePath) return;
      hasUnsyncedDocRef.current = false;
      const nextDoc = serializeDocWithLineEndings(
        view.state.doc,
        lineEndingsRef.current,
        defaultLineEndingRef.current,
        isUniformLfRef.current
      );
      lastEmittedContentRef.current = nextDoc;
      useVaultStore.getState().updateTabContent(effectivePath, nextDoc);
      if (scheduleSave) {
        scheduleDebouncedSave(effectivePath);
      }
    },
    [clearStoreSyncTimer, scheduleDebouncedSave]
  );
  flushEditorToStoreRef.current = flushEditorToStore;

  const flushAndSaveNow = useCallback(
    (targetPath?: string | null) => {
      const effectivePath = targetPath ?? mountedPathRef.current;
      clearSaveTimers();
      if (hasUnsyncedDocRef.current && effectivePath) {
        flushEditorToStore(effectivePath, false);
      }
      void flushSourceSurgicalSave(effectivePath);
    },
    [clearSaveTimers, flushEditorToStore]
  );

  const scheduleStoreSync = useCallback(
    (targetPath?: string | null) => {
      clearStoreSyncTimer();
      ensureSaveMaxWaitTimer(targetPath);
      storeSyncTimerRef.current = window.setTimeout(() => {
        storeSyncTimerRef.current = null;
        flushEditorToStore(targetPath, true);
      }, SOURCE_STORE_SYNC_DEBOUNCE_MS);
    },
    [clearStoreSyncTimer, ensureSaveMaxWaitTimer, flushEditorToStore]
  );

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
          effects: setFlashLineEffect.of(null),
        });
      }
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: [
          EditorView.scrollIntoView(lineInfo.from, { y: scrollAlignment }),
          ...(shouldFlash ? [setFlashLineEffect.of(clampedLine)] : []),
        ],
      });
      cursorLineChannel.emit(clampedLine);

      if (shouldFlash) {
        flashTimerRef.current = window.setTimeout(() => {
          flashTimerRef.current = null;
          const currentView = viewRef.current;
          if (currentView) {
            currentView.dispatch({
              effects: setFlashLineEffect.of(null),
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
    const extracted = extractLineEndings(initialContent);
    lineEndingsRef.current = extracted.endings;
    defaultLineEndingRef.current = extracted.defaultEnding;
    isUniformLfRef.current = extracted.isUniformLf;
    lastEmittedContentRef.current = initialContent;
    hasUnsyncedDocRef.current = false;

    const savedViewState = getTabEditorViewState(mountedPath);
    const normalizedDocLen = initialContent.replace(/\r\n?/g, '\n').length;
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
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              flushEditorToStore(mountedPath, false);
              return false;
            },
          },
        ]),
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
          blur: () => {
            flushAndSaveNow(mountedPath);
            return false;
          },
          focusout: (event, view) => {
            const nextFocused = event.relatedTarget as Node | null;
            if (nextFocused && view.dom.contains(nextFocused)) {
              return false;
            }
            flushAndSaveNow(mountedPath);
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
            const headLine = update.state.doc.lineAt(
              update.state.selection.main.head
            ).number;
            cursorLineChannel.emit(headLine);
            persistViewState(update.view);
          }
          if (!update.docChanged) return;
          if (inPageFindOpenRef.current) {
            setDocVersion((v) => v + 1);
          }
          if (syncingFromStoreRef.current) return;
          if (
            !isUniformLfRef.current ||
            defaultLineEndingRef.current !== '\n'
          ) {
            const nextEndings = applyChangesToLineEndings(
              lineEndingsRef.current,
              update.startState.doc,
              update.changes,
              defaultLineEndingRef.current
            );
            lineEndingsRef.current = nextEndings;
            if (
              defaultLineEndingRef.current === '\n' &&
              nextEndings.every((e) => e === '\n')
            ) {
              isUniformLfRef.current = true;
            }
          }
          hasUnsyncedDocRef.current = true;
          scheduleStoreSync(mountedPath);
        }),
      ],
    });

    const initialLine = state.doc.lineAt(state.selection.main.head).number;
    cursorLineChannel.emit(initialLine);

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;
    setDocVersion((v) => v + 1);

    const clampRatio = (value: number) =>
      Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

    const getScrollerTopInset = (scrollDOM: HTMLElement): number => {
      if (typeof getComputedStyle === 'function') {
        const parsed = Number.parseFloat(getComputedStyle(scrollDOM).paddingTop);
        if (Number.isFinite(parsed) && parsed > 0) {
          return parsed;
        }
      }
      return 60;
    };

    const getDocOffsetFromScrollerTop = (
      targetView: EditorView,
      topInset: number
    ): number => {
      const scrollerRect = targetView.scrollDOM.getBoundingClientRect();
      const contentRect = targetView.contentDOM.getBoundingClientRect();
      const hasLayout =
        targetView.scrollDOM.clientHeight > 0 ||
        scrollerRect.height > 0 ||
        contentRect.height > 0;
      if (hasLayout && Number.isFinite(targetView.documentTop)) {
        return (
          targetView.documentTop -
          scrollerRect.top +
          targetView.scrollDOM.scrollTop
        );
      }
      return topInset;
    };

    let lastProgrammaticScrollTop = -1;

    const unregisterViewportSampler = registerActiveViewportSampler(() => {
      if (viewRef.current !== view) return null;
      const currentPath = mountedPathRef.current ?? mountedPath;
      if (!currentPath) return null;
      if (view.scrollDOM.scrollTop <= 2) {
        return {
          path: currentPath,
          line: 1,
          intraBlockRatio: 0,
          atTop: true,
        };
      }
      const topInset = getScrollerTopInset(view.scrollDOM);
      const docOffset = getDocOffsetFromScrollerTop(view, topInset);
      const targetDocY = Math.max(
        0,
        view.scrollDOM.scrollTop + topInset - docOffset
      );
      const block = view.lineBlockAtHeight(targetDocY);
      const blockStartLine = view.state.doc.lineAt(block.from).number;
      const blockEndLine = Math.max(
        blockStartLine,
        view.state.doc.lineAt(block.to).number
      );
      const lineCount = Math.max(1, blockEndLine - blockStartLine + 1);
      const blockRatio = clampRatio(
        (targetDocY - block.top) / Math.max(1, block.height)
      );
      const scaledOffset = Math.min(
        lineCount - 1e-6,
        Math.max(0, blockRatio * lineCount)
      );
      const wholeOffset =
        blockRatio >= 1 ? lineCount - 1 : Math.floor(scaledOffset);
      const line = Math.min(blockEndLine, blockStartLine + wholeOffset);
      const intraBlockRatio =
        blockRatio >= 1 ? 1 : clampRatio(scaledOffset - wholeOffset);
      return {
        path: currentPath,
        line,
        intraBlockRatio,
        atTop: false,
      };
    }, 'source');

    let restoreScrollRaf: number | null = null;
    const pendingTarget = useVaultStore.getState().pendingScrollTarget;
    const hasPendingTarget = pendingTarget?.path === mountedPath;
    const modeAnchor = consumeModeSwitchViewportAnchor(mountedPath);
    if (!hasPendingTarget && modeAnchor) {
      const applyModeAnchorScroll = (): number => {
        try {
          if (modeAnchor.atTop) {
            view.scrollDOM.scrollTop = 0;
            lastProgrammaticScrollTop = 0;
            return 0;
          }
          const clampedLine = Math.max(
            1,
            Math.min(view.state.doc.lines, Math.floor(modeAnchor.line))
          );
          const lineInfo = view.state.doc.line(clampedLine);
          const block = view.lineBlockAt(lineInfo.from);
          const blockStartLine = view.state.doc.lineAt(block.from).number;
          const blockEndLine = Math.max(
            blockStartLine,
            view.state.doc.lineAt(block.to).number
          );
          const lineCount = Math.max(1, blockEndLine - blockStartLine + 1);
          const effectiveBlockRatio = clampRatio(
            (clampedLine -
              blockStartLine +
              clampRatio(modeAnchor.intraBlockRatio)) /
              lineCount
          );
          const desiredDocY = block.top + effectiveBlockRatio * block.height;
          const topInset = getScrollerTopInset(view.scrollDOM);
          const docOffset = getDocOffsetFromScrollerTop(view, topInset);
          const nextScrollTop = Math.max(
            0,
            Math.round(desiredDocY + docOffset - topInset)
          );
          view.scrollDOM.scrollTop = nextScrollTop;
          lastProgrammaticScrollTop = view.scrollDOM.scrollTop;
          return view.scrollDOM.scrollTop;
        } catch {
          view.scrollDOM.scrollTop = 0;
          lastProgrammaticScrollTop = 0;
          return 0;
        }
      };

      const initialScrollTop = applyModeAnchorScroll();
      const mainSel = view.state.selection.main;
      setTabEditorViewState(mountedPath, {
        scrollTop: initialScrollTop,
        selectionAnchor: mainSel.anchor,
        selectionHead: mainSel.head,
      });
      const anchoredLine = modeAnchor.atTop
        ? 1
        : Math.max(
            1,
            Math.min(view.state.doc.lines, Math.floor(modeAnchor.line))
          );
      cursorLineChannel.emit(anchoredLine);
      restoreScrollRaf = window.requestAnimationFrame(() => {
        restoreScrollRaf = null;
        if (viewRef.current !== view) return;
        const livePending = useVaultStore.getState().pendingScrollTarget;
        if (livePending && livePending.path === mountedPath) return;
        const refinedScrollTop = applyModeAnchorScroll();
        const currentSel = view.state.selection.main;
        setTabEditorViewState(mountedPathRef.current ?? mountedPath, {
          scrollTop: refinedScrollTop,
          selectionAnchor: currentSel.anchor,
          selectionHead: currentSel.head,
        });
      });
    } else if (
      !hasPendingTarget &&
      savedViewState &&
      Number.isFinite(savedViewState.scrollTop) &&
      savedViewState.scrollTop > 0
    ) {
      const targetScrollTop = Math.max(0, savedViewState.scrollTop);
      view.scrollDOM.scrollTop = targetScrollTop;
      lastProgrammaticScrollTop = view.scrollDOM.scrollTop;
      restoreScrollRaf = window.requestAnimationFrame(() => {
        restoreScrollRaf = null;
        if (viewRef.current === view) {
          view.scrollDOM.scrollTop = targetScrollTop;
          lastProgrammaticScrollTop = view.scrollDOM.scrollTop;
        }
      });
    }

    const unregisterBeforeFlush =
      useVaultStore.getState().registerBeforeFlushHook?.((targetPath) => {
        if (!targetPath || targetPath === mountedPath) {
          clearSaveTimers();
          flushEditorToStore(mountedPath, false);
        }
      });

    const handleWindowKeyDownCapture = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        clearSaveTimers();
        flushEditorToStore(mountedPath, false);
      }
    };
    window.addEventListener('keydown', handleWindowKeyDownCapture, true);

    const handleWindowBlur = () => flushAndSaveNow(mountedPath);
    const handleVisibilityChange = () => {
      if (document.hidden) {
        flushAndSaveNow(mountedPath);
      }
    };
    const handlePageHide = () => flushAndSaveNow(mountedPath);
    const handleBeforeUnload = () => flushAndSaveNow(mountedPath);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handleBeforeUnload);

    const unsubscribeStore = useVaultStore.subscribe((nextState, prevState) => {
      if (
        nextState.activePath !== mountedPath ||
        nextState.content === prevState.content ||
        nextState.content === lastEmittedContentRef.current
      ) {
        return;
      }
      const currentView = viewRef.current;
      if (!currentView || mountedPathRef.current !== mountedPath) return;

      const nextContent = nextState.content;
      const currentSerialized = serializeDocWithLineEndings(
        currentView.state.doc,
        lineEndingsRef.current,
        defaultLineEndingRef.current,
        isUniformLfRef.current
      );
      const explicitConflictReload =
        prevState.externalConflict !== null &&
        nextState.externalConflict === null &&
        !nextState.isDirty;
      if (
        hasUnsyncedDocRef.current &&
        !explicitConflictReload &&
        currentSerialized !== lastEmittedContentRef.current &&
        nextContent !== currentSerialized
      ) {
        const prevBaseContent = lastEmittedContentRef.current;
        flushEditorToStore(mountedPath, false);
        if (prevBaseContent !== null && nextContent !== prevBaseContent) {
          useVaultStore.setState((s) => {
            if (s.activePath !== mountedPath) return {};
            const restoredSaved = s.isDirty ? s.savedContent : prevBaseContent;
            const restoredDirty = currentSerialized !== restoredSaved;
            const nextConflict = restoredDirty
              ? { diskContent: nextContent }
              : null;
            const activeTab = s.tabDocs[mountedPath];
            return {
              content: currentSerialized,
              savedContent: restoredSaved,
              lastDiskContent: nextContent,
              isDirty: restoredDirty,
              externalConflict: nextConflict,
              tabDocs: activeTab
                ? {
                    ...s.tabDocs,
                    [mountedPath]: {
                      ...activeTab,
                      content: currentSerialized,
                      savedContent: restoredSaved,
                      lastDiskContent: nextContent,
                      isDirty: restoredDirty,
                      externalConflict: nextConflict,
                    },
                  }
                : s.tabDocs,
            };
          });
        }
        return;
      }

      clearStoreSyncTimer();
      hasUnsyncedDocRef.current = false;
      lastEmittedContentRef.current = nextContent;
      if (nextContent === currentSerialized) return;

      const nextExtracted = extractLineEndings(nextContent);
      lineEndingsRef.current = nextExtracted.endings;
      defaultLineEndingRef.current = nextExtracted.defaultEnding;
      isUniformLfRef.current = nextExtracted.isUniformLf;

      const normalizedNext = nextContent.replace(/\r\n?/g, '\n');
      const currentDoc = currentView.state.doc.toString();
      const change = computeMinimalChange(currentDoc, normalizedNext);
      if (!change) return;

      syncingFromStoreRef.current = true;
      try {
        currentView.dispatch({
          changes: change,
          annotations: Transaction.addToHistory.of(false),
        });
      } finally {
        syncingFromStoreRef.current = false;
      }
      if (inPageFindOpenRef.current) {
        setDocVersion((v) => v + 1);
      }
    });

    const handleScroll = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const currentView = viewRef.current;
        if (!currentView) return;
        if (
          Math.abs(currentView.scrollDOM.scrollTop - lastProgrammaticScrollTop) >
          1
        ) {
          lastProgrammaticScrollTop = -1;
          markViewportPaneInteracted('source');
        }
        const topInset = getScrollerTopInset(currentView.scrollDOM);
        const docOffset = getDocOffsetFromScrollerTop(currentView, topInset);
        const block = currentView.lineBlockAtHeight(
          Math.max(
            0,
            currentView.scrollDOM.scrollTop + topInset + 20 - docOffset
          )
        );
        const lineNum = currentView.state.doc.lineAt(block.from).number;
        cursorLineChannel.emit(lineNum);
        persistViewState(currentView);
      });
    };

    view.scrollDOM.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      unregisterViewportSampler();
      unregisterBeforeFlush?.();
      unsubscribeStore();
      persistViewState(view);
      flushAndSaveNow(mountedPath);
      clearFlashTimer();
      window.removeEventListener('keydown', handleWindowKeyDownCapture, true);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (restoreScrollRaf !== null) {
        window.cancelAnimationFrame(restoreScrollRaf);
        restoreScrollRaf = null;
      }
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      view.scrollDOM.removeEventListener('scroll', handleScroll);
      view.destroy();
      viewRef.current = null;
      mountedPathRef.current = null;
      lastEmittedContentRef.current = null;
      hasUnsyncedDocRef.current = false;
    };
    // Re-create clean editor state when switching files
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilePath]);

  useEffect(() => {
    const register = useVaultStore.getState().registerPreAiFlush;
    if (typeof register !== 'function') return;
    return register('source-editor', async () => {
      clearStoreSyncTimer();
      clearSaveTimers();
      hasUnsyncedDocRef.current = false;
      const view = viewRef.current;
      const effectivePath = mountedPathRef.current;
      if (!view || !effectivePath) return;
      const nextDoc = serializeDocWithLineEndings(
        view.state.doc,
        lineEndingsRef.current,
        defaultLineEndingRef.current,
        isUniformLfRef.current
      );
      const store = useVaultStore.getState();
      const storeDoc =
        store.activePath === effectivePath
          ? store.content
          : store.tabDocs[effectivePath]?.content;
      if (
        nextDoc !== lastEmittedContentRef.current ||
        storeDoc !== nextDoc
      ) {
        lastEmittedContentRef.current = nextDoc;
        store.updateTabContent(effectivePath, nextDoc);
      }
      await flushSourceSurgicalSave(effectivePath);
    });
  }, [clearSaveTimers, clearStoreSyncTimer]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        colorMode === 'dark' ? DARK_EDITOR_THEME : LIGHT_EDITOR_THEME
      ),
    });
  }, [colorMode]);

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
      const docText = view.state.doc.toString();
      const targetSlug = pendingScrollTarget.headingSlug;
      const normalizedSlug = slugifyHeading(targetSlug);
      const headings = extractDocumentOutline(docText);
      const matched =
        headings.find((h) => h.id === targetSlug) ??
        (normalizedSlug
          ? headings.find((h) => h.id === normalizedSlug)
          : undefined);
      if (matched) {
        targetLine = matched.line;
      }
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

  // In-page Find & Replace
  const findMatches = useMemo(() => {
    if (!inPageFind.open || !findQuery || !activeFilePath) return [];
    const view = viewRef.current;
    const liveDoc =
      view && mountedPathRef.current === activeFilePath
        ? view.state.doc.toString()
        : useVaultStore.getState().content;
    return findTextMatches(liveDoc, findQuery, findCaseSensitive);
  }, [
    inPageFind.open,
    activeFilePath,
    docVersion,
    findQuery,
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

    if (!inPageFind.open || !findQuery || findMatches.length === 0) {
      view.dispatch({
        effects: setFindHighlightsEffect.of(null),
      });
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
        setFindHighlightsEffect.of({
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
    findQuery,
    findMatches,
    effectiveFindActiveIndex,
    findScrollSeq,
  ]);

  const handleFindQueryChange = useCallback((q: string) => {
    setFindQuery(q);
    setFindActiveIndex(q ? 0 : -1);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleToggleCaseSensitive = useCallback(() => {
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleFindNext = useCallback(() => {
    const count = findMatches.length;
    if (count === 0) return;
    setFindActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % count));
    setFindScrollSeq((n) => n + 1);
  }, [findMatches.length]);

  const handleFindPrev = useCallback(() => {
    const count = findMatches.length;
    if (count === 0) return;
    setFindActiveIndex((prev) =>
      prev < 0 ? count - 1 : (prev - 1 + count) % count
    );
    setFindScrollSeq((n) => n + 1);
  }, [findMatches.length]);

  const handleReplaceCurrent = useCallback(() => {
    const view = viewRef.current;
    if (!view || !findQuery) return;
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
    const normalizedReplacement = findReplaceText.replace(/\r\n?/g, '\n');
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

    flushEditorToStore(mountedPathRef.current, false);
    void useVaultStore
      .getState()
      .saveDocumentSurgical(mountedPathRef.current ?? undefined);
    setFindScrollSeq((n) => n + 1);
  }, [
    findQuery,
    findCaseSensitive,
    effectiveFindActiveIndex,
    findReplaceText,
    flushEditorToStore,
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
    flushEditorToStore(mountedPathRef.current, false);
    void useVaultStore
      .getState()
      .saveDocumentSurgical(mountedPathRef.current ?? undefined);
    setFindActiveIndex(-1);
  }, [findQuery, findCaseSensitive, findReplaceText, flushEditorToStore]);

  const handleCloseFind = useCallback(() => {
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        effects: setFindHighlightsEffect.of(null),
      });
      view.focus();
    }
    closeInPageFind();
  }, [closeInPageFind]);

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
      <OverlayScrollbar
        getScrollElement={() =>
          viewRef.current?.scrollDOM ??
          hostRef.current?.querySelector<HTMLElement>('.cm-scroller') ??
          null
        }
      />
      <SourceOutlineHost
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
