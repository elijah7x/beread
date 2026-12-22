import { describe, expect, it } from 'vitest';
import {
  applyPanelOpacity,
  panelOpacityToAlpha,
  panelOpacityToTrayAlpha,
} from './panelOpacity';

describe('panelOpacityToAlpha', () => {
  it('maps 67% and 92% through the light porcelain and dark readability curves', () => {
    expect(panelOpacityToAlpha(0.67)).toBeCloseTo(0.4588, 12);
    expect(panelOpacityToAlpha(0.67, 'light')).toBeCloseTo(0.4588, 12);
    expect(panelOpacityToAlpha(0.67, 'dark')).toBeCloseTo(0.7624, 12);
    expect(panelOpacityToAlpha(0.92)).toBeCloseTo(0.8688, 12);
    expect(panelOpacityToAlpha(0.92, 'light')).toBeCloseTo(0.8688, 12);
    expect(panelOpacityToAlpha(0.92, 'dark')).toBeCloseTo(0.9424, 12);
  });

  it('preserves light endpoints/midpoint and enforces the dark readability floor (>= 0.48)', () => {
    expect(panelOpacityToAlpha(0)).toBe(0);
    expect(panelOpacityToAlpha(0, 'light')).toBe(0);
    expect(panelOpacityToAlpha(0, 'dark')).toBe(0.48);
    expect(panelOpacityToAlpha(0, 'dark')).toBeGreaterThanOrEqual(0.48);
    expect(panelOpacityToAlpha(0.5)).toBe(0.18);
    expect(panelOpacityToAlpha(0.5, 'light')).toBe(0.18);
    expect(panelOpacityToAlpha(0.5, 'dark')).toBeCloseTo(0.64, 12);
    expect(panelOpacityToAlpha(1)).toBe(1);
    expect(panelOpacityToAlpha(1, 'light')).toBe(1);
    expect(panelOpacityToAlpha(1, 'dark')).toBe(1);
  });

  it('clamps values outside the raw slider range in both modes', () => {
    expect(panelOpacityToAlpha(-0.01)).toBe(0);
    expect(panelOpacityToAlpha(-0.01, 'dark')).toBe(0.48);
    expect(panelOpacityToAlpha(-100)).toBe(0);
    expect(panelOpacityToAlpha(-100, 'dark')).toBe(0.48);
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
        0.9424,
        12
      );
    }

    expect(panelOpacityToAlpha('0.5' as unknown as number)).toBe(0.18);
    expect(panelOpacityToAlpha('0.5' as unknown as number, 'dark')).toBeCloseTo(
      0.64,
      12
    );
    expect(panelOpacityToAlpha(' -0.5 ' as unknown as number)).toBe(0);
    expect(panelOpacityToAlpha(' -0.5 ' as unknown as number, 'dark')).toBe(
      0.48
    );
    expect(panelOpacityToAlpha(' 2.5 ' as unknown as number, 'dark')).toBe(1);
  });
});

describe('panelOpacityToTrayAlpha', () => {
  it('preserves the light-mode tray curve and applies the balanced dark-glass tray curve', () => {
    expect(panelOpacityToTrayAlpha(0)).toBe(0.82);
    expect(panelOpacityToTrayAlpha(0, 'light')).toBe(0.82);
    expect(panelOpacityToTrayAlpha(0.5, 'light')).toBeCloseTo(0.91, 12);
    expect(panelOpacityToTrayAlpha(0.67, 'light')).toBeCloseTo(0.9406, 12);
    expect(panelOpacityToTrayAlpha(0.92, 'light')).toBeCloseTo(0.9856, 12);
    expect(panelOpacityToTrayAlpha(1, 'light')).toBe(1);

    expect(panelOpacityToTrayAlpha(0, 'dark')).toBe(0.34);
    expect(panelOpacityToTrayAlpha(0.5, 'dark')).toBeCloseTo(0.6, 12);
    expect(panelOpacityToTrayAlpha(0.67, 'dark')).toBeCloseTo(0.736, 12);
    expect(panelOpacityToTrayAlpha(0.92, 'dark')).toBeCloseTo(0.936, 12);
    expect(panelOpacityToTrayAlpha(1, 'dark')).toBe(1);
  });

  it('keeps dark tray lighter than dark canvas across 0..0.99 and equal at 1', () => {
    for (let pct = 0; pct <= 99; pct += 1) {
      const value = pct / 100;
      const trayAlpha = panelOpacityToTrayAlpha(value, 'dark');
      const canvasAlpha = panelOpacityToAlpha(value, 'dark');
      expect(trayAlpha).toBeLessThan(canvasAlpha);
    }
    expect(panelOpacityToTrayAlpha(1, 'dark')).toBe(
      panelOpacityToAlpha(1, 'dark')
    );
  });

  it('clamps out-of-range values and falls back to 0.92 for invalid inputs', () => {
    expect(panelOpacityToTrayAlpha(-0.01, 'light')).toBe(0.82);
    expect(panelOpacityToTrayAlpha(-0.01, 'dark')).toBe(0.34);
    expect(panelOpacityToTrayAlpha(1.01, 'light')).toBe(1);
    expect(panelOpacityToTrayAlpha(1.01, 'dark')).toBe(1);

    const invalidInputs: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'abc',
      '',
      '   ',
    ];
    for (const input of invalidInputs) {
      expect(panelOpacityToTrayAlpha(input as number)).toBeCloseTo(0.9856, 12);
      expect(panelOpacityToTrayAlpha(input as number, 'light')).toBeCloseTo(
        0.9856,
        12
      );
      expect(panelOpacityToTrayAlpha(input as number, 'dark')).toBeCloseTo(
        0.936,
        12
      );
    }

    expect(panelOpacityToTrayAlpha('0.5' as unknown as number)).toBeCloseTo(
      0.91,
      12
    );
    expect(
      panelOpacityToTrayAlpha('0.5' as unknown as number, 'dark')
    ).toBeCloseTo(0.6, 12);
  });
});

describe('applyPanelOpacity', () => {
  it('writes light/dark canvas and tray alphas without setting inline --beread-tray-alpha', () => {
    const root = document.createElement('html');

    applyPanelOpacity(root, 0.92);

    expect(
      Number(root.style.getPropertyValue('--beread-panel-alpha-light'))
    ).toBeCloseTo(0.8688, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-panel-alpha-dark'))
    ).toBeCloseTo(0.9424, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBeCloseTo(0.9856, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBeCloseTo(0.936, 12);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');
  });

  it('updates light and dark tray alphas across the slider range and clears any stale inline --beread-tray-alpha', () => {
    const root = document.createElement('html');
    root.style.setProperty('--beread-tray-alpha', '0.99');

    applyPanelOpacity(root, 0);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBe(0.82);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBe(0.34);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');

    applyPanelOpacity(root, 0.5);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBeCloseTo(0.91, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBeCloseTo(0.6, 12);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');

    applyPanelOpacity(root, 0.67);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBeCloseTo(0.9406, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBeCloseTo(0.736, 12);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');

    applyPanelOpacity(root, 1);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBe(1);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBe(1);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');
  });

  it('clamps all out-of-range alpha outputs', () => {
    const root = document.createElement('html');

    applyPanelOpacity(root, -0.01);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe('0');
    expect(root.style.getPropertyValue('--beread-panel-alpha-dark')).toBe(
      '0.48'
    );
    expect(root.style.getPropertyValue('--beread-tray-alpha-light')).toBe(
      '0.82'
    );
    expect(root.style.getPropertyValue('--beread-tray-alpha-dark')).toBe(
      '0.34'
    );
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');

    applyPanelOpacity(root, 1.01);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe('1');
    expect(root.style.getPropertyValue('--beread-panel-alpha-dark')).toBe('1');
    expect(root.style.getPropertyValue('--beread-tray-alpha-light')).toBe('1');
    expect(root.style.getPropertyValue('--beread-tray-alpha-dark')).toBe('1');
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');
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
      ).toBeCloseTo(0.9424, 12);
      expect(
        Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
      ).toBeCloseTo(0.9856, 12);
      expect(
        Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
      ).toBeCloseTo(0.936, 12);
      expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');
    }

    const root = document.createElement('html');
    applyPanelOpacity(root, '0.5' as unknown as number);
    expect(root.style.getPropertyValue('--beread-panel-alpha-light')).toBe(
      '0.18'
    );
    expect(
      Number(root.style.getPropertyValue('--beread-panel-alpha-dark'))
    ).toBeCloseTo(0.64, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-light'))
    ).toBeCloseTo(0.91, 12);
    expect(
      Number(root.style.getPropertyValue('--beread-tray-alpha-dark'))
    ).toBeCloseTo(0.6, 12);
    expect(root.style.getPropertyValue('--beread-tray-alpha')).toBe('');
  });
});
