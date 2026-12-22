import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { isRecoveredCompositionEnd, settleComposition } from '../utils/compositionRecovery';

/** CodeMirror side of `utils/compositionRecovery`, shared by the Live Preview and Source editors. */
export const compositionRecoveryExtension: Extension = [
  ViewPlugin.define((view) => {
    // Bubble listener on the outer element, so it runs after CodeMirror's own compositionend handler.
    const onCompositionEnd = (event: Event) => {
      if (!isRecoveredCompositionEnd(event)) return;
      // CodeMirror ignores the first Safari key after compositionend; here that key is a real one.
      const { inputState } = view as unknown as { inputState?: { compositionPendingKey?: boolean } };
      if (inputState) inputState.compositionPendingKey = false;
    };
    view.dom.addEventListener('compositionend', onCompositionEnd);
    return { destroy: () => view.dom.removeEventListener('compositionend', onCompositionEnd) };
  }),
  // Clicking another line abandons the composition without any further input event.
  EditorView.updateListener.of((update) => {
    if (!update.view.compositionStarted || !update.transactions.some((tr) => tr.isUserEvent('select.pointer'))) return;
    const { doc } = update.state;
    const before = doc.lineAt(update.changes.mapPos(update.startState.selection.main.head)).number;
    if (doc.lineAt(update.state.selection.main.head).number !== before) settleComposition();
  }),
];
