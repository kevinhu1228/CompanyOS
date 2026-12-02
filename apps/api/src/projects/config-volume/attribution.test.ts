import { describe, expect, test } from 'bun:test';
import { ATTRIBUTION_LIMITS, configAttribution, plainAttribution } from './attribution';

const cp = (...points: number[]) => String.fromCodePoint(...points);
const RLO = cp(0x202e);
const LRI = cp(0x2066);
const PDI = cp(0x2069);
const ZWSP = cp(0x200b);
const LINE_SEPARATOR = cp(0x2028);
/** What Platinum refuses in a name (docs/volumes.md "Characters"). */
const NAME_REFUSED = new RegExp(`[${cp(0x202a)}-${cp(0x202e)}${cp(0x2066)}-${cp(0x2069)}${cp(0x2028)}${cp(0x2029)}]|\\p{Cc}`, 'u');
/** Platinum's "visible": not Z, not C, not a filler (docs/volumes.md "Fields"). */
const VISIBLE = new RegExp(`[^\\p{C}\\p{Z}${cp(0x115f, 0x1160, 0x3164, 0xffa0, 0x2800)}]`, 'u');
const points = (s: string) => [...s].length;
const person = (label: string) => ({ kind: 'person' as const, id: 'user-1', label });

describe('config attribution', () => {
  test('a label Platinum reads as blank falls back to the id', () => {
    // The fillers, the blank braille pattern, private use, unassigned and a noncharacter.
    for (const blank of [0x3164, 0x115f, 0x1160, 0xffa0, 0x2800, 0xe000, 0xf8ff, 0x0378, 0xffff]) {
      expect([blank, configAttribution(person(cp(blank, blank)), 'Save').on_behalf_of.label]).toEqual([blank, 'user-1']);
    }
    expect(configAttribution(person(`${ZWSP}${cp(0xfeff, 0x00a0)} ${RLO}`), 'Save').on_behalf_of.label).toBe('user-1');
  });

  test('a label whose only visible character is past the cap falls back to the id', () => {
    expect(configAttribution(person(`${` ${ZWSP}`.repeat(150)}x`), 'Save').on_behalf_of.label).toBe('user-1');
    expect(configAttribution(person(`${cp(0x3164).repeat(200)}x`), 'Save').on_behalf_of.label).toBe('user-1');
  });

  test('a name with a bidi override keeps its visible text and loses the controls', () => {
    const said = configAttribution({ kind: 'agent', id: 'session-1', label: `Example ${RLO}Agent${PDI} ${LRI}two${LINE_SEPARATOR}\n\tx\r` }, 'Save');
    expect(said.on_behalf_of.label).toBe('Example Agent twox');
    expect(NAME_REFUSED.test(said.on_behalf_of.label)).toBe(false);
  });

  test('joiners and direction marks beside visible text stay', () => {
    const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    expect(configAttribution(person(`A${cp(0x200e)} ${family}`), 'Save').on_behalf_of.label).toBe(`A${cp(0x200e)} ${family}`);
  });

  test('a 300-character name is cut to 200 code points without splitting a pair', () => {
    const said = configAttribution(person(`${'a'.repeat(150)}${cp(0x1f600).repeat(150)}`), 'Save');
    expect(points(said.on_behalf_of.label)).toBe(ATTRIBUTION_LIMITS.label);
    expect(said.on_behalf_of.label.endsWith(cp(0x1f600))).toBe(true);
  });

  test('a 5,000-character message is cut to 2,000 code points and keeps its lines', () => {
    const said = configAttribution(person('Example User'), `line one\nline two\t${'x'.repeat(4_990)}`);
    expect(points(said.message!)).toBe(ATTRIBUTION_LIMITS.message);
    expect(said.message!.startsWith('line one\nline two\t')).toBe(true);
  });

  test('a blank message is not sent; control characters other than a newline and a tab are dropped', () => {
    for (const blank of ['', ` ${ZWSP}\n\t`, '\n\n\t', cp(0x2800), cp(0x3164, 0x3164), cp(0xe000), cp(0x200b, 0x2060, 0xfeff)]) {
      expect(configAttribution(person('A'), blank).message).toBeUndefined();
    }
    expect(configAttribution(person('A'), `line1\r\nline2${cp(0, 7)}\tend`).message).toBe('line1\nline2\tend');
    expect(configAttribution(person('A'), 'a\uD83D').message).toBe('a');
  });

  test('every value the cleaner sends passes Platinum\'s rule', () => {
    const labels = [`${ZWSP}x${RLO}`, cp(0x3164), 'a\uD800b', `${'k'.repeat(40)}`, `${cp(0x0378)}y`];
    for (const label of labels) {
      const { on_behalf_of: o, message } = configAttribution({ kind: 'agent', id: label, label }, `${label}\n`);
      for (const [value, max] of [[o.kind, 32], [o.id, 128], [o.label, 200]] as const) {
        expect(VISIBLE.test(value) && !NAME_REFUSED.test(value) && points(value) <= max).toBe(true);
      }
      if (message !== undefined) expect(VISIBLE.test(message)).toBe(true);
    }
  });

  test('a system author with no id is named by its kind; plain attribution names the id and drops the message', () => {
    expect(configAttribution({ kind: 'system', id: null, label: '' }, 'Import').on_behalf_of).toEqual({ kind: 'system', id: 'system', label: 'system' });
    expect(plainAttribution(configAttribution(person('Example User'), 'Edit'))).toEqual({ on_behalf_of: { kind: 'person', id: 'user-1', label: 'user-1' } });
  });
});
