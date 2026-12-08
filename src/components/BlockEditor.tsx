import React, { useCallback, useEffect, useRef } from 'react';
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  type Extension,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  drawSelection,
  keymap,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import hljs, {
  ensureHljsLanguage,
  isSupportedHljsLanguage,
  normalizeHljsLanguage,
} from '../editor/hljs';

const hljsLanguageLoadedEffect = StateEffect.define<null>();
const hljsRefreshEffect = StateEffect.define<null>();

export type BlockVisualKind =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'code'
  | 'blockquote'
  | 'callout'
  | 'list'
  | 'table'
  | 'hr';

export interface BlockEditorProps {
  initialText: string;
  blockKind: BlockVisualKind;
  lineEnding: '\r\n' | '\n';
  minHeight?: number;
  clickCoords?: { x: number; y: number } | null;
  errorMessage?: string | null;
  isSaving?: boolean;
  /** Returns false if persistence failed so the editor stays open with draft preserved. */
  onCommit: (nextText: string) => boolean | void | Promise<boolean | void>;
  onCancel: () => void;
  /** Notifies parent when the editor has uncommitted draft text or active IME composition. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Optional ref receiving an imperative commit function (resolves true if safe to leave). */
  commitRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
}

const HEADING_LINE_CLASSES: Record<string, string> = {
  ATXHeading1: 'beread-be-h1',
  SetextHeading1: 'beread-be-h1',
  ATXHeading2: 'beread-be-h2',
  SetextHeading2: 'beread-be-h2',
  ATXHeading3: 'beread-be-h3',
  ATXHeading4: 'beread-be-h4',
  ATXHeading5: 'beread-be-h5',
  ATXHeading6: 'beread-be-h6',
};

const MUTED_SYNTAX_NODES = new Set([
  'HeaderMark',
  'EmphasisMark',
  'CodeMark',
  'LinkMark',
  'QuoteMark',
  'ListMark',
  'StrikethroughMark',
  'TaskMarker',
  'TableDelimiter',
  'CodeInfo',
  'HorizontalRule',
]);

const MAX_HLJS_CHARS = 50_000;
const LARGE_CODE_DEBOUNCE_CHARS = 2048;
const LARGE_CODE_DEBOUNCE_MS = 120;
const FENCE_LINE_START_RE = /^ {0,3}(?:`{3,}|~{3,})/;

function decodedEntityLength(str: string, start: number, end: number): number {
  let len = 0;
  let i = start;
  while (i < end) {
    if (str.charCodeAt(i) === 38 /* & */) {
      const semi = str.indexOf(';', i + 1);
      if (semi !== -1 && semi < end && semi - i <= 12) {
        const entity = str.slice(i + 1, semi);
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const cp = parseInt(entity.slice(2), 16);
          len += Number.isFinite(cp) && cp > 0xffff ? 2 : 1;
        } else if (entity.startsWith('#')) {
          const cp = parseInt(entity.slice(1), 10);
          len += Number.isFinite(cp) && cp > 0xffff ? 2 : 1;
        } else {
          len += 1;
        }
        i = semi + 1;
        continue;
      }
    }
    len += 1;
    i += 1;
  }
  return len;
}

function lastNonEmpty(stack: string[]): string {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]) return stack[i];
  }
  return '';
}

function collectHljsDecorations(
  code: string,
  language: string,
  baseOffset: number,
  maxOffset: number,
  out: Range<Decoration>[],
  onMissingLanguage?: (lang: string) => void
): void {
  if (!code || code.length > MAX_HLJS_CHARS) {
    return;
  }
  const resolvedLang = hljs.getLanguage(language)
    ? language
    : normalizeHljsLanguage(language);
  if (!resolvedLang) {
    return;
  }
  if (!hljs.getLanguage(resolvedLang)) {
    if (isSupportedHljsLanguage(language)) {
      onMissingLanguage?.(resolvedLang);
    }
    return;
  }
  try {
    const highlighted = hljs.highlight(code, {
      language: resolvedLang,
      ignoreIllegals: true,
    }).value;
    const classStack: string[] = [];
    let pos = 0;
    let docOffset = baseOffset;

    while (pos < highlighted.length && docOffset < maxOffset) {
      if (highlighted.charCodeAt(pos) === 60 /* < */) {
        const gt = highlighted.indexOf('>', pos + 1);
        if (gt === -1) break;
        const tag = highlighted.slice(pos + 1, gt);
        if (tag.startsWith('/')) {
          if (classStack.length > 0) classStack.pop();
        } else {
          const clsMatch = tag.match(/class="([^"]+)"/);
          classStack.push(clsMatch ? clsMatch[1] : '');
        }
        pos = gt + 1;
      } else {
        const nextLt = highlighted.indexOf('<', pos);
        const end = nextLt === -1 ? highlighted.length : nextLt;
        const decodedLen = decodedEntityLength(highlighted, pos, end);
        const activeClass = lastNonEmpty(classStack);
        if (activeClass && decodedLen > 0) {
          const from = docOffset;
          const to = Math.min(maxOffset, docOffset + decodedLen);
          if (to > from) {
            out.push(Decoration.mark({ class: activeClass }).range(from, to));
          }
        }
        docOffset += decodedLen;
        pos = end;
      }
    }
  } catch {
    // Gracefully skip highlighting on malformed snippets
  }
}

function buildMarkdownDecorations(
  view: EditorView,
  onMissingLanguage?: (lang: string) => void
): DecorationSet {
  const doc = view.state.doc;
  const tree = syntaxTree(view.state);
  const ranges: Range<Decoration>[] = [];
  const seenHeadingLines = new Set<number>();
  const seenCodeLines = new Set<number>();
  const highlightedFences = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;

        const headingClass = HEADING_LINE_CLASSES[name];
        if (headingClass) {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            if (!seenHeadingLines.has(line.from)) {
              seenHeadingLines.add(line.from);
              ranges.push(
                Decoration.line({ class: headingClass }).range(line.from)
              );
            }
          }
          return;
        }

        if (MUTED_SYNTAX_NODES.has(name)) {
          if (node.from < node.to) {
            ranges.push(
              Decoration.mark({ class: 'beread-be-mark' }).range(
                node.from,
                node.to
              )
            );
          }
          return;
        }

        if (name === 'StrongEmphasis' && node.from < node.to) {
          ranges.push(
            Decoration.mark({ class: 'beread-be-strong' }).range(
              node.from,
              node.to
            )
          );
          return;
        }

        if (name === 'Emphasis' && node.from < node.to) {
          ranges.push(
            Decoration.mark({ class: 'beread-be-em' }).range(node.from, node.to)
          );
          return;
        }

        if (name === 'Strikethrough' && node.from < node.to) {
          ranges.push(
            Decoration.mark({ class: 'beread-be-del' }).range(
              node.from,
              node.to
            )
          );
          return;
        }

        if (name === 'InlineCode' && node.from < node.to) {
          ranges.push(
            Decoration.mark({ class: 'beread-be-inline-code' }).range(
              node.from,
              node.to
            )
          );
          return;
        }

        if (name === 'URL' && node.from < node.to) {
          ranges.push(
            Decoration.mark({ class: 'beread-be-url' }).range(
              node.from,
              node.to
            )
          );
          return;
        }

        if (name === 'FencedCode' || name === 'CodeBlock') {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
          // Only decorate lines inside the current visible range; a large code
          // block would otherwise get a decoration per line on every keystroke.
          const visStart = Math.max(startLine, doc.lineAt(from).number);
          const visEnd = Math.min(endLine, doc.lineAt(Math.max(from, to - 1)).number);
          for (let ln = visStart; ln <= visEnd; ln++) {
            const line = doc.line(ln);
            if (!seenCodeLines.has(line.from)) {
              seenCodeLines.add(line.from);
              ranges.push(
                Decoration.line({ class: 'beread-be-code-line' }).range(
                  line.from
                )
              );
            }
          }

          if (name === 'FencedCode' && !highlightedFences.has(node.from)) {
            highlightedFences.add(node.from);
            const openLine = doc.line(startLine);
            const openMatch = openLine.text.match(
              /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/
            );
            const lang = openMatch?.[2]?.trim() ?? '';
            if (lang && startLine < endLine) {
              const lastLine = doc.line(endLine);
              const hasCloseFence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(
                lastLine.text
              );
              const codeStart = openLine.to + 1;
              const codeEnd = hasCloseFence
                ? Math.max(codeStart, lastLine.from - 1)
                : node.to;
              if (codeStart < codeEnd) {
                const codeBody = doc.sliceString(codeStart, codeEnd);
                collectHljsDecorations(
                  codeBody,
                  lang,
                  codeStart,
                  codeEnd,
                  ranges,
                  onMissingLanguage
                );
              }
            }
          }
        }
      },
    });
  }

  return Decoration.set(ranges, true);
}

function resolveEnclosingLargeFencedCode(
  state: EditorState,
  from: number,
  to: number
): { codeStart: number; codeEnd: number } | null {
  const doc = state.doc;
  if (doc.length === 0) return null;
  const clampedFrom = Math.max(0, Math.min(from, doc.length));
  const tree = syntaxTree(state);

  let fenceNode: { from: number; to: number } | null = null;
  for (const side of [1, -1] as const) {
    let cur = tree.resolveInner(clampedFrom, side);
    while (cur) {
      if (cur.name === 'FencedCode' && cur.from <= from && to <= cur.to) {
        fenceNode = { from: cur.from, to: cur.to };
        break;
      }
      if (!cur.parent) break;
      cur = cur.parent;
    }
    if (fenceNode) break;
  }
  if (!fenceNode) return null;

  const startLine = doc.lineAt(fenceNode.from).number;
  const endLine = doc.lineAt(Math.max(fenceNode.from, fenceNode.to - 1)).number;
  if (startLine >= endLine) return null;

  const openLine = doc.line(startLine);
  const openMatch = openLine.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/);
  const lang = openMatch?.[2]?.trim() ?? '';
  if (!lang) return null;

  const lastLine = doc.line(endLine);
  const hasCloseFence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(lastLine.text);
  const codeStart = openLine.to + 1;
  const codeEnd = hasCloseFence
    ? Math.max(codeStart, lastLine.from - 1)
    : fenceNode.to;

  return { codeStart, codeEnd };
}

function isEditInsideLargeFencedCode(update: ViewUpdate): boolean {
  const oldDoc = update.startState.doc;
  const newDoc = update.state.doc;
  if (newDoc.length <= LARGE_CODE_DEBOUNCE_CHARS) {
    return false;
  }

  let hasChange = false;
  let valid = true;

  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!valid) return;
    hasChange = true;

    const oldFence = resolveEnclosingLargeFencedCode(
      update.startState,
      fromA,
      toA
    );
    const newFence = resolveEnclosingLargeFencedCode(update.state, fromB, toB);
    if (!oldFence || !newFence) {
      valid = false;
      return;
    }

    if (
      newFence.codeEnd - newFence.codeStart <= LARGE_CODE_DEBOUNCE_CHARS ||
      fromA < oldFence.codeStart ||
      toA > oldFence.codeEnd ||
      fromB < newFence.codeStart ||
      toB > newFence.codeEnd
    ) {
      valid = false;
      return;
    }

    const oldStartLn = oldDoc.lineAt(fromA).number;
    const oldEndLn = oldDoc.lineAt(toA).number;
    for (let ln = oldStartLn; ln <= oldEndLn; ln++) {
      if (FENCE_LINE_START_RE.test(oldDoc.line(ln).text)) {
        valid = false;
        return;
      }
    }

    const newStartLn = newDoc.lineAt(fromB).number;
    const newEndLn = newDoc.lineAt(toB).number;
    for (let ln = newStartLn; ln <= newEndLn; ln++) {
      if (FENCE_LINE_START_RE.test(newDoc.line(ln).text)) {
        valid = false;
        return;
      }
    }
  });

  return hasChange && valid;
}

const markdownDecorationPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private destroyed = false;
    private hljsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly requestedLangs = new Set<string>();
    private readonly view: EditorView;
    private clearHljsDebounceTimer(): void {
      if (this.hljsDebounceTimer !== null) {
        clearTimeout(this.hljsDebounceTimer);
        this.hljsDebounceTimer = null;
      }
    }
    private scheduleHljsRefresh(): void {
      this.clearHljsDebounceTimer();
      this.hljsDebounceTimer = setTimeout(() => {
        this.hljsDebounceTimer = null;
        if (!this.destroyed) {
          this.view.dispatch({
            effects: hljsRefreshEffect.of(null),
          });
        }
      }, LARGE_CODE_DEBOUNCE_MS);
    }
    private readonly handleMissingLanguage = (lang: string) => {
      if (this.destroyed || this.requestedLangs.has(lang)) {
        return;
      }
      this.requestedLangs.add(lang);
      void ensureHljsLanguage(lang).then((loaded) => {
        if (loaded && !this.destroyed) {
          this.view.dispatch({
            effects: hljsLanguageLoadedEffect.of(null),
          });
        }
      });
    };
    constructor(view: EditorView) {
      this.view = view;
      this.decorations = buildMarkdownDecorations(
        view,
        this.handleMissingLanguage
      );
    }
    update(update: ViewUpdate) {
      const hljsLoaded = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(hljsLanguageLoadedEffect))
      );
      const hljsRefresh = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(hljsRefreshEffect))
      );
      if (
        update.docChanged &&
        !hljsLoaded &&
        !hljsRefresh &&
        !update.viewportChanged &&
        isEditInsideLargeFencedCode(update)
      ) {
        this.decorations = this.decorations.map(update.changes);
        this.scheduleHljsRefresh();
        return;
      }
      const treeChanged =
        syntaxTree(update.startState) !== syntaxTree(update.state);
      if (
        this.hljsDebounceTimer !== null &&
        !update.docChanged &&
        !update.viewportChanged &&
        !hljsLoaded &&
        !hljsRefresh &&
        treeChanged
      ) {
        return;
      }
      if (
        update.docChanged ||
        update.viewportChanged ||
        hljsLoaded ||
        hljsRefresh ||
        treeChanged
      ) {
        this.clearHljsDebounceTimer();
        this.decorations = buildMarkdownDecorations(
          update.view,
          this.handleMissingLanguage
        );
      }
    }
    destroy() {
      this.destroyed = true;
      this.clearHljsDebounceTimer();
      this.requestedLangs.clear();
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

const blockEditorBaseTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
  },
  '.cm-scroller': {
    overflow: 'visible',
    fontFamily: 'inherit',
    lineHeight: 'inherit',
  },
  '.cm-content': {
    padding: '0',
    caretColor: 'var(--beread-accent-primary)',
    minHeight: 'inherit',
  },
  '.cm-line': {
    padding: '0',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--beread-doc-selection, var(--beread-selection)) !important',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--beread-accent-primary)',
    borderLeftWidth: '1.5px',
  },
});

export const BlockEditor: React.FC<BlockEditorProps> = ({
  initialText,
  blockKind,
  lineEnding,
  minHeight,
  clickCoords,
  errorMessage,
  isSaving = false,
  onCommit,
  onCancel,
  onDirtyChange,
  commitRef,
}) => {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const tearingDownRef = useRef(false);
  const editableCompRef = useRef(new Compartment());

  const initialTextRef = useRef(initialText);
  const onCommitRef = useRef(onCommit);
  const onCancelRef = useRef(onCancel);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const errorMessageRef = useRef(errorMessage);
  const isComposingRef = useRef(false);
  const settledRef = useRef(false);
  const committingRef = useRef(false);
  const commitPromiseRef = useRef<Promise<boolean> | null>(null);
  const commitAfterCompositionRef = useRef(false);
  const imeFlushPromiseRef = useRef<Promise<boolean> | null>(null);
  const imeFlushResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const imeFlushTimerRef = useRef<number | null>(null);

  initialTextRef.current = initialText;
  onCommitRef.current = onCommit;
  onCancelRef.current = onCancel;
  onDirtyChangeRef.current = onDirtyChange;
  errorMessageRef.current = errorMessage;

  const commitCurrentDoc = useCallback(
    (options?: { forceFlushIme?: boolean }): Promise<boolean> => {
      if (commitPromiseRef.current) {
        return commitPromiseRef.current;
      }
      const view = viewRef.current;
      if (!view || settledRef.current) return Promise.resolve(true);
      if (isComposingRef.current || view.composing) {
        if (options?.forceFlushIme) {
          commitAfterCompositionRef.current = true;
          if (!imeFlushPromiseRef.current) {
            imeFlushPromiseRef.current = new Promise<boolean>((resolve) => {
              imeFlushResolveRef.current = resolve;
              imeFlushTimerRef.current = window.setTimeout(() => {
                imeFlushTimerRef.current = null;
                const pendingResolve = imeFlushResolveRef.current;
                if (!pendingResolve) return;
                imeFlushResolveRef.current = null;
                imeFlushPromiseRef.current = null;
                isComposingRef.current = false;
                commitAfterCompositionRef.current = false;
                if (tearingDownRef.current || settledRef.current) {
                  pendingResolve(settledRef.current);
                  return;
                }
                void commitCurrentDoc().then(pendingResolve);
              }, 80);
            });
            // Blurring the editable content prompts WebKit/browsers to end IME
            // composition and fire compositionend with the finalized text.
            view.contentDOM.blur();
          }
          return imeFlushPromiseRef.current;
        }
        return Promise.resolve(false);
      }

      const nextText = view.state.sliceDoc();
      if (nextText === initialTextRef.current) {
        settledRef.current = true;
        onCancelRef.current();
        return Promise.resolve(true);
      }

      committingRef.current = true;
      // Lock the editor while the write is in flight so later typing can't be
      // silently dropped when the save completes and the editor closes.
      view.dispatch({
        effects: editableCompRef.current.reconfigure(
          EditorView.editable.of(false)
        ),
      });
      const unlock = () => {
        viewRef.current?.dispatch({
          effects: editableCompRef.current.reconfigure(
            EditorView.editable.of(true)
          ),
        });
      };
      const promise = Promise.resolve(onCommitRef.current(nextText))
        .then((result) => {
          committingRef.current = false;
          commitPromiseRef.current = null;
          if (result === false) {
            unlock();
            return false;
          }
          settledRef.current = true;
          return true;
        })
        .catch(() => {
          committingRef.current = false;
          commitPromiseRef.current = null;
          unlock();
          return false;
        });
      commitPromiseRef.current = promise;
      return promise;
    },
    []
  );

  useEffect(() => {
    if (!commitRef) return;
    commitRef.current = () => {
      if (errorMessageRef.current) return Promise.resolve(false);
      return commitCurrentDoc({ forceFlushIme: true });
    };
    return () => {
      commitRef.current = null;
    };
  }, [commitRef, commitCurrentDoc]);

  const cancelEditing = useCallback(() => {
    if (settledRef.current) return;
    settledRef.current = true;
    commitAfterCompositionRef.current = false;
    if (imeFlushTimerRef.current !== null) {
      window.clearTimeout(imeFlushTimerRef.current);
      imeFlushTimerRef.current = null;
    }
    const pendingResolve = imeFlushResolveRef.current;
    imeFlushResolveRef.current = null;
    imeFlushPromiseRef.current = null;
    pendingResolve?.(true);
    onCancelRef.current();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    settledRef.current = false;
    committingRef.current = false;
    commitPromiseRef.current = null;
    commitAfterCompositionRef.current = false;
    isComposingRef.current = false;
    tearingDownRef.current = false;

    const extensions: Extension[] = [
      drawSelection(),
      history(),
      editableCompRef.current.of(EditorView.editable.of(true)),
      EditorView.lineWrapping,
      blockEditorBaseTheme,
      EditorView.contentAttributes.of({
        spellcheck: 'false',
        autocorrect: 'off',
        autocapitalize: 'off',
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const isDirty =
            isComposingRef.current ||
            update.state.sliceDoc() !== initialTextRef.current;
          onDirtyChangeRef.current?.(isDirty);
        }
      }),
      EditorView.domEventHandlers({
        compositionstart: () => {
          isComposingRef.current = true;
          commitAfterCompositionRef.current = false;
          onDirtyChangeRef.current?.(true);
          return false;
        },
        compositionend: (_event, view) => {
          isComposingRef.current = false;
          onDirtyChangeRef.current?.(
            view.state.sliceDoc() !== initialTextRef.current
          );
          const focusLeftEditor =
            typeof document !== 'undefined' &&
            (!document.activeElement ||
              !wrapperRef.current?.contains(document.activeElement));
          if (commitAfterCompositionRef.current || focusLeftEditor) {
            commitAfterCompositionRef.current = false;
            if (imeFlushTimerRef.current !== null) {
              window.clearTimeout(imeFlushTimerRef.current);
              imeFlushTimerRef.current = null;
            }
            const pendingResolve = imeFlushResolveRef.current;
            imeFlushResolveRef.current = null;
            imeFlushPromiseRef.current = null;
            queueMicrotask(() => {
              if (
                tearingDownRef.current ||
                settledRef.current ||
                errorMessageRef.current
              ) {
                pendingResolve?.(settledRef.current);
                return;
              }
              void commitCurrentDoc().then((ok) => {
                pendingResolve?.(ok);
              });
            });
          }
          return false;
        },
      }),
      Prec.highest(
        keymap.of([
          {
            key: 'Escape',
            run: (view) => {
              if (isComposingRef.current || view.composing) {
                return false;
              }
              cancelEditing();
              return true;
            },
          },
          {
            key: 'Mod-Enter',
            run: (view) => {
              if (isComposingRef.current || view.composing) {
                return false;
              }
              void commitCurrentDoc();
              return true;
            },
          },
          {
            key: 'Mod-s',
            run: (view) => {
              if (isComposingRef.current || view.composing) {
                return false;
              }
              void commitCurrentDoc();
              return true;
            },
          },
        ])
      ),
      keymap.of([...defaultKeymap, ...historyKeymap]),
    ];

    if (lineEnding === '\r\n') {
      extensions.push(EditorState.lineSeparator.of('\r\n'));
    }

    extensions.push(
      markdown({ base: markdownLanguage }),
      markdownDecorationPlugin
    );

    const state = EditorState.create({
      doc: initialText,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    // Focus immediately and place caret near double-click coordinates if available.
    view.focus();
    const docLen = view.state.doc.length;
    let anchor = docLen;
    if (clickCoords) {
      const pos = view.posAtCoords(clickCoords);
      if (pos !== null && pos >= 0 && pos <= docLen) {
        anchor = pos;
      }
    }
    view.dispatch({ selection: { anchor } });

    return () => {
      // Destroying a focused view fires a blur; mark it so the blur handler
      // does not treat teardown as "clicked outside → commit and close".
      tearingDownRef.current = true;
      commitAfterCompositionRef.current = false;
      if (imeFlushTimerRef.current !== null) {
        window.clearTimeout(imeFlushTimerRef.current);
        imeFlushTimerRef.current = null;
      }
      const pendingResolve = imeFlushResolveRef.current;
      imeFlushResolveRef.current = null;
      imeFlushPromiseRef.current = null;
      pendingResolve?.(settledRef.current);
      onDirtyChangeRef.current?.(false);
      view.destroy();
      viewRef.current = null;
    };
    // Mount once per edited block instance; key on ReadingSurface remounts if block changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleWrapperBlur = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      if (tearingDownRef.current || !viewRef.current) {
        return;
      }
      const nextTarget = e.relatedTarget as Node | null;
      if (nextTarget && wrapperRef.current?.contains(nextTarget)) {
        return;
      }
      if (isComposingRef.current || viewRef.current?.composing) {
        // In WebKit, blur can fire before compositionend; mark pending commit
        // so compositionend flushes the finalized text once composition ends.
        commitAfterCompositionRef.current = true;
        return;
      }
      if (errorMessageRef.current) {
        return;
      }
      void commitCurrentDoc();
    },
    [commitCurrentDoc]
  );

  const kindClass = `is-${blockKind}`;
  const editorClassName = [
    'beread-block-editor',
    kindClass,
    errorMessage ? 'has-error' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={wrapperRef}
      className={editorClassName}
      onBlur={handleWrapperBlur}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        ref={hostRef}
        className="beread-block-editor-cm"
        style={minHeight ? { minHeight: `${minHeight}px` } : undefined}
      />
      <div className="beread-block-editor-hint" aria-hidden="true">
        Esc 取消 · ⌘↵ 保存
      </div>
      {errorMessage && (
        <div className="beread-block-editor-error" role="alert">
          <span className="beread-block-editor-error-text">{errorMessage}</span>
          <div className="beread-block-editor-error-actions">
            <button
              type="button"
              className="beread-block-editor-error-btn is-retry"
              disabled={isSaving}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                void commitCurrentDoc();
              }}
            >
              {isSaving ? '保存中…' : '重试'}
            </button>
            <button
              type="button"
              className="beread-block-editor-error-btn"
              disabled={isSaving}
              onMouseDown={(e) => e.preventDefault()}
              onClick={cancelEditing}
            >
              放弃
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default BlockEditor;
