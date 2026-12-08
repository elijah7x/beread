import type { LogLevel } from '../types';
import { logFrontendEvent } from './bridge';

const MAX_LOGS_PER_SECOND = 20;
const RATE_WINDOW_MS = 1000;
const MAX_MESSAGE_LENGTH = 8192;

const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

let cachedFrontendLogLevel: LogLevel = 'info';
let rateWindowStart = 0;
let rateWindowCount = 0;

function isValidLogLevel(level: unknown): level is LogLevel {
  return level === 'debug' || level === 'info' || level === 'warn' || level === 'error';
}

export function setCachedFrontendLogLevel(level: LogLevel): void {
  if (isValidLogLevel(level)) {
    cachedFrontendLogLevel = level;
  }
}

export function getCachedFrontendLogLevel(): LogLevel {
  return cachedFrontendLogLevel;
}

function allowLogNow(): boolean {
  const now = Date.now();
  if (now - rateWindowStart >= RATE_WINDOW_MS) {
    rateWindowStart = now;
    rateWindowCount = 1;
    return true;
  }
  if (rateWindowCount >= MAX_LOGS_PER_SECOND) {
    return false;
  }
  rateWindowCount += 1;
  return true;
}

function sanitizeMessage(message: string): string {
  const text = typeof message === 'string' ? message : String(message);
  if (text.length <= MAX_MESSAGE_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_MESSAGE_LENGTH)}… [truncated]`;
}

function emitLog(level: LogLevel, target: string, message: string): void {
  if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[cachedFrontendLogLevel]) {
    return;
  }
  if (!allowLogNow()) {
    return;
  }
  const safeTarget = (target || 'frontend').trim() || 'frontend';
  const safeMessage = sanitizeMessage(message);
  try {
    void logFrontendEvent(level, safeTarget, safeMessage).catch(() => {
      // Silently swallow IPC logging failures to prevent recursive error loops.
    });
  } catch {
    // Silently swallow synchronous failures.
  }
}

export function logDebug(target: string, message: string): void {
  emitLog('debug', target, message);
}

export function logInfo(target: string, message: string): void {
  emitLog('info', target, message);
}

export function logWarn(target: string, message: string): void {
  emitLog('warn', target, message);
}

export function logError(target: string, message: string): void {
  emitLog('error', target, message);
}

function formatUnknownReason(reason: unknown): string {
  if (reason instanceof Error) {
    const stackSnippet = reason.stack
      ? reason.stack.split('\n').slice(0, 4).join(' | ')
      : '';
    return stackSnippet || `${reason.name}: ${reason.message}`;
  }
  if (typeof reason === 'string') {
    return reason;
  }
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

export function installGlobalErrorLogging(): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  const handleError = (event: ErrorEvent) => {
    const location = event.filename
      ? ` (${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0})`
      : '';
    const detail =
      event.error instanceof Error
        ? formatUnknownReason(event.error)
        : event.message || 'Uncaught window error';
    logError('window', `Uncaught error${location}: ${detail}`);
  };

  const handleRejection = (event: PromiseRejectionEvent) => {
    const detail = formatUnknownReason(event.reason);
    logError('window', `Unhandled promise rejection: ${detail}`);
  };

  window.addEventListener('error', handleError);
  window.addEventListener('unhandledrejection', handleRejection);

  return () => {
    window.removeEventListener('error', handleError);
    window.removeEventListener('unhandledrejection', handleRejection);
  };
}
