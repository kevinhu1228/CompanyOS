import { describe, expect, test } from 'bun:test';
import { BUTTON_LABEL_MAX_FONT_SCALE, maxFontScaleForBox } from './font-scale';
import { BUTTON_BOX } from './hit-target';
import mobileType from './type-scale.json';

describe('maxFontScaleForBox', () => {
  test('scale at which the line fills the box, floored to 0.05', () => {
    expect(maxFontScaleForBox(36, 20)).toBe(1.8);
    expect(maxFontScaleForBox(44, 24)).toBe(1.8);
    expect(maxFontScaleForBox(40, 20)).toBe(2);
  });
  test('never below 1: the default size is never shrunk', () => {
    expect(maxFontScaleForBox(16, 20)).toBe(1);
  });
  test('the capped line never exceeds the box', () => {
    for (const [box, line] of [[36, 20], [44, 24], [48, 24], [33, 17]] as const) {
      expect(line * maxFontScaleForBox(box, line)).toBeLessThanOrEqual(box);
    }
  });
});

describe('BUTTON_LABEL_MAX_FONT_SCALE', () => {
  test.each([
    ['sm', 20, 1.8],
    ['default', 20, 2],
    ['lg', mobileType.body.lineHeight, 2],
    ['xl', mobileType.body.lineHeight, 2.15],
  ] as const)('%s keeps the largest supported scale that fits', (size, lineHeight, expected) => {
    const cap = BUTTON_LABEL_MAX_FONT_SCALE[size];
    const { height } = BUTTON_BOX[size];
    expect(cap).toBe(expected);
    expect(lineHeight * cap).toBeLessThanOrEqual(height);
    expect(lineHeight * (cap + 0.05)).toBeGreaterThan(height);
  });
});
