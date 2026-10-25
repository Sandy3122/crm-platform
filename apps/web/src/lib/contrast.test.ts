import { describe, expect, it } from 'vitest';
import { contrastRatio, meetsAA, meetsControlContrast, validateAccentColour } from './contrast.ts';

const LIGHT = {
  canvas: '#f6f8f8',
  surface: '#ffffff',
  ink: '#17232e',
  muted: '#56616c',
  line: '#d9dfe3',
  controlBorder: '#7d8891',
  accent: '#0e6f68',
  focus: '#2563eb',
  success: '#17703a',
  warning: '#9a4a06',
  danger: '#b42318',
  info: '#1f4fbf',
};

const DARK = {
  canvas: '#0f1519',
  surface: '#161e24',
  ink: '#e6ecef',
  muted: '#9aa6b0',
  line: '#2a353d',
  controlBorder: '#66737d',
  accent: '#3fb8ae',
  focus: '#7aa2f7',
  success: '#4ade80',
  warning: '#f5a524',
  danger: '#f87171',
  info: '#7aa2f7',
};

describe('contrast — WCAG 2.2 AA compliance', () => {
  describe('light theme', () => {
    it('ink on canvas meets AA (4.5:1)', () => {
      expect(meetsAA(LIGHT.ink, LIGHT.canvas)).toBe(true);
    });

    it('ink on surface meets AA (4.5:1)', () => {
      expect(meetsAA(LIGHT.ink, LIGHT.surface)).toBe(true);
    });

    it('muted on canvas meets AA (4.5:1)', () => {
      expect(meetsAA(LIGHT.muted, LIGHT.canvas)).toBe(true);
    });

    it('muted on surface meets AA (4.5:1)', () => {
      expect(meetsAA(LIGHT.muted, LIGHT.surface)).toBe(true);
    });

    it('control-border on surface meets 3:1', () => {
      expect(meetsControlContrast(LIGHT.controlBorder, LIGHT.surface)).toBe(true);
    });

    it('control-border on canvas meets 3:1', () => {
      expect(meetsControlContrast(LIGHT.controlBorder, LIGHT.canvas)).toBe(true);
    });

    it('white on accent meets AA (4.5:1)', () => {
      expect(meetsAA('#ffffff', LIGHT.accent)).toBe(true);
    });

    for (const [name, colour] of [
      ['success', LIGHT.success],
      ['warning', LIGHT.warning],
      ['danger', LIGHT.danger],
      ['info', LIGHT.info],
    ] as const) {
      it(`${name} on surface meets 3:1 (used with icon/text)`, () => {
        expect(meetsControlContrast(colour, LIGHT.surface)).toBe(true);
      });
    }
  });

  describe('dark theme', () => {
    it('ink on canvas meets AA (4.5:1)', () => {
      expect(meetsAA(DARK.ink, DARK.canvas)).toBe(true);
    });

    it('ink on surface meets AA (4.5:1)', () => {
      expect(meetsAA(DARK.ink, DARK.surface)).toBe(true);
    });

    it('muted on canvas meets AA (4.5:1)', () => {
      expect(meetsAA(DARK.muted, DARK.canvas)).toBe(true);
    });

    it('muted on surface meets AA (4.5:1)', () => {
      expect(meetsAA(DARK.muted, DARK.surface)).toBe(true);
    });

    it('control-border on surface meets 3:1', () => {
      expect(meetsControlContrast(DARK.controlBorder, DARK.surface)).toBe(true);
    });

    it('control-border on canvas meets 3:1', () => {
      expect(meetsControlContrast(DARK.controlBorder, DARK.canvas)).toBe(true);
    });

    for (const [name, colour] of [
      ['success', DARK.success],
      ['warning', DARK.warning],
      ['danger', DARK.danger],
      ['info', DARK.info],
    ] as const) {
      it(`${name} on surface meets 3:1 (used with icon/text)`, () => {
        expect(meetsControlContrast(colour, DARK.surface)).toBe(true);
      });
    }
  });

  describe('tenant accent colour validation', () => {
    it('accepts the default accent', () => {
      expect(validateAccentColour(LIGHT.accent, LIGHT.surface)).toBe(true);
    });

    it('rejects a low-contrast accent', () => {
      expect(validateAccentColour('#cccccc', LIGHT.surface)).toBe(false);
    });

    it('accepts a high-contrast custom accent', () => {
      expect(validateAccentColour('#1a5276', '#ffffff')).toBe(true);
    });
  });

  describe('known ratios', () => {
    it('black on white is 21:1', () => {
      expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 0);
    });

    it('white on white is 1:1', () => {
      expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 1);
    });
  });
});
