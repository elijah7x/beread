const DEFAULT_PANEL_OPACITY = 0.92;

function normalizePanelOpacity(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return DEFAULT_PANEL_OPACITY;
  }
  return Math.max(0, Math.min(1, numeric));
}

export function panelOpacityToAlpha(
  value: number,
  mode: 'light' | 'dark' = 'light'
): number {
  const t = normalizePanelOpacity(value);
  if (mode === 'dark') {
    if (t <= 0.5) {
      return 0.48 + 0.16 * (t / 0.5);
    }
    return 0.64 + 0.36 * ((t - 0.5) / 0.5);
  }

  if (t <= 0.5) {
    return 0.18 * (t / 0.5);
  }

  return 0.18 + 0.82 * ((t - 0.5) / 0.5);
}

export function panelOpacityToTrayAlpha(
  value: number,
  mode: 'light' | 'dark' = 'light'
): number {
  const t = normalizePanelOpacity(value);
  if (mode === 'dark') {
    if (t <= 0.5) {
      return 0.34 + 0.26 * (t / 0.5);
    }
    return 0.6 + 0.4 * ((t - 0.5) / 0.5);
  }

  return 0.82 + 0.18 * t;
}

const lastAppliedOpacityByRoot = new WeakMap<HTMLElement, number>();

export function applyPanelOpacity(root: HTMLElement, rawValue: number): void {
  const t = normalizePanelOpacity(rawValue);
  if (lastAppliedOpacityByRoot.get(root) === t) {
    return;
  }
  lastAppliedOpacityByRoot.set(root, t);

  const lightTrayAlpha = String(panelOpacityToTrayAlpha(t, 'light'));
  const darkTrayAlpha = String(panelOpacityToTrayAlpha(t, 'dark'));

  root.style.setProperty(
    '--beread-panel-alpha-light',
    String(panelOpacityToAlpha(t, 'light'))
  );
  root.style.setProperty(
    '--beread-panel-alpha-dark',
    String(panelOpacityToAlpha(t, 'dark'))
  );
  root.style.setProperty('--beread-tray-alpha-light', lightTrayAlpha);
  root.style.setProperty('--beread-tray-alpha-dark', darkTrayAlpha);
  root.style.removeProperty('--beread-tray-alpha');
}
