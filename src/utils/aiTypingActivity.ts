let aiTypingIdleTimer: number | null = null;
let activeTypingTargets: HTMLElement[] = [];

const SCOPED_TYPING_SELECTORS =
  '.beread-assistant-layer, .beread-assistant-dock, .beread-spotlight-frame, .beread-s1-capsule';

function resolveAiTypingTargets(): HTMLElement[] {
  const scoped = Array.from(
    document.querySelectorAll<HTMLElement>(SCOPED_TYPING_SELECTORS)
  );
  return scoped.length > 0 ? scoped : [document.documentElement];
}

function clearTargetAttribute(target: HTMLElement | null): void {
  if (target && target.dataset.aiTyping !== undefined) {
    delete target.dataset.aiTyping;
  }
}

function hasValidActiveTargets(): boolean {
  if (activeTypingTargets.length === 0) return false;
  for (let i = 0; i < activeTypingTargets.length; i += 1) {
    const target = activeTypingTargets[i];
    if (!target.isConnected || target.dataset.aiTyping !== 'true') {
      return false;
    }
  }
  return true;
}

export function notifyAiTypingActivity(idleMs = 550): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  // Fast path during an active typing burst: skip DOM queries and attribute writes.
  if (aiTypingIdleTimer === null || !hasValidActiveTargets()) {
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
      clearTargetAttribute(document.documentElement);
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
  clearTargetAttribute(document.documentElement);
}
