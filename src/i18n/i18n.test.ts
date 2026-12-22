import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const memoryStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
  const g = globalThis as unknown as {
    window?: { localStorage?: typeof memoryStorage };
    localStorage?: typeof memoryStorage;
  };
  if (typeof g.window === 'undefined') {
    g.window = { localStorage: memoryStorage };
  } else if (typeof g.window.localStorage?.getItem !== 'function') {
    Object.defineProperty(g.window, 'localStorage', {
      value: memoryStorage,
      configurable: true,
      writable: true,
    });
  }
});

import {
  LOCALE_STORAGE_KEY,
  getLocalePreference,
  getResolvedLocale,
  interpolate,
  resetLocaleForTests,
  resolveLocale,
  setLocalePreference,
  t,
} from './index';

describe('i18n runtime', () => {
  afterEach(() => {
    resetLocaleForTests();
  });

  it('resolves explicit and system locales accurately', () => {
    expect(resolveLocale('zh-CN', 'en-US')).toBe('zh-CN');
    expect(resolveLocale('en-US', 'zh-Hans-CN')).toBe('en-US');
    expect(resolveLocale('system', 'zh-Hans-CN')).toBe('zh-CN');
    expect(resolveLocale('system', 'zh-TW')).toBe('zh-CN');
    expect(resolveLocale('system', 'en-US')).toBe('en-US');
    expect(resolveLocale('system', 'ja-JP')).toBe('en-US');
  });

  it('switches locale, updates document.documentElement.lang, persists preference, and interpolates params', () => {
    expect(getResolvedLocale()).toBe('zh-CN');
    expect(t('共 {count} 篇', '{count} notes', { count: 12 })).toBe('共 12 篇');

    setLocalePreference('en-US');
    expect(getLocalePreference()).toBe('en-US');
    expect(getResolvedLocale()).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US');
    expect(t('共 {count} 篇', '{count} notes', { count: 12 })).toBe('12 notes');
    expect(interpolate('Hello {name}, {missing}', { name: 'BeRead' })).toBe(
      'Hello BeRead, {missing}'
    );
  });
});
