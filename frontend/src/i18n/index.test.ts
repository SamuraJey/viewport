import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preferenceKey = 'viewport-language';

beforeEach(() => {
  vi.resetModules();
  window.localStorage.removeItem(preferenceKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.removeItem(preferenceKey);
});

describe('interface language', () => {
  it('falls back to the English source when the visitor has no supported locale', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-CA', 'de-DE']);
    window.localStorage.setItem(preferenceKey, 'es-ES');
    const { locale, t } = await import('./index');

    expect(locale).toBe('en-US');
    expect(t('Save')).toBe('Save');
    expect(t('Hello {name}', { name: 'Alina' })).toBe('Hello Alina');
  });

  it('matches a supported language regardless of browser region when storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Access denied', 'SecurityError');
    });
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['uk-UA', 'ru-KZ', 'en-GB']);
    const { locale, t } = await import('./index');

    expect(locale).toBe('ru-RU');
    expect(t('Save')).toBe('Сохранить');
    expect(t('Untranslated {name}', { name: 'Summer' })).toBe('Untranslated Summer');
    expect(t('__proto__')).toBe('__proto__');
  });

  it('prefers an explicit choice and applies Russian plural categories and named interpolation', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-GB']);
    window.localStorage.setItem(preferenceKey, 'ru-RU');
    const { locale, t } = await import('./index');

    expect(locale).toBe('ru-RU');
    expect([1, 2, 5, 11, 21, 1.5].map((count) => t('{count} galleries', { count })))
      .toEqual(['1 галерея', '2 галереи', '5 галерей', '11 галерей', '21 галерея', '1,5 галереи']);
    expect(t('Rename {filename}', { filename: '{Summer}.jpg' })).toBe('Переименовать «{Summer}.jpg»');
  });
});
