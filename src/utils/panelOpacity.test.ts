import { describe, expect, it } from 'vitest';
import { applyPanelOpacity, panelOpacityToAlpha } from './panelOpacity';

describe('panelOpacityToAlpha', () => {
  it('maps 67% and 92% through the light and dark Tivano scrim curves', () => {
    expect(panelOpacityToAlpha(0.67)).toBeCloseTo(0.4588, 12);
    expect(panelOpacityToAlpha(0.67, 'light')).toBeCloseTo(0.4588, 12);
    expect(panelOpacityToAlpha(0.67, 'dark')).toBeCloseTo(0.5116, 12);
    expect(panelOpacityToAlpha(0.92)).toBeCloseTo(0.8688, 12);
    expect(panelOpacityToAlpha(0.92, 'light')).toBeCloseTo(0.8688, 12);
    expect(panelOpacityToAlpha(0.92, 'dark')).toBeCloseTo(0.8816, 12);
  });

  it('preserves the endpoints and uses each mode stock alpha at the midpoint', () => {
    expect(panelOpacityToAlpha(0)).toBe(0);
    expect(panelOpacityToAlpha(0, 'dark')).toBe(0);
    expect(panelOpacityToAlpha(0.5)).toBe(0.18);
    expect(panelOpacityToAlpha(0.5, 'dark')).toBe(0.26);
    expect(panelOpacityToAlpha(1)).toBe(1);
    expect(panelOpacityToAlpha(1, 'dark')).toBe(1);
  });

  it('clamps values outside the raw slider range in both modes', () => {
    expect(panelOpacityToAlpha(-0.01)).toBe(0);
    expect(panelOpacityToAlpha(-0.01, 'dark')).toBe(0);
    expect(panelOpacityToAlpha(-100)).toBe(0);
    expect(panelOpacityToAlpha(1.01)).toBe(1);
    expect(panelOpacityToAlpha(1.01, 'dark')).toBe(1);
    expect(panelOpacityToAlpha(100, 'dark')).toBe(1);
  });

  it('falls back to the default opacity (0.92) for NaN, Infinity, and non-numeric strings', () => {
    const invalidInputs: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'abc',
      '',
      '   ',
      'NaN',
      'Infinity',
      '-Infinity',
    ];

    for (const input of invalidInputs) {
      expect(panelOpacityToAlpha(input as number)).toBeCloseTo(0.8688, 12);
      expect(panelOpacityToAlpha(input as number, 'light')).toBeCloseTo(
        0.8688,
        12
      );
      expect(panelOpacityToAlpha(input as number, 'dark')).toBeCloseTo(
        0.8816,
        12
      );
    }

    expect(panelOpacityToAlpha('0.5' as unknown as number)).toBe(0.18);
    expect(panelOpacityToAlpha('0.5' as unknown as number, 'dark')).toBe(0.26);
    expect(panelOpacityToAlpha(' -0.5 ' as unknown as number)).toBe(0);
    expect(panelOpacityToAlpha(' 2.5 ' as unknown as number, 'dark')).toBe(1);
  });
});

describe('applyPanelOpacity', () => {
  it('writes both color-mode alphas and the compressed tray alpha', () => {
    const root = document.createElement('html');

    applyPanelOpacity(root, 0.92);

    expect(
      Number(root.style.getPropertyValue('--beread-panel-alpha-light'))
    ).toBeCloseTo(0.8688, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-panel-alpha-dark'))
    ).toBeCloseTo(0.8816, 12);
    expect(Number(root.style.getPropertyValue('--beread-tray-alpha'))).toBeCloseTo(
      0.9856,
      12
    );
  });

  it('keeps the tray alpha within 0.82 to 1 across the slider range', () => {
    const root = document.createElement('html');

    applyPanelOpacity(root, 0);
    expect(Number(root.style.getPropertyValue('--beread-tray-alpha'))).toBe(0.82);

    applyPanelOpacity(root, 0.5);
    expect(Number(root.style.getPropertyValue('--beread-tray-alpha'))).toBeCloseTo(
      0.91,
      12
    );

    applyPanelOpacity(root, 0.67);
    expect(Number(root.style.getPropertyValue('--beread-tray-alpha'))).toBeCloseTo(
      0.9406,
      12
    );

    applyPanelOpacity(root, 1);
    expect(Number(root.style.getPropertyValue('--beread-tray-alpha'))).toBe(1);
  });

  it('clamps all out-of-range alpha outputs', () => {
    const root = document.createElement('html');

    applyPanelOpacity(root, -0.01);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe('0');
    expect(root.style.getPropertyValue('--beread-panel-alpha-dark')).toBe('0');
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('0.82');

    applyPanelOpacity(root, 1.01);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe('1');
    expect(root.style.getPropertyValue('--beread-panel-alpha-dark')).toBe('1');
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('1');
  });

  it('falls back to the default opacity (0.92) for NaN, Infinity, and non-numeric strings', () => {
    const invalidInputs: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'not-a-number',
      '',
      '   ',
      'Infinity',
    ];

    for (const input of invalidInputs) {
      const root = document.createElement('html');
      applyPanelOpacity(root, 0);
      applyPanelOpacity(root, input as number);

      expect(
        Number(root.style.getPropertyValue('--beread-panel-alpha-light'))
      ).toBeCloseTo(0.8688, 12);
      expect(
        Number(root.style.getPropertyValue('--beread-panel-alpha-dark'))
      ).toBeCloseTo(0.8816, 12);
      expect(
        Number(root.style.getPropertyValue('--beread-tray-alpha'))
      ).toBeCloseTo(0.9856, 12);
    }

    const root = document.createElement('html');
    applyPanelOpacity(root, '0.5' as unknown as number);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe(
      '0.18'
    );
    expect(root.style.getPropertyValue('--beread-panel-alpha-dark')).toBe(
      '0.26'
    );
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha'))
    ).toBeCloseTo(0.91, 12);
  });
});
