import { isComposingKeyboardEvent } from './overlayUtils';

/**
 * WebKit silently cancels an input-method composition when DOM next to the composed text is replaced
 * (CodeMirror re-inserts inline widgets such as `<br>` or math on every edit of their line). No
 * `compositionend` follows and the chosen text arrives as a plain `insertText`, so any code that pairs
 * compositionstart/compositionend believes the user is still composing: keys are swallowed and saving
 * is held back.
 *
 * This watches every composition in the window and, once the browser itself reports non-composing input,
 * dispatches the missing `compositionend` at the element that was composing.
 */

/** Leaves time for a regular `compositionend` and for editors to read the inserted text. */
const SETTLE_MS = 30;
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn']);

const recoveredEvents = new WeakSet<Event>();
/** `composedPath()` of the open composition, innermost first. */
let openPath: EventTarget[] | null = null;
let settleTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * True for a `compositionend` dispatched by this module. The composition ended some time ago, so the
 * "ignore Enter right after compositionend" guards must not apply.
 */
export function isRecoveredCompositionEnd(event: Event): boolean {
  return recoveredEvents.has(event);
}

function closeOpenComposition(): void {
  clearTimeout(settleTimer);
  const path = openPath;
  openPath = null;
  // The composing node may have been removed; its closest surviving ancestor holds the listeners.
  const target = path?.find((node) => node instanceof Node && node.isConnected);
  if (!target) return;
  const event = new CompositionEvent('compositionend', { bubbles: true, composed: true });
  recoveredEvents.add(event);
  target.dispatchEvent(event);
}

/** Closes the open composition shortly, unless the browser ends it or a new one starts first. */
export function settleComposition(): void {
  clearTimeout(settleTimer);
  if (openPath) settleTimer = setTimeout(closeOpenComposition, SETTLE_MS);
}

function handleCompositionStart(event: Event): void {
  const path = event.composedPath();
  if (openPath && openPath[0] !== path[0]) closeOpenComposition();
  clearTimeout(settleTimer);
  openPath = path;
}

function handleCompositionEnd(): void {
  clearTimeout(settleTimer);
  openPath = null;
}

function handleKeyDown(event: KeyboardEvent): void {
  if (!openPath || isComposingKeyboardEvent(event) || MODIFIER_KEYS.has(event.key)) return;
  closeOpenComposition();
}

function handleInput(event: Event): void {
  const { inputType, isComposing } = event as InputEvent;
  if (!openPath || isComposing || !inputType || /composition/i.test(inputType)) return;
  settleComposition();
}

/** Installs the window listeners once; capture phase, so recovery runs before any other key handler. */
export function installCompositionRecovery(): () => void {
  window.addEventListener('compositionstart', handleCompositionStart, true);
  window.addEventListener('compositionend', handleCompositionEnd, true);
  window.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('input', handleInput, true);
  window.addEventListener('paste', settleComposition, true);
  window.addEventListener('focusout', settleComposition, true);
  window.addEventListener('blur', settleComposition);
  return () => {
    handleCompositionEnd();
    window.removeEventListener('compositionstart', handleCompositionStart, true);
    window.removeEventListener('compositionend', handleCompositionEnd, true);
    window.removeEventListener('keydown', handleKeyDown, true);
    window.removeEventListener('input', handleInput, true);
    window.removeEventListener('paste', settleComposition, true);
    window.removeEventListener('focusout', settleComposition, true);
    window.removeEventListener('blur', settleComposition);
  };
}
