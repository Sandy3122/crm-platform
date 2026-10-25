import { describe, expect, it } from 'vitest';
import { contrastRatio, meetsAA, meetsControlContrast, validateAccentColour } from './contrast.ts';

const LIGHT = {
  canvas: '#f8f9fb',
  surface: '#ffffff',
  ink: '#0f172a',
  muted: '#556677',
  line: '#e2e8f0',
  controlBorder: '#64748b',
  accent: '#4f46e5',
  onAccent: '#ffffff',
  focus: '#6366f1',
  success: '#047857',
  warning: '#a44b08',
  danger: '#b91c1c',
  info: '#2563eb',
};

const DARK = {
  canvas: '#000000',
  surface: '#0a0a0a',
  ink: '#f1f5f9',
  muted: '#94a3b8',
  line: '#1a1a1a',
  controlBorder: '#606060',
  accent: '#818cf8',
  onAccent: '#000000',
  focus: '#818cf8',
  success: '#34d399',
  warning: '#fbbf24',
  danger: '#f87171',
  info: '#60a5fa',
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

    it('on-accent on accent meets AA (4.5:1)', () => {
      expect(meetsAA(LIGHT.onAccent, LIGHT.accent)).toBe(true);
    });

    it('on-danger on danger meets AA (4.5:1)', () => {
      expect(meetsAA('#ffffff', LIGHT.danger)).toBe(true);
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

    it('on-accent on accent meets AA (4.5:1)', () => {
      expect(meetsAA(DARK.onAccent, DARK.accent)).toBe(true);
    });

    it('on-danger on danger meets AA (4.5:1)', () => {
      expect(meetsAA('#000000', DARK.danger)).toBe(true);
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
