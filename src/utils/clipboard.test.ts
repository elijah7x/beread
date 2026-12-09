import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/bridge', () => ({
  isTauriRuntime: vi.fn(() => false),
}));

import * as bridge from '../services/bridge';
import { copyRichHtmlToClipboard, copyTextToClipboard } from './clipboard';

describe('copyTextToClipboard', () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    'clipboard'
  );
  const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(
    document,
    'execCommand'
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(false);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: Clipboard }).clipboard;
    }

    if (originalExecCommandDescriptor) {
      Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
    } else {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('uses navigator.clipboard.writeText when available and succeeds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    const result = await copyTextToClipboard('notes/welcome.md');

    expect(result).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('notes/welcome.md');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('falls back to hidden textarea + document.execCommand("copy") when navigator.clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });

    let copiedValue = '';
    const execCommand = vi.fn((command: string) => {
      if (command === 'copy') {
        const textarea = document.body.querySelector('textarea');
        copiedValue = textarea?.value ?? '';
        return true;
      }
      return false;
    });
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    const result = await copyTextToClipboard('/vault/notes/welcome.md');

    expect(result).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copiedValue).toBe('/vault/notes/welcome.md');
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('falls back to document.execCommand("copy") when navigator.clipboard is unavailable and returns false on failure', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    const result = await copyTextToClipboard('notes/fail.md');

    expect(result).toBe(false);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.body.querySelector('textarea')).toBeNull();
  });
});

describe('copyRichHtmlToClipboard', () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    'clipboard'
  );
  const originalClipboardItemDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'ClipboardItem'
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(bridge.isTauriRuntime).mockReturnValue(false);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: Clipboard }).clipboard;
    }

    if (originalClipboardItemDescriptor) {
      Object.defineProperty(
        globalThis,
        'ClipboardItem',
        originalClipboardItemDescriptor
      );
    } else {
      delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    }
  });

  it('writes HTML and plain text via navigator.clipboard.write when ClipboardItem is available', async () => {
    class MockClipboardItem {
      readonly items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    Object.defineProperty(globalThis, 'ClipboardItem', {
      value: MockClipboardItem,
      configurable: true,
      writable: true,
    });

    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { write, writeText },
      configurable: true,
      writable: true,
    });

    const ok = await copyRichHtmlToClipboard('<p>Hello</p>', 'Hello');

    expect(ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('falls back to copyTextToClipboard when rich clipboard write fails', async () => {
    class MockClipboardItem {
      readonly items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    Object.defineProperty(globalThis, 'ClipboardItem', {
      value: MockClipboardItem,
      configurable: true,
      writable: true,
    });

    const write = vi.fn().mockRejectedValue(new Error('Unsupported'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { write, writeText },
      configurable: true,
      writable: true,
    });

    const ok = await copyRichHtmlToClipboard('<p>Fallback</p>', 'Fallback');

    expect(ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('Fallback');
  });
});
