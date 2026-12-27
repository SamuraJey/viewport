import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ShareLinkSettingsModal } from '../../../components/share-links/ShareLinkSettingsModal';
import { changeLocale } from '../../../i18n';
import type { ShareLink } from '../../../types';

const fillInput = (input: HTMLElement, value: string) => {
  fireEvent.change(input, { target: { value } });
};

const createdLink: ShareLink = {
  id: 'created-link',
  label: null,
  is_active: true,
  expires_at: null,
  views: 0,
  zip_downloads: 0,
  single_downloads: 0,
  created_at: '2026-04-15T10:00:00Z',
  updated_at: '2026-04-15T10:00:00Z',
};

describe('ShareLinkSettingsModal', () => {
  it('shows and hides a new password by keyboard without changing it or submitting', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);
    render(<ShareLinkSettingsModal isOpen mode="create" onClose={vi.fn()} onCreate={onCreate} />);

    await user.click(screen.getByRole('button', { name: /require password/i }));
    const input = screen.getByLabelText('New share password');
    await user.type(input, 'Client-password-123');
    expect(input).toHaveAttribute('type', 'password');

    await user.tab();
    expect(screen.getByRole('button', { name: 'Show password' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveValue('Client-password-123');
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveFocus();

    await user.keyboard(' ');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveValue('Client-password-123');
    expect(onCreate).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /create link/i }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        label: null,
        is_active: true,
        expires_at: null,
        password: 'Client-password-123',
      }),
    );
  });

  it('hides the password again after changing password protection', async () => {
    const user = userEvent.setup();
    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(createdLink)}
      />,
    );

    await user.click(screen.getByRole('button', { name: /require password/i }));
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(screen.getByLabelText('New share password')).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: /no password/i }));
    expect(screen.queryByLabelText('New share password')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /require password/i }));
    expect(screen.getByLabelText('New share password')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Show password' })).toBeInTheDocument();
  });

  it('allows showing a replacement password and disables the toggle while saving', async () => {
    const user = userEvent.setup();
    let finishSave!: () => void;
    const onSave = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    const onClose = vi.fn();
    render(
      <ShareLinkSettingsModal
        isOpen
        mode="edit"
        link={{ ...createdLink, has_password: true }}
        onClose={onClose}
        onSave={onSave}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /access/i }));
    await user.click(screen.getByRole('button', { name: /replace password/i }));
    const input = screen.getByLabelText('New share password');
    expect(input).toHaveAttribute('type', 'password');
    await user.type(input, 'Replacement-password-123');
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(input).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Hide password' })).toBeDisabled();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        password: 'Replacement-password-123',
      }),
    );
    finishSave();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('renders setup content in order before creating a link', async () => {
    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(createdLink)}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: /create share link/i });
    expect(within(dialog).getByText('Link identity')).toBeInTheDocument();
    expect(within(dialog).getByText('Availability')).toBeInTheDocument();
    expect(within(dialog).getAllByText('Expiration')[0]).toBeInTheDocument();

    const linkIdentity = within(dialog).getByText('Link identity');
    const availability = within(dialog).getByText('Availability');
    expect(
      linkIdentity.compareDocumentPosition(availability) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(within(dialog).getByRole('tab', { name: /selection/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: /review/i })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(dialog).getByRole('tab', { name: /selection/i }));
    expect(within(dialog).getByText('Client photo selection')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('tab', { name: /review/i }));
    expect(within(dialog).getAllByText('Review')[0]).toBeInTheDocument();
  });

  it('creates an active no-expiration link by submitting the visible setup', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);
    const onClose = vi.fn();

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={onClose}
        onCreate={onCreate}
      />,
    );

    fillInput(screen.getByLabelText(/share link internal label/i), 'Client proofing');
    await user.click(screen.getByRole('button', { name: /create link/i }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        label: 'Client proofing',
        is_active: true,
        expires_at: null,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('Share link created')).not.toBeInTheDocument();
  });

  it('rejects past and current UTC expirations on submit and accepts a future time', async () => {
    vi.setSystemTime(new Date('2026-04-15T11:59:00Z'));
    try {
      const user = userEvent.setup();
      const onCreate = vi.fn().mockResolvedValue(createdLink);
      const onClose = vi.fn();
      render(<ShareLinkSettingsModal isOpen mode="create" onClose={onClose} onCreate={onCreate} />);

      await user.click(screen.getByRole('button', { name: /custom date/i }));
      const calendar = screen.getByRole('button', { name: /custom expiration/i });
      vi.spyOn(calendar, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 16, 160, 44));
      await user.click(calendar);
      await user.click(screen.getByRole('button', { name: 'Today' }));

      const time = screen.getByLabelText('Expiration time in UTC');
      const submit = screen.getByRole('button', { name: /create link/i });
      await user.click(submit);
      expect(screen.getByRole('alert')).toHaveTextContent('Choose a future expiration');
      for (const control of [calendar, time]) {
        expect(control).toHaveAttribute('aria-invalid', 'true');
        expect(control).toHaveAccessibleDescription(
          'Choose a future expiration date and time (UTC).',
        );
      }
      expect(onCreate).not.toHaveBeenCalled();

      fillInput(time, '12:00');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      for (const control of [calendar, time]) {
        expect(control).not.toHaveAttribute('aria-invalid');
        expect(control).not.toHaveAttribute('aria-describedby');
      }
      vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
      await user.click(submit);
      expect(screen.getByRole('alert')).toHaveTextContent('Choose a future expiration');
      expect(onCreate).not.toHaveBeenCalled();

      fillInput(time, '12:01');
      await user.click(submit);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ expires_at: '2026-04-15T12:01:00.000Z' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates a share link when Enter is pressed in the label field', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);
    const onClose = vi.fn();

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={onClose}
        onCreate={onCreate}
      />,
    );

    await user.type(screen.getByLabelText(/share link internal label/i), 'Keyboard link{Enter}');

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        label: 'Keyboard link',
        is_active: true,
        expires_at: null,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('supports creating a paused draft link', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue({ ...createdLink, is_active: false });
    const onClose = vi.fn();

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={onClose}
        onCreate={onCreate}
      />,
    );

    await user.click(screen.getByRole('button', { name: /create paused/i }));
    await user.click(screen.getByRole('button', { name: /create link/i }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        label: null,
        is_active: false,
        expires_at: null,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it.each([undefined, 'Выбранные фото'])('saves selection after a language switch with title %s', async (title) => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);
    const onSaveSelectionConfig = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={onClose}
        onCreate={onCreate}
        onSaveSelectionConfig={onSaveSelectionConfig}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /selection/i }));
    await user.click(screen.getByRole('switch', { name: /enable client photo selection/i }));
    try {
      const input = screen.getByLabelText('List title');
      expect(input).toHaveValue('');
      expect(input).toHaveAttribute('placeholder', 'Selected photos');
      if (title) fillInput(input, title);

      await act(() => changeLocale('ru-RU'));
      expect(screen.getByLabelText('Название списка')).toHaveValue(title ?? '');
      expect(input).toHaveAttribute('placeholder', 'Выбранные фото');
      await user.click(screen.getByRole('button', { name: 'Создать ссылку' }));

      await waitFor(() => {
        expect(onSaveSelectionConfig).toHaveBeenCalledWith('created-link', {
          is_enabled: true,
          ...(title === undefined ? {} : { list_title: title }),
          limit_enabled: false,
          limit_value: null,
          allow_photo_comments: false,
          require_email: false,
          require_phone: false,
          require_client_note: false,
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('does not write selection settings for an otherwise untouched draft after switching language', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSaveSelectionConfig = vi.fn();
    render(<ShareLinkSettingsModal
      isOpen
      mode="create"
      onClose={onClose}
      onCreate={vi.fn().mockResolvedValue(createdLink)}
      onSaveSelectionConfig={onSaveSelectionConfig}
    />);

    try {
      await act(() => changeLocale('ru-RU'));
      await user.click(screen.getByRole('button', { name: 'Создать ссылку' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(onSaveSelectionConfig).not.toHaveBeenCalled();
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('keeps the created-link recovery state open when selection settings fail to save', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);
    const onClose = vi.fn();

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={onClose}
        onCreate={onCreate}
        onSaveSelectionConfig={vi.fn().mockRejectedValue(new Error('Selection save failed'))}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /selection/i }));
    await user.click(screen.getByRole('switch', { name: /enable client photo selection/i }));
    await user.click(screen.getByRole('button', { name: /create link/i }));

    expect(await screen.findByText('Share link created')).toBeInTheDocument();
    expect(screen.getByText('Selection save failed')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('blocks fractional selection limits', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(createdLink);

    render(
      <ShareLinkSettingsModal
        isOpen
        mode="create"
        galleryName="Client Gallery"
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /selection/i }));
    await user.click(screen.getByRole('switch', { name: /limit selection count/i }));

    const limitInput = screen.getByLabelText('Selection limit');
    fillInput(limitInput, '1.5');

    const submitButton = screen.getByRole('button', { name: /create link/i });
    expect(submitButton).toBeDisabled();
    expect(screen.getByText('Selection limit must be at least 1.')).toBeInTheDocument();

    fillInput(limitInput, '3');
    expect(submitButton).toBeEnabled();
  });
});
