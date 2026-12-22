import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCompositionRecovery, isRecoveredCompositionEnd } from './compositionRecovery';

const composition = (type: string) => new CompositionEvent(type, { bubbles: true, composed: true });
const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, composed: true, ...init });
const input = (init: InputEventInit) => new InputEvent('input', { bubbles: true, composed: true, ...init });

describe('compositionRecovery', () => {
  let uninstall: () => void;
  let field: HTMLElement;
  let ends: boolean[];

  beforeEach(() => {
    vi.useFakeTimers();
    uninstall = installCompositionRecovery();
    field = document.body.appendChild(document.createElement('textarea'));
    ends = [];
    field.addEventListener('compositionend', (e) => ends.push(isRecoveredCompositionEnd(e)));
  });
  afterEach(() => {
    uninstall();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it('stays out of the way of a regular composition', () => {
    field.dispatchEvent(composition('compositionstart'));
    field.dispatchEvent(input({ inputType: 'insertCompositionText', isComposing: true, data: 'ni' }));
    field.dispatchEvent(key({ key: 'Enter', keyCode: 229 }));
    field.dispatchEvent(key({ key: 'ArrowLeft', keyCode: 37, isComposing: true }));
    field.dispatchEvent(key({ key: 'Shift', keyCode: 16 }));
    vi.advanceTimersByTime(500);
    expect(ends).toEqual([]);

    field.dispatchEvent(input({ inputType: 'insertText', data: '你' }));
    field.dispatchEvent(composition('compositionend'));
    field.dispatchEvent(key({ key: 'Enter', keyCode: 13 }));
    vi.advanceTimersByTime(500);
    expect(ends).toEqual([false]);
  });

  it('ends the composition before the first real key reaches the field', () => {
    const order: string[] = [];
    field.addEventListener('compositionend', () => order.push('end'));
    field.addEventListener('keydown', () => order.push('key'));
    field.dispatchEvent(composition('compositionstart'));
    field.dispatchEvent(key({ key: 'Enter', keyCode: 13 }));
    expect(order).toEqual(['end', 'key']);
    expect(ends).toEqual([true]);
  });

  it('ends it after a plain commit or lost focus, but not once the next word has started', () => {
    field.dispatchEvent(composition('compositionstart'));
    field.dispatchEvent(input({ inputType: 'insertText', data: '你' }));
    field.dispatchEvent(composition('compositionstart'));
    vi.advanceTimersByTime(100);
    expect(ends).toEqual([]);

    field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    vi.advanceTimersByTime(100);
    expect(ends).toEqual([true]);
  });

  it('ends the old composition first when another field starts one', () => {
    const other = document.body.appendChild(document.createElement('input'));
    field.dispatchEvent(composition('compositionstart'));
    other.dispatchEvent(composition('compositionstart'));
    expect(ends).toEqual([true]);
  });

  it('reaches listeners in a shadow root and on ancestors of a removed node', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
    const span = root.appendChild(document.createElement('span'));
    const onEnd = vi.fn();
    root.addEventListener('compositionend', onEnd);

    span.dispatchEvent(composition('compositionstart'));
    span.dispatchEvent(key({ key: 'a', keyCode: 65 }));
    expect(onEnd).toHaveBeenCalledTimes(1);

    span.dispatchEvent(composition('compositionstart'));
    span.remove();
    document.body.dispatchEvent(key({ key: 'a', keyCode: 65 }));
    expect(onEnd).toHaveBeenCalledTimes(2);
  });
});
