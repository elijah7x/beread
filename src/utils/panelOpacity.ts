export function panelOpacityToAlpha(
  value: number,
  mode: 'light' | 'dark' = 'light'
): number {
  const t = Math.max(0, Math.min(1, value));
  const stock = mode === 'dark' ? 0.26 : 0.18;

  if (t <= 0.5) {
    return stock * (t / 0.5);
  }

  return stock + (1 - stock) * ((t - 0.5) / 0.5);
}

const lastAppliedOpacityByRoot = new WeakMap<HTMLElement, number>();

export function applyPanelOpacity(root: HTMLElement, rawValue: number): void {
  const t = Math.max(0, Math.min(1, rawValue));
  if (lastAppliedOpacityByRoot.get(root) === t) {
    return;
  }
  lastAppliedOpacityByRoot.set(root, t);

  root.style.setProperty(
    '--beread-panel-alpha-light',
    String(panelOpacityToAlpha(t, 'light'))
  );
  root.style.setProperty(
    '--beread-panel-alpha-dark',
    String(panelOpacityToAlpha(t, 'dark'))
  );
  root.style.setProperty('--beread-tray-alpha', String(0.82 + 0.18 * t));
}
