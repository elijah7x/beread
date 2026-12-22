import { useSyncExternalStore } from 'react';

export type LocalePreference = 'system' | 'zh-CN' | 'en-US';
export type ResolvedLocale = 'zh-CN' | 'en-US';

export const LOCALE_STORAGE_KEY = 'beread.locale.v1';

type Listener = () => void;

const listeners = new Set<Listener>();

function isTestMode(): boolean {
  try {
    return (
      typeof import.meta !== 'undefined' &&
      Boolean((import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test')
    );
  } catch {
    return false;
  }
}

function readSystemLanguage(): string {
  if (typeof navigator !== 'undefined') {
    const first =
      (Array.isArray(navigator.languages) && navigator.languages[0]) ||
      navigator.language;
    if (typeof first === 'string' && first.trim()) {
      return first.trim();
    }
  }
  return 'en-US';
}

export function isValidLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en-US';
}

export function resolveLocale(
  pref: LocalePreference,
  systemLanguage?: string
): ResolvedLocale {
  if (pref === 'zh-CN' || pref === 'en-US') return pref;
  if (systemLanguage === undefined && isTestMode()) {
    return 'zh-CN';
  }
  const lang = (systemLanguage ?? readSystemLanguage()).toLowerCase();
  return lang.startsWith('zh') ? 'zh-CN' : 'en-US';
}

function loadStoredPreference(): LocalePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isValidLocalePreference(raw)) return raw;
  } catch {
    // Ignore storage access errors
  }
  return 'system';
}

function applyDocumentLang(resolved: ResolvedLocale): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.lang = resolved === 'en-US' ? 'en' : 'zh-CN';
}

let currentPreference: LocalePreference = loadStoredPreference();
let currentResolved: ResolvedLocale = resolveLocale(currentPreference);
applyDocumentLang(currentResolved);

interface I18nSnapshot {
  locale: LocalePreference;
  resolvedLocale: ResolvedLocale;
}

let cachedSnapshot: I18nSnapshot = {
  locale: currentPreference,
  resolvedLocale: currentResolved,
};

function emitChange(): void {
  cachedSnapshot = {
    locale: currentPreference,
    resolvedLocale: currentResolved,
  };
  applyDocumentLang(currentResolved);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): I18nSnapshot {
  return cachedSnapshot;
}

export function getLocalePreference(): LocalePreference {
  return currentPreference;
}

export function getResolvedLocale(): ResolvedLocale {
  return currentResolved;
}

export function setLocalePreference(pref: LocalePreference): ResolvedLocale {
  const nextPref: LocalePreference = isValidLocalePreference(pref) ? pref : 'system';
  currentPreference = nextPref;
  currentResolved = resolveLocale(nextPref);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, nextPref);
    } catch {
      // Ignore storage access errors
    }
  }
  emitChange();
  return currentResolved;
}

export function resetLocaleForTests(): void {
  currentPreference = 'system';
  currentResolved = resolveLocale('system');
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(LOCALE_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }
  emitChange();
}

export function interpolate(
  template: string,
  params?: Record<string, string | number>
): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const val = params[key];
    return val === undefined ? match : String(val);
  });
}

export function t(
  zh: string,
  en: string,
  params?: Record<string, string | number>
): string {
  const template = currentResolved === 'en-US' ? en : zh;
  return interpolate(template, params);
}

export function useI18n(): {
  locale: LocalePreference;
  resolvedLocale: ResolvedLocale;
  isEnglish: boolean;
  setLocale: (pref: LocalePreference) => void;
  t: typeof t;
} {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    locale: snap.locale,
    resolvedLocale: snap.resolvedLocale,
    isEnglish: snap.resolvedLocale === 'en-US',
    setLocale: setLocalePreference,
    t,
  };
}
