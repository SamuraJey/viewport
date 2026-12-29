import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileModal } from '../../components/ProfileModal';
import { changeLocale } from '../../i18n';
import { ApiError } from '../../lib/errorHandling';
import { useAuthStore } from '../../stores/authStore';
import type { User } from '../../types';

const { toastMock } = vi.hoisted(() => ({
  toastMock: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    promise: vi.fn(),
  },
}));

vi.mock('sonner', () => ({
  toast: toastMock,
}));

vi.mock('../../services/authService', () => ({
  authService: {
    getCurrentUser: vi.fn(),
    updateProfile: vi.fn(),
    changePassword: vi.fn(),
    deleteAccount: vi.fn(),
    resetDemo: vi.fn(),
  },
}));

const cachedUser: User = {
  id: 'user-1',
  email: 'test@example.com',
  display_name: 'Test',
  storage_used: 0,
  storage_quota: 1000,
};

import { authService } from '../../services/authService';
import { useProfileActions } from '../../hooks/useProfileActions';

describe('useProfileActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: cachedUser });
    vi.mocked(authService.getCurrentUser).mockResolvedValue(cachedUser);
  });

  afterEach(() => {
    useAuthStore.getState().logout();
  });

  const renderHook_ = () =>
    renderHook(() => useProfileActions(true, vi.fn()), {
      wrapper: MemoryRouter,
    });

  it('keeps the session on a rejected deletion and signs out only after success', async () => {
    const credentials = { email: cachedUser.email, password: 'current-password' };
    vi.mocked(authService.deleteAccount)
      .mockRejectedValueOnce(new ApiError(400, 'Invalid credentials'))
      .mockResolvedValueOnce(undefined);
    useAuthStore.getState().login(cachedUser, {
      access_token: 'access-token', refresh_token: 'refresh-token', token_type: 'bearer',
    });
    const { result } = renderHook_();
    await act(async () => {
      expect(await result.current.handleAccountDeletion(credentials)).toBe('Check your email address and current password and try again.');
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(toastMock.success).not.toHaveBeenCalled();

    await act(async () => {
      expect(await result.current.handleAccountDeletion(credentials)).toBeNull();
    });
    expect(useAuthStore.getState()).toMatchObject({ user: null, tokens: null, isAuthenticated: false });
    expect(toastMock.success).toHaveBeenCalledWith('Account deleted');
  });

  it.each(['profile', 'password'])('blocks deletion during a pending %s change', async (kind) => {
    const pending = Promise.withResolvers<never>();
    const user = userEvent.setup();
    render(<ProfileModal isOpen onClose={vi.fn()} />, { wrapper: MemoryRouter });
    if (kind === 'profile') {
      vi.mocked(authService.updateProfile).mockReturnValueOnce(pending.promise);
      await user.click(screen.getByRole('button', { name: 'Save Profile' }));
    } else {
      vi.mocked(authService.changePassword).mockReturnValueOnce(pending.promise);
      await user.click(screen.getByRole('tab', { name: 'Security' }));
      await user.type(screen.getByPlaceholderText('Enter current password'), 'OldPass1!');
      await user.type(screen.getByPlaceholderText('Enter new password'), 'NewPass2!');
      await user.type(screen.getByPlaceholderText('Repeat new password'), 'NewPass2!');
      await user.click(screen.getByRole('button', { name: 'Change Password' }));
    }
    await user.click(screen.getByRole('tab', { name: 'Account' }));
    const button = screen.getByRole('button', { name: 'Delete account' });
    expect(button).toBeDisabled();
    await act(async () => pending.reject(new Error('Save failed')));
    expect(button).toBeEnabled();
  });

  it('uses the cached name and preserves an unsaved edit across language change and profile refresh', async () => {
    const profile = Promise.withResolvers<User>();
    vi.mocked(authService.getCurrentUser).mockReturnValueOnce(profile.promise);
    const user = userEvent.setup();
    render(<ProfileModal isOpen onClose={vi.fn()} />, { wrapper: MemoryRouter });
    const trigger = screen.getByRole('button', { name: 'Language: ENG' });
    const triggerRect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 88, 44));

    try {
      expect(screen.getByRole('textbox', { name: 'Email address' })).toHaveValue(cachedUser.email);
      const name = screen.getByRole('textbox', { name: 'Display name' });
      expect(name).toHaveValue(cachedUser.display_name);
      await user.clear(name);
      await user.click(trigger);
      await user.click(screen.getByRole('button', { name: 'Русский' }));
      const editedName = await screen.findByRole('textbox', { name: 'Отображаемое имя' });
      expect(editedName).toHaveValue('');

      await act(async () => profile.resolve({ ...cachedUser, display_name: 'Server Name', storage_used: 20 }));

      expect(editedName).toHaveValue('');
      expect(useAuthStore.getState().user?.storage_used).toBe(20);
      expect(authService.getCurrentUser).toHaveBeenCalledOnce();
    } finally {
      triggerRect.mockRestore();
      await act(() => changeLocale('en-US'));
    }
  });

  it('relocalizes a failed profile load without reloading or losing a name edit', async () => {
    const user = userEvent.setup();
    vi.mocked(authService.getCurrentUser).mockRejectedValueOnce(new ApiError(503, 'profile unavailable'));
    render(<ProfileModal isOpen onClose={vi.fn()} />, { wrapper: MemoryRouter });
    const trigger = screen.getByRole('button', { name: 'Language: ENG' });
    const triggerRect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 88, 44));
    try {
      expect(await screen.findByRole('alert')).toHaveTextContent('profile unavailable');
      const name = screen.getByRole('textbox', { name: 'Display name' });
      await user.clear(name);
      await user.type(name, 'Unsaved name');
      await user.click(trigger);
      await screen.findByRole('button', { name: 'English' });
      await user.keyboard('{Escape}');
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      await user.click(trigger);
      await user.click(screen.getByRole('button', { name: 'Русский' }));
      expect(await screen.findByText('Не удалось загрузить профиль')).toBeInTheDocument();
      expect(name).toHaveValue('Unsaved name');
      expect(authService.getCurrentUser).toHaveBeenCalledOnce();
    } finally {
      triggerRect.mockRestore();
      await act(() => changeLocale('en-US'));
    }
  });

  it('starts with cached data on reopen and ignores the previous opening’s late reply', async () => {
    const first = Promise.withResolvers<User>();
    const second = Promise.withResolvers<User>();
    vi.mocked(authService.getCurrentUser).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const onClose = vi.fn();
    const { result, rerender } = renderHook(({ open }) => useProfileActions(open, onClose), {
      initialProps: { open: true },
      wrapper: MemoryRouter,
    });

    act(() => result.current.setDisplayName('Abandoned Name'));
    rerender({ open: false });
    rerender({ open: true });
    expect(result.current.displayName).toBe('Test');
    expect(result.current.hasUnsavedChanges).toBe(false);

    await act(async () => second.resolve({ ...cachedUser, display_name: 'Current Name' }));
    await act(async () => first.resolve({ ...cachedUser, display_name: 'Old Name' }));
    expect(result.current.displayName).toBe('Current Name');
    expect(useAuthStore.getState().user?.display_name).toBe('Current Name');
  });

  it('does not restore older cached profile data if the initial request finishes after a save', async () => {
    const initial = Promise.withResolvers<User>();
    vi.mocked(authService.getCurrentUser).mockReturnValueOnce(initial.promise);
    vi.mocked(authService.updateProfile).mockResolvedValue({ ...cachedUser, display_name: 'Saved Name' });
    const { result } = renderHook_();

    act(() => result.current.setDisplayName('Saved Name'));
    await act(() => result.current.handleProfileSave());
    await act(async () => initial.resolve(cachedUser));

    expect(useAuthStore.getState().user?.display_name).toBe('Saved Name');
  });

  it('shows toast.success on profile save', async () => {
    vi.mocked(authService.updateProfile).mockResolvedValue({
      id: 'user-1',
      email: 'test@example.com',
      display_name: 'New Name',
      storage_used: 0,
      storage_quota: 1000,
    } as never);

    const { result, unmount } = renderHook_();

    await act(async () => {
      result.current.setDisplayName('New Name');
    });

    await act(async () => {
      await result.current.handleProfileSave();
    });

    expect(toastMock.success).toHaveBeenCalledWith('Profile updated', {
      description: 'Your display name has been saved.',
    });
    unmount();
  });

  it('shows toast.error on profile save failure (non-401)', async () => {
    vi.mocked(authService.updateProfile).mockRejectedValue({
      response: { status: 500 },
    } as never);

    const { result, unmount } = renderHook_();

    await act(async () => {
      result.current.setDisplayName('New Name');
    });

    await act(async () => {
      await result.current.handleProfileSave();
    });

    expect(toastMock.error).toHaveBeenCalledWith('Failed to update profile');
    expect(toastMock.success).not.toHaveBeenCalled();
    unmount();
  });

  it('shows toast.success on password change', async () => {
    vi.mocked(authService.changePassword).mockResolvedValue({
      message: 'ok',
    } as never);

    const { result, unmount } = renderHook_();

    await act(async () => {
      result.current.setCurrentPassword('oldpass1');
      result.current.setNewPassword('newpass1');
      result.current.setConfirmPassword('newpass1');
    });

    await act(async () => {
      await result.current.handlePasswordChange();
    });

    expect(toastMock.success).toHaveBeenCalledWith('Password changed', {
      description: 'Your new password is now active.',
    });
    unmount();
  });

  it('does NOT toast on password mismatch (inline validation stays)', async () => {
    const { result, unmount } = renderHook_();

    await act(async () => {
      result.current.setNewPassword('newpass1');
      result.current.setConfirmPassword('different1');
    });

    await act(async () => {
      await result.current.handlePasswordChange();
    });

    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(result.current.error).toBe('New password and confirmation do not match');
    unmount();
  });

  it('shows toast.error on password change failure (non-401)', async () => {
    vi.mocked(authService.changePassword).mockRejectedValue({
      response: { status: 400, data: { detail: 'Wrong current password' } },
    } as never);

    const { result, unmount } = renderHook_();

    await act(async () => {
      result.current.setCurrentPassword('wrongpass');
      result.current.setNewPassword('newpass1');
      result.current.setConfirmPassword('newpass1');
    });

    await act(async () => {
      await result.current.handlePasswordChange();
    });

    expect(toastMock.error).toHaveBeenCalledWith('Wrong current password');
    expect(toastMock.success).not.toHaveBeenCalled();
    unmount();
  });
});
