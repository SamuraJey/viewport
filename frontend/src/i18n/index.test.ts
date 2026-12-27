import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preferenceKey = 'viewport-language';

beforeEach(() => {
  vi.resetModules();
  window.localStorage.removeItem(preferenceKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.removeItem(preferenceKey);
  document.documentElement.lang = 'en-US';
});

describe('interface language', () => {
  it('falls back to the English source when the visitor has no supported locale', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-CA', 'de-DE']);
    window.localStorage.setItem(preferenceKey, 'es-ES');
    const { getLocale, t, initializeLocale } = await import('./index');
    await initializeLocale();

    expect(getLocale()).toBe('en-US');
    expect(t('Save')).toBe('Save');
    expect(t('Rename {filename}', { filename: 'draft.jpg' })).toBe('Rename draft.jpg');
  });

  it('matches a supported language regardless of browser region when storage is blocked', async () => {
    window.localStorage.setItem(preferenceKey, 'en-US');
    vi.spyOn(window.localStorage, 'getItem').mockImplementationOnce(() => {
      throw new DOMException('Access denied', 'SecurityError');
    });
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['uk-UA', 'ru-KZ', 'en-GB']);
    const { getLocale, t, translateKnownMessage, initializeLocale } = await import('./index');
    await initializeLocale();

    expect(getLocale()).toBe('ru-RU');
    expect(t('Save')).toBe('Сохранить');
    expect(translateKnownMessage('Untranslated Summer', 'Save')).toBe('Сохранить');
  });

  it('prefers an explicit choice and applies Russian plural categories and named interpolation', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-GB']);
    window.localStorage.setItem(preferenceKey, 'ru-RU');
    const { getLocale, t, initializeLocale } = await import('./index');
    const loading = initializeLocale();
    expect(getLocale()).toBe('en-US');
    await loading;

    expect(getLocale()).toBe('ru-RU');
    expect([1, 2, 5, 11, 21, 1.5].map((count) => t('{count} galleries', { count })))
      .toEqual(['1 галерея', '2 галереи', '5 галерей', '11 галерей', '21 галерея', '1,5 галереи']);
    expect(document.documentElement.lang).toBe('ru-RU');
    expect(t('Rename {filename}', { filename: '{Summer}.jpg' })).toBe('Переименовать «{Summer}.jpg»');
  });

  it('opens in English after a failed preferred catalog without overwriting the saved preference', async () => {
    window.localStorage.setItem(preferenceKey, 'ru-RU');
    const { getLocale, languages, initializeLocale, t } = await import('./index');
    vi.spyOn(languages[1], 'load').mockRejectedValueOnce(new Error('Catalog unavailable'));

    await initializeLocale();

    expect(getLocale()).toBe('en-US');
    expect(t('Save')).toBe('Save');
    expect(window.localStorage.getItem(preferenceKey)).toBe('ru-RU');
  });
});
