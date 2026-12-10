import { describe, expect, test } from 'vitest';
import { en } from '../../web/src/i18n/en.ts';
import { detectLang, errorText } from '../../web/src/i18n/index.ts';
import { pt } from '../../web/src/i18n/pt.ts';

function leafKeys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafKeys(child, prefix ? `${prefix}.${key}` : key));
}

function leafValues(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [value];
  return Object.values(value).flatMap(leafValues);
}

describe('detectLang', () => {
  test.each([
    ['pt-BR', 'pt'],
    ['pt', 'pt'],
    ['PT-pt', 'pt'],
    ['en-US', 'en'],
    ['es', 'en'],
    ['', 'en'],
  ])('%j → %s', (input, expected) => {
    expect(detectLang(input)).toBe(expected);
  });
});

describe('dictionaries', () => {
  test('pt and en have exactly the same keys', () => {
    expect(leafKeys(en).sort()).toEqual(leafKeys(pt).sort());
  });

  test.each([
    ['pt', pt],
    ['en', en],
  ])('%s has no empty text', (_name, dict) => {
    for (const value of leafValues(dict)) {
      const text = typeof value === 'function' ? value('X') : value;
      expect(typeof text).toBe('string');
      expect((text as string).trim()).not.toBe('');
    }
  });

  test('the two languages actually differ', () => {
    expect(pt.send).not.toBe(en.send);
  });
});

describe('errorText', () => {
  test('translates a known code', () => {
    expect(errorText(pt, 'turn_active')).toBe(pt.errors.turn_active);
    expect(errorText(en, 'turn_active')).toBe(en.errors.turn_active);
  });

  test('falls back to the generic message for an unknown code', () => {
    expect(errorText(en, 'something_new')).toBe(en.errors.generic);
  });

  test('does not resolve inherited object properties as codes', () => {
    expect(errorText(en, 'constructor')).toBe(en.errors.generic);
  });
});
