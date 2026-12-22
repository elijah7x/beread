import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import { useVaultStore } from '../stores/vaultStore';
import type { HtmlBlockSlice, SurgicalPatchRequest } from '../types';
import { parseHtmlBlockBindings } from './astParser';
import {
  computeShadowCaretBox,
  HtmlBlockElement,
  SHADOW_EDIT_CSS,
  SHADOW_OBSIDIAN_BRIDGE_CSS,
} from './HtmlBlockElement';
import { estimateHtmlBlockHeight } from './htmlHeightEstimate';
import { utf8ByteLength } from './offsetMapper';
import { applySurgicalPatchInMemory } from './writeback';

vi.mock('./astParser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./astParser')>();
  return {
    ...actual,
    parseHtmlBlockBindings: vi.fn(actual.parseHtmlBlockBindings),
  };
});

function makeSlice(rawHtml: string, blockId = 'blk-test'): HtmlBlockSlice {
  return {
    blockId,
    fileStartByte: 0,
    fileEndByte: utf8ByteLength(rawHtml),
    startLine: 1,
    endLine: Math.max(1, rawHtml.split('\n').length),
    rawHtml,
  };
}

describe('HtmlBlockElement', () => {
  beforeEach(() => {
    vi.mocked(parseHtmlBlockBindings).mockClear();
    useVaultStore.setState({ statusMessage: null, statusMessageSeq: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('Step 1 & Step 7: dashed border upgrade fast-skip, batched reads/writes, conditional rAF, adoptedStyleSheets fallback', () => {
    it('skips dashed border scanning and rAF entirely when source contains no "dashed"', () => {
      const getComputedSpy = vi.spyOn(window, 'getComputedStyle');
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

      const rawHtml =
        '<div class="card" style="border: 1px solid #ccc; border-radius: 50%; width: 8px; height: 8px;"><p>Hello</p></div>';
      render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-no-dashed'),
          filePath: 'plain.md',
          bridgeCss: shadowBridgeCss,
          editable: false,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      expect(getComputedSpy).not.toHaveBeenCalled();
      expect(rafSpy).not.toHaveBeenCalled();
    });

    it('batches all style reads before DOM writes, upgrades small circular dashed borders pixel-identically, and skips rAF when already resolved', () => {
      const ops: string[] = [];
      const origGetComputed = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        ops.push(`read:${(el as Element).className || (el as Element).tagName}`);
        return origGetComputed(el, pseudo);
      });
      const origAppendChild = Node.prototype.appendChild;
      vi.spyOn(Node.prototype, 'appendChild').mockImplementation(function <
        T extends Node,
      >(this: Node, child: T): T {
        if (
          this instanceof Element &&
          child instanceof Element &&
          child.getAttribute('data-beread-dashed-ring-svg') === '1'
        ) {
          ops.push(`write:${this.className || this.tagName}`);
        }
        return origAppendChild.call(this, child) as T;
      });
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

      const rawHtml = [
        '<div class="timeline">',
        '  <span class="tl-start" style="position:absolute; width:8px; height:8px; border-radius:50%; border:1.5px dashed #8e8e8e;"></span>',
        '  <p class="untouched">Label</p>',
        '  <span class="tl-end" style="width:8px; height:8px; border-radius:50%; border:1.5px dashed var(--text-muted, #8e8e8e);"></span>',
        '</div>',
      ].join('\n');

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-batch-dashed'),
          filePath: 'timeline.md',
          bridgeCss: shadowBridgeCss,
          editable: false,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
      expect(shadow).toBeTruthy();
      if (!shadow) return;

      // Non-dashed elements are not passed to getComputedStyle
      expect(ops.filter((o) => o.startsWith('read:'))).toEqual([
        'read:tl-start',
        'read:tl-end',
      ]);
      // Every read finishes before the first write (no read-write-read layout thrash)
      const lastReadIdx = ops.reduce(
        (acc, op, i) => (op.startsWith('read:') ? i : acc),
        -1
      );
      const firstWriteIdx = ops.findIndex((op) => op.startsWith('write:'));
      expect(firstWriteIdx).toBeGreaterThan(lastReadIdx);
      expect(ops.filter((o) => o.startsWith('write:'))).toEqual([
        'write:tl-start',
        'write:tl-end',
      ]);

      // Already resolved inline candidates do not schedule a rAF second pass
      expect(rafSpy).not.toHaveBeenCalled();

      // Pixel-identical SVG attributes
      const startCircle = shadow.querySelector(
        '.tl-start [data-beread-dashed-ring-svg="1"] circle'
      );
      const endCircle = shadow.querySelector(
        '.tl-end [data-beread-dashed-ring-svg="1"] circle'
      );
      expect(startCircle?.getAttribute('r')).toBe('3.25');
      expect(startCircle?.getAttribute('stroke')).toBe('#8e8e8e');
      expect(startCircle?.getAttribute('stroke-dasharray')).toBe('2.042 2.042');
      expect(endCircle?.getAttribute('stroke')).toBe(
        'var(--text-muted, #8e8e8e)'
      );
    });

    it('runs the rAF second pass only on unresolved candidates without re-walking querySelectorAll("*")', () => {
      const rafCallbacks: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const rawHtml =
        '<div class="wrap"><span class="delayed-dot" style="border-radius:50%; border:1.5px dashed #8e8e8e;"></span><p>Text</p></div>';

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-delayed-dashed'),
          filePath: 'delayed.md',
          bridgeCss: shadowBridgeCss,
          editable: false,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
      const rootEl = shadow?.querySelector('.beread-html-root') as HTMLElement | null;
      const dot = shadow?.querySelector('.delayed-dot') as HTMLElement | null;
      expect(rootEl).not.toBeNull();
      expect(dot).not.toBeNull();
      if (!rootEl || !dot) return;

      // Pass 1 had 0x0 dimensions (no inline px width/height) -> scheduled one rAF
      expect(dot.dataset.bereadDashedRing).toBeUndefined();
      expect(rafCallbacks).toHaveLength(1);

      // Now simulate layout completing before rAF fires
      vi.spyOn(dot, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 8,
        bottom: 8,
        width: 8,
        height: 8,
        toJSON: () => ({}),
      } as DOMRect);

      const qsaSpy = vi.spyOn(rootEl, 'querySelectorAll');
      rafCallbacks[0](16);

      // rAF reused the collected unresolved candidates instead of walking '*' again
      expect(qsaSpy).not.toHaveBeenCalled();
      expect(dot.dataset.bereadDashedRing).toBe('1');
      expect(
        dot.querySelectorAll('[data-beread-dashed-ring-svg="1"]')
      ).toHaveLength(1);
    });

    it('keeps the <style> injection fallback when adoptedStyleSheets is unavailable (macOS 13.0-13.2)', () => {
      const origReplaceSync =
        typeof CSSStyleSheet !== 'undefined'
          ? CSSStyleSheet.prototype.replaceSync
          : undefined;
      if (typeof CSSStyleSheet !== 'undefined') {
        Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', {
          value: undefined,
          configurable: true,
          writable: true,
        });
      }

      try {
        const { container } = render(
          React.createElement(HtmlBlockElement, {
            slice: makeSlice('<div><p>Legacy WebKit</p></div>', 'blk-fallback'),
            filePath: 'legacy.md',
            bridgeCss: '.custom-bridge { color: red; }',
            editable: false,
            onCommitTextEdit: () => {},
            onAskAiForBlock: () => {},
          })
        );

        const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
        const styleEl = shadow?.querySelector('style[data-beread-host-tokens]');
        expect(styleEl).not.toBeNull();
        expect(styleEl?.textContent).toContain(SHADOW_OBSIDIAN_BRIDGE_CSS.trim().slice(0, 30));
        expect(styleEl?.textContent).toContain('.custom-bridge { color: red; }');
      } finally {
        if (typeof CSSStyleSheet !== 'undefined') {
          Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', {
            value: origReplaceSync,
            configurable: true,
            writable: true,
          });
        }
      }
    });
  });

  describe('Step 2: lazy bindings for read-only blocks', () => {
    it('never calls parseHtmlBlockBindings in read-only mode, sanitizes markup, resolves relative images, and builds bindings when editable becomes true', () => {
      const rawHtml = [
        '<div class="card" onclick="alert(1)">',
        '  <script>evil()</script>',
        '  <img src="assets/hero.png" alt="hero">',
        '  <p>Read only content</p>',
        '  <label><input type="checkbox"> Task</label>',
        '</div>',
      ].join('\n');
      const slice = makeSlice(rawHtml, 'blk-lazy');

      const { container, rerender } = render(
        React.createElement(HtmlBlockElement, {
          slice,
          filePath: 'doc.md',
          bridgeCss: shadowBridgeCss,
          editable: false,
          resolveAssetUrl: (src) => `asset://vault/${src}`,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      expect(parseHtmlBlockBindings).not.toHaveBeenCalled();

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot;
      expect(shadow).toBeTruthy();
      if (!shadow) return;

      expect(shadow.querySelector('script')).toBeNull();
      expect(shadow.querySelector('.card')?.getAttribute('onclick')).toBeNull();
      expect(shadow.querySelector('img')?.getAttribute('src')).toBe(
        'asset://vault/assets/hero.png'
      );
      expect(shadow.querySelectorAll('[data-beread-text-id]')).toHaveLength(0);
      expect(shadow.querySelectorAll('[data-beread-checkbox-id]')).toHaveLength(0);

      // Switching editable -> true builds bindings on demand
      rerender(
        React.createElement(HtmlBlockElement, {
          slice,
          filePath: 'doc.md',
          bridgeCss: shadowBridgeCss,
          editable: true,
          resolveAssetUrl: (src) => `asset://vault/${src}`,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      expect(parseHtmlBlockBindings).toHaveBeenCalledTimes(1);
      expect(
        shadow.querySelectorAll('[data-beread-text-id]').length
      ).toBeGreaterThan(0);
      expect(shadow.querySelectorAll('[data-beread-checkbox-id]')).toHaveLength(1);
    });
  });

  describe('Step 3: layout containment without overflow clipping or paint containment', () => {
    it('applies contain: layout on :host in shadowBridge.css and on the shadow host element without paint containment or overflow clipping', () => {
      const rawBridgeCss = fs.readFileSync(
        path.resolve(__dirname, '../styles/shadowBridge.css'),
        'utf8'
      );
      const hostBlockMatch = rawBridgeCss.match(/:host\s*\{[^}]*\}/);
      expect(hostBlockMatch).not.toBeNull();
      const hostCss = hostBlockMatch![0];
      expect(hostCss).toContain('container-type: inline-size;');
      expect(hostCss).toContain('contain: layout;');
      expect(hostCss).not.toMatch(/contain\s*:[^;]*paint/);
      expect(hostCss).not.toMatch(/overflow\s*:\s*(?:hidden|clip)/);

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(
            '<div style="position:fixed;inset:0;z-index:2147483647">Overlay</div>',
            'blk-contain'
          ),
          filePath: 'contain.md',
          bridgeCss: '',
          editable: false,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const host = container.querySelector('.beread-html-shadow-host') as HTMLElement;
      expect(host.style.contain).toBe('layout');
      expect(host.style.overflow).toBe('');
    });
  });

  describe('Step 4: link interception via composedPath()', () => {
    it('intercepts a>img, empty href, fragment-only href, SVG a (href & xlink:href), and <area> in read-only mode', () => {
      const rawHtml = [
        '<div>',
        '  <a class="img-link" href="https://beread.dev/img"><img class="pic" src="https://beread.dev/a.png" alt="pic"></a>',
        '  <a class="empty-link" href="">Empty</a>',
        '  <a class="hash-link" href="#section-2">Jump</a>',
        '  <a class="bare-hash" href="#">Top</a>',
        '  <svg width="20" height="20" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
        '    <a class="svg-href" href="https://beread.dev/svg-href"><circle class="svg-c1" cx="5" cy="5" r="4"/></a>',
        '    <a class="svg-xlink" xlink:href="https://beread.dev/svg-xlink"><rect class="svg-r1" width="6" height="6"/></a>',
        '  </svg>',
        '  <map name="m"><area class="map-area" shape="rect" coords="0,0,10,10" href="https://beread.dev/area"></map>',
        '</div>',
      ].join('\n');

      const opened: string[] = [];
      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-links-ro'),
          filePath: 'links.md',
          bridgeCss: '',
          editable: false,
          onOpenLink: (href) => opened.push(href),
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const click = (selector: string) => {
        const el = shadow.querySelector(selector);
        expect(el, `missing ${selector}`).not.toBeNull();
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
        el!.dispatchEvent(ev);
        return ev;
      };

      expect(click('.pic').defaultPrevented).toBe(true);
      expect(click('.empty-link').defaultPrevented).toBe(true);
      expect(click('.hash-link').defaultPrevented).toBe(true);
      expect(click('.bare-hash').defaultPrevented).toBe(true);
      expect(click('.svg-c1').defaultPrevented).toBe(true);
      expect(click('.svg-r1').defaultPrevented).toBe(true);
      expect(click('.map-area').defaultPrevented).toBe(true);

      expect(opened).toEqual([
        'https://beread.dev/img',
        'https://beread.dev/svg-href',
        'https://beread.dev/svg-xlink',
        'https://beread.dev/area',
      ]);
    });

    it('prevents native navigation for a>img and empty/fragment links in edit mode too', () => {
      const rawHtml =
        '<div><a href="https://beread.dev/img"><img class="pic" src="https://beread.dev/a.png"></a><a class="empty" href=""><span>Empty</span></a></div>';
      const opened: string[] = [];
      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-links-edit'),
          filePath: 'links.md',
          bridgeCss: '',
          editable: true,
          onOpenLink: (href) => opened.push(href),
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const imgClick = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
      shadow.querySelector('.pic')!.dispatchEvent(imgClick);
      expect(imgClick.defaultPrevented).toBe(true);
      expect(opened).toEqual(['https://beread.dev/img']);

      const emptyMetaClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        composed: true,
        metaKey: true,
      });
      shadow.querySelector('.empty [data-beread-text-id]')!.dispatchEvent(emptyMetaClick);
      expect(emptyMetaClick.defaultPrevented).toBe(true);
      expect(opened).toEqual(['https://beread.dev/img']);
    });
  });

  describe('Step 5: external write during editing (draft safety)', () => {
    it('never rebases a modified draft onto an externally updated source, refuses commit via error toast, and allows Esc discard or re-edit against new source', () => {
      const initialHtml = '<div><p>Alpha</p><p>Beta</p></div>';
      const externalHtml = '<div><p>Alpha</p><p>BetaExternal</p></div>';
      const patches: SurgicalPatchRequest[] = [];

      const { container, rerender } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(initialHtml, 'blk-ext-conflict'),
          filePath: 'conflict.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const spanB = shadow.querySelectorAll<HTMLElement>('[data-beread-text-id]')[1];
      const spanBId = spanB.dataset.bereadTextId!;

      // Start editing span B
      spanB.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      spanB.textContent = 'BetaDraft';

      // External write changes the block before user commits
      rerender(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(externalHtml, 'blk-ext-conflict'),
          filePath: 'conflict.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      // Draft remains visible and marked stale; conflict banner appears
      const conflictedSpan = shadow.querySelector(
        `[data-beread-text-id="${spanBId}"]`
      ) as HTMLElement;
      expect(conflictedSpan.textContent).toBe('BetaDraft');
      expect(conflictedSpan.getAttribute('data-beread-stale-draft')).toBe('true');
      expect(container.querySelector('.beread-html-conflict-banner')).not.toBeNull();

      // Blurring refuses commit, emits error via vaultStore toast path, and keeps draft visible
      const prevSeq = useVaultStore.getState().statusMessageSeq;
      conflictedSpan.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(patches).toHaveLength(0);
      expect(conflictedSpan.textContent).toBe('BetaDraft');
      expect(useVaultStore.getState().statusMessageSeq).toBe(prevSeq + 1);
      expect(useVaultStore.getState().statusMessage).toMatch(/CONFLICT|外部/);

      // Re-edit against new source resets to external text and allows clean commit
      const reeditBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('基于新内容重编')
      );
      expect(reeditBtn).toBeDefined();
      fireEvent.click(reeditBtn!);

      expect(conflictedSpan.textContent).toBe('BetaExternal');
      expect(conflictedSpan.getAttribute('data-beread-stale-draft')).toBeNull();
      expect(container.querySelector('.beread-html-conflict-banner')).toBeNull();

      conflictedSpan.textContent = 'BetaReedited';
      conflictedSpan.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      expect(patches).toHaveLength(1);
      expect(patches[0].expectedOldUtf8).toBe('BetaExternal');
      expect(patches[0].newUtf8).toBe('BetaReedited');
      expect(applySurgicalPatchInMemory(externalHtml, patches[0]).nextSource).toBe(
        '<div><p>Alpha</p><p>BetaReedited</p></div>'
      );
    });

    it('lets the user press Escape to discard a conflicted draft and restore the new external text', () => {
      const initialHtml = '<div><p>OldText</p></div>';
      const externalHtml = '<div><p>NewExternalText</p></div>';
      const patches: SurgicalPatchRequest[] = [];

      const { container, rerender } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(initialHtml, 'blk-ext-esc'),
          filePath: 'esc.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const span = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
      span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      span.textContent = 'MyUnsavedDraft';

      rerender(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(externalHtml, 'blk-ext-esc'),
          filePath: 'esc.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      const conflictedSpan = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
      expect(conflictedSpan.textContent).toBe('MyUnsavedDraft');

      // The banner lives in React state, so flush the native-event update.
      act(() => {
        conflictedSpan.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });

      expect(patches).toHaveLength(0);
      expect(conflictedSpan.textContent).toBe('NewExternalText');
      expect(conflictedSpan.getAttribute('data-beread-stale-draft')).toBeNull();
      expect(container.querySelector('.beread-html-conflict-banner')).toBeNull();
    });

    it('preserves an orphaned draft visibly in the conflict banner when an external write removes the edited span', () => {
      const initialHtml = '<div><p>First</p><p>Second</p></div>';
      const externalHtml = '<div><p>OnlyOne</p></div>';

      const { container, rerender } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(initialHtml, 'blk-ext-orphan'),
          filePath: 'orphan.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const secondSpan = shadow.querySelectorAll<HTMLElement>('[data-beread-text-id]')[1];
      secondSpan.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      secondSpan.textContent = 'OrphanedDraftText';

      rerender(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(externalHtml, 'blk-ext-orphan'),
          filePath: 'orphan.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: () => {},
          onAskAiForBlock: () => {},
        })
      );

      const banner = container.querySelector('.beread-html-conflict-banner');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('OrphanedDraftText');

      const discardBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('放弃草稿')
      );
      fireEvent.click(discardBtn!);
      expect(container.querySelector('.beread-html-conflict-banner')).toBeNull();
    });

    it('keeps unsaved raw HTML draft visible and refuses save on external write until reloaded', async () => {
      const initialHtml = '<div><p>Initial</p></div>';
      const externalHtml = '<div><p>External</p></div>';
      const patches: SurgicalPatchRequest[] = [];

      const { container, rerender } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(initialHtml, 'blk-raw-conflict'),
          filePath: 'raw.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('编辑 HTML')
      );
      fireEvent.click(editBtn!);

      const textarea = container.querySelector(
        '.beread-html-raw-textarea'
      ) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: '<div><p>RawDraft</p></div>' },
      });

      rerender(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(externalHtml, 'blk-raw-conflict'),
          filePath: 'raw.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            patches.push(patch);
          },
          onAskAiForBlock: () => {},
        })
      );

      // Draft is preserved instead of overwritten by externalHtml
      expect(
        (container.querySelector('.beread-html-raw-textarea') as HTMLTextAreaElement)
          .value
      ).toBe('<div><p>RawDraft</p></div>');

      // Saving refuses commit and emits conflict error toast
      const prevSeq = useVaultStore.getState().statusMessageSeq;
      fireEvent.click(
        container.querySelector('.beread-html-raw-btn.is-save') as HTMLButtonElement
      );
      await Promise.resolve();
      expect(patches).toHaveLength(0);
      expect(useVaultStore.getState().statusMessageSeq).toBe(prevSeq + 1);
      expect(useVaultStore.getState().statusMessage).toMatch(/CONFLICT/);

      // Reload latest content and save cleanly against new source
      const reloadBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('加载最新内容重编')
      );
      fireEvent.click(reloadBtn!);
      expect(
        (container.querySelector('.beread-html-raw-textarea') as HTMLTextAreaElement)
          .value
      ).toBe(externalHtml);
    });
  });

  describe('Step 6: checkbox commit returning false rollback', () => {
    it('restores previous checked state and bindings when onCommitTextEdit returns false synchronously or resolves to false', async () => {
      const rawHtml = '<div><label><input type="checkbox"> Item A</label></div>';
      let mode: 'sync-false' | 'async-false' | 'ok' = 'sync-false';
      const committed: SurgicalPatchRequest[] = [];

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-cb-false'),
          filePath: 'cb.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: (patch) => {
            if (mode === 'sync-false') return false;
            if (mode === 'async-false') return Promise.resolve(false);
            committed.push(patch);
            return true;
          },
          onAskAiForBlock: () => {},
        })
      );

      const shadow = container.querySelector('.beread-html-shadow-host')?.shadowRoot!;
      const input = shadow.querySelector(
        'input[data-beread-checkbox-id]'
      ) as HTMLInputElement;
      expect(input.checked).toBe(false);

      // 1. Synchronous return false -> immediate rollback
      input.checked = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      expect(input.checked).toBe(false);

      // 2. Async Promise.resolve(false) -> rollback after microtask
      mode = 'async-false';
      input.checked = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      expect(input.checked).toBe(false);

      // 3. Subsequent valid commit still has unshifted original byte offsets
      mode = 'ok';
      input.checked = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      expect(input.checked).toBe(true);
      expect(committed).toHaveLength(1);
      expect(applySurgicalPatchInMemory(rawHtml, committed[0]).nextSource).toBe(
        '<div><label><input type="checkbox" checked> Item A</label></div>'
      );
    });
  });

  describe('Step 7: synchronous layout mount, structural height estimate, and isolated shadow caret', () => {
    it('populates Shadow DOM before firing onContentMounted and isolates .beread-shadow-caret outside .beread-html-root', () => {
      const rawHtml =
        '<div style="display:flex;align-items:baseline;gap:14px;"><span style="width:36px;">标签</span><div style="flex:1;font-size:12.5px;line-height:1.8;">第一行长文本自动换行后第二行光标保持字高对齐。</div></div>';
      let shadowPopulatedAtMountCallback = false;

      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-sync-caret'),
          filePath: 'caret.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: () => true,
          onAskAiForBlock: () => {},
          onContentMounted: () => {
            const host = document.querySelector('.beread-html-shadow-host');
            const root = host?.shadowRoot?.querySelector('div.beread-html-root');
            shadowPopulatedAtMountCallback = Boolean(
              root && root.querySelectorAll('[data-beread-text-id]').length === 2
            );
          },
        })
      );

      expect(shadowPopulatedAtMountCallback).toBe(true);
      expect(SHADOW_EDIT_CSS).toContain('caret-color: transparent;');

      const host = container.querySelector('.beread-html-shadow-host') as HTMLElement;
      expect(host.style.getPropertyValue('--beread-html-est-h')).toMatch(/^\d+px$/);
      const shadow = host.shadowRoot!;
      const userRoot = shadow.querySelector('div.beread-html-root')!;
      const caretEl = shadow.querySelector('div.beread-shadow-caret') as HTMLElement;
      expect(caretEl).toBeTruthy();
      expect(userRoot.contains(caretEl)).toBe(false);
    });

    it('estimates compact badges vs tall multi-card HTML blocks accurately while ignoring inline <style> bulk', () => {
      const tinyBadge = '<div style="text-align:right;font-size:11px;">v1.0 · 2026-12-10</div>';
      const styledBadge = `<style>${'.card { color: red; }\n'.repeat(120)}</style>${tinyBadge}`;
      const multiCard = `<div>${Array.from(
        { length: 24 },
        (_, i) =>
          `<div style="display:flex;gap:12px;"><span>模块 ${i}</span><div>这是一段用于测试多卡片块结构高度估算的说明文字。</div></div>`
      ).join('')}</div>`;

      const tinyH = estimateHtmlBlockHeight(tinyBadge);
      const styledH = estimateHtmlBlockHeight(styledBadge);
      const tallH = estimateHtmlBlockHeight(multiCard);

      expect(tinyH).toBeLessThan(100);
      expect(styledH).toBe(tinyH);
      expect(tallH).toBeGreaterThan(600);
    });

    it('repositions and clips .beread-shadow-caret on internal scroll containers and resolves RTL character edges', () => {
      const rawHtml =
        '<div id="scroller" style="overflow-x:auto;width:120px;"><span dir="rtl">שלום</span></div>';
      const { container } = render(
        React.createElement(HtmlBlockElement, {
          slice: makeSlice(rawHtml, 'blk-rtl-scroll'),
          filePath: 'rtl.md',
          bridgeCss: '',
          editable: true,
          onCommitTextEdit: () => true,
          onAskAiForBlock: () => {},
        })
      );

      const host = container.querySelector('.beread-html-shadow-host') as HTMLElement;
      host.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 200, bottom: 60, width: 200, height: 60, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      const shadow = host.shadowRoot!;
      const scroller = shadow.querySelector('#scroller') as HTMLElement;
      scroller.getBoundingClientRect = () =>
        ({ left: 10, top: 10, right: 130, bottom: 40, width: 120, height: 30, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;

      const span = shadow.querySelector('[data-beread-text-id]') as HTMLElement;
      const textNode = span.firstChild as Text;
      let scrollOffset = 0;

      const origGetRects = Range.prototype.getClientRects;
      const origGetBounding = Range.prototype.getBoundingClientRect;
      const makeCharRect = (idx: number): DOMRect => {
        // RTL visual order: index 0 ('ש') is rightmost [90..110], index 3 ('ם') is leftmost [30..50]
        const right = 110 - idx * 20 - scrollOffset;
        const left = right - 20;
        return {
          left,
          right,
          top: 14,
          bottom: 28,
          width: 20,
          height: 14,
          x: left,
          y: 14,
          toJSON: () => ({}),
        } as DOMRect;
      };
      Range.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer === textNode && !this.collapsed) {
          return makeCharRect(this.startOffset);
        }
        return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      };
      Range.prototype.getClientRects = function (this: Range) {
        const r = this.getBoundingClientRect();
        return (r.height > 0 ? [r] : []) as unknown as DOMRectList;
      };

      let activeStaticRange: StaticRange = {
        startContainer: textNode,
        startOffset: 0,
        endContainer: textNode,
        endOffset: 0,
        collapsed: true,
      };
      const sel = window.getSelection() as unknown as {
        getComposedRanges?: () => StaticRange[];
      };
      const origGetComposedRanges = sel.getComposedRanges;
      sel.getComposedRanges = () => [activeStaticRange];

      try {
        fireEvent.pointerDown(span, { button: 0, clientX: 108, clientY: 20 });
        fireEvent.click(span, { clientX: 108, clientY: 20 });

        activeStaticRange = {
          startContainer: textNode,
          startOffset: 0,
          endContainer: textNode,
          endOffset: 0,
          collapsed: true,
        };

        // RTL logical start (offset 0) must sit at the RIGHT edge (110) of 'ש', not its left edge (90)
        const rtlStartBox = computeShadowCaretBox(shadow, span, {
          preferUpstream: false,
          lastPointerPt: null,
        });
        expect(rtlStartBox?.left).toBe(110);

        // RTL logical end (offset 4) must sit at the LEFT edge (30) of 'ם', not its right edge (50)
        activeStaticRange = {
          startContainer: textNode,
          startOffset: 4,
          endContainer: textNode,
          endOffset: 4,
          collapsed: true,
        };
        const rtlEndBox = computeShadowCaretBox(shadow, span, {
          preferUpstream: false,
          lastPointerPt: null,
        });
        expect(rtlEndBox?.left).toBe(30);

        // Trigger selectionchange to position .beread-shadow-caret at x=30 (inside scroller [10..130])
        fireEvent(document, new Event('selectionchange'));
        const caretEl = shadow.querySelector('.beread-shadow-caret') as HTMLElement;
        expect(caretEl.style.display).toBe('block');
        expect(caretEl.style.left).toBe('29.5px');

        // Scroll inner container by 25px so caret moves to x=5 (outside scroller's left clip edge 10 -> clipped/hidden)
        scrollOffset = 25;
        fireEvent.scroll(scroller);
        expect(caretEl.style.display).toBe('none');

        // Scroll back to 10px so caret moves to x=20 (inside scroller [10..130] -> visible at 19.5px)
        scrollOffset = 10;
        fireEvent.scroll(scroller);
        expect(caretEl.style.display).toBe('block');
        expect(caretEl.style.left).toBe('19.5px');
      } finally {
        if (origGetComposedRanges) sel.getComposedRanges = origGetComposedRanges;
        else delete sel.getComposedRanges;
        Range.prototype.getClientRects = origGetRects;
        Range.prototype.getBoundingClientRect = origGetBounding;
      }
    });
  });
});
