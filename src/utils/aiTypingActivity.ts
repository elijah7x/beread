let aiTypingIdleTimer: number | null = null;
let activeTypingTargets: HTMLElement[] = [];

const SCOPED_TYPING_SELECTORS =
  '.beread-assistant-layer, .beread-spotlight-frame, .beread-s1-capsule';

function resolveAiTypingTargets(): HTMLElement[] {
  const scoped = Array.from(
    document.querySelectorAll<HTMLElement>(SCOPED_TYPING_SELECTORS)
  );
  return scoped.length > 0 ? scoped : [document.documentElement];
}

function clearTargetAttribute(target: HTMLElement | null): void {
  if (target) {
    delete target.dataset.aiTyping;
  }
}

export function notifyAiTypingActivity(idleMs = 550): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const targets = resolveAiTypingTargets();
  for (const prev of activeTypingTargets) {
    if (!targets.includes(prev)) {
      clearTargetAttribute(prev);
    }
  }
  activeTypingTargets = targets;

  for (const target of targets) {
    if (target.dataset.aiTyping !== 'true') {
      target.dataset.aiTyping = 'true';
    }
  }

  if (aiTypingIdleTimer !== null) {
    window.clearTimeout(aiTypingIdleTimer);
  }

  aiTypingIdleTimer = window.setTimeout(() => {
    aiTypingIdleTimer = null;
    if (typeof document !== 'undefined') {
      for (const target of activeTypingTargets) {
        clearTargetAttribute(target);
      }
      activeTypingTargets = [];
      delete document.documentElement.dataset.aiTyping;
    }
  }, idleMs);
}

export function clearAiTypingActivity(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  if (aiTypingIdleTimer !== null) {
    window.clearTimeout(aiTypingIdleTimer);
    aiTypingIdleTimer = null;
  }

  for (const target of activeTypingTargets) {
    clearTargetAttribute(target);
  }
  activeTypingTargets = [];
  for (const target of document.querySelectorAll<HTMLElement>(
    SCOPED_TYPING_SELECTORS
  )) {
    clearTargetAttribute(target);
  }
  delete document.documentElement.dataset.aiTyping;
}
