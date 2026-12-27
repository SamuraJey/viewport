import { useState } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { LanguageSelect } from '../components/LanguageSelect';
import { PublicGalleryGridControls } from '../components/public-gallery/PublicGalleryGridControls';
import { changeLocale, getLocale, languages, t, translateKnownMessage, useLocale } from './index';

function FormHarness() {
  useLocale();
  const [name, setName] = useState('Uncommitted name');
  const [error] = useState('Password is required');

  return (
    <form>
      <label>
        {t('Email')}
        <input
          aria-label={t('Email')}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <p role="alert">{translateKnownMessage(error, 'Something went wrong')}</p>
      <LanguageSelect />
    </form>
  );
}

function PublicGridHarness() {
  return (
    <>
      <PublicGalleryGridControls
        gridLayout="masonry"
        gridDensity="large"
        onLayoutChange={() => {}}
        onDensityChange={() => {}}
      />
      <LanguageSelect />
    </>
  );
}

async function chooseLanguage(user: UserEvent, name: string) {
  await user.click(screen.getByRole('button', { name: /^Language: / }));
  await user.click(screen.getByRole('button', { name }));
}

beforeEach(() => {
  // Headless UI closes popovers whose trigger has no layout box in jsdom.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 88, 44));
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await changeLocale('en-US');
});

describe('live interface language switching', () => {
  it('updates labels and validation feedback without resetting an edited form', async () => {
    await changeLocale('en-US');
    const user = userEvent.setup();
    render(<FormHarness />);
    const input = screen.getByRole('textbox', { name: 'Email' });

    await user.clear(input);
    await user.type(input, 'draft@example.test');
    expect(screen.getByRole('alert')).toHaveTextContent('Password is required');

    await chooseLanguage(user, 'Русский');

    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Эл. почта' })).toHaveValue('draft@example.test');
      expect(screen.getByRole('alert')).toHaveTextContent('Введите пароль');
      expect(document.documentElement).toHaveAttribute('lang', 'ru-RU');
    });
  });

  it('updates public grid labels after a live language switch', async () => {
    await changeLocale('en-US');
    const user = userEvent.setup();
    render(<PublicGridHarness />);
    expect(screen.getAllByRole('button', { name: 'Masonry' }).length).toBeGreaterThan(0);

    await chooseLanguage(user, 'Русский');

    await waitFor(() => {
      expect(screen.queryAllByRole('button', { name: 'Masonry' })).toHaveLength(0);
      expect(screen.getAllByRole('button', { name: 'Мозаика' }).length).toBeGreaterThan(0);
    });
  });

  it('lets the selector cancel a pending catalog load by choosing the current language', async () => {
    const user = userEvent.setup();
    render(<LanguageSelect />);
    const russian = languages[1];
    const { promise, resolve } = Promise.withResolvers<void>();
    const catalog = promise.then(russian.load);
    vi.spyOn(russian, 'load').mockReturnValue(catalog);

    await chooseLanguage(user, 'Русский');
    expect(screen.getByRole('button', { name: 'Language: RU' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Loading language…');
    expect(document.documentElement).toHaveAttribute('lang', 'en-US');

    await user.click(screen.getByRole('button', { name: 'Language: RU' }));
    const committed = screen.getByRole('button', { name: 'English', pressed: true });
    expect(screen.getByRole('button', { name: 'Русский', pressed: false })).toBeInTheDocument();
    await user.click(committed);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await act(async () => {
      resolve();
      await catalog;
    });

    expect(screen.getByRole('button', { name: 'Language: ENG' })).toHaveFocus();
    expect(window.localStorage.getItem('viewport-language')).toBe('en-US');
    expect(document.documentElement).toHaveAttribute('lang', 'en-US');
  });

  it('restores the committed selection after a catalog failure and allows retry', async () => {
    vi.spyOn(languages[1], 'load').mockRejectedValueOnce(new Error('Catalog unavailable'));
    const showError = vi.spyOn(toast, 'error');
    const user = userEvent.setup();
    render(<LanguageSelect />);

    await chooseLanguage(user, 'Русский');
    expect(screen.getByRole('button', { name: 'Language: ENG' })).toHaveFocus();
    expect(showError).toHaveBeenCalledWith('Could not load the selected language.');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(document.documentElement).toHaveAttribute('lang', 'en-US');

    await chooseLanguage(user, 'Русский');
    await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'ru-RU'));
  });

  it('lets a keyboard user open the language panel and Escape back to the trigger', async () => {
    const user = userEvent.setup();
    render(<LanguageSelect />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: 'Language: ENG' });
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'English' })).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps blocked storage choices in memory', async () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Access denied', 'SecurityError');
    });
    await changeLocale('ru-RU');
    expect(getLocale()).toBe('ru-RU');
    expect(document.documentElement.lang).toBe('ru-RU');
  });
});
