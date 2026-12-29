import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { authService } from '../services/authService';
import { toast } from 'sonner';
import { useAuthStore } from '../stores/authStore';
import { t, translateKnownMessage } from '../i18n';
import { handleApiError, type ErrorFeedback } from '../lib/errorHandling';

export const useProfileActions = (isOpen: boolean, onClose: () => void) => {
  const [displayNameDraft, setDisplayName] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);

  const saveRevision = useRef(0);

  // Start each opening with the cached profile, not the previous draft.
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setError(null);
      setDisplayName(null);
    }
  }

  const navigate = useNavigate();
  const { user, setUser, logout } = useAuthStore();
  const userId = user?.id;
  const email = user?.email ?? '';
  const displayName = displayNameDraft ?? user?.display_name ?? '';

  const storageUsed = user?.storage_used ?? 0;
  const storageQuota = user?.storage_quota ?? 0;
  const storagePercent = useMemo(
    () => (storageQuota > 0 ? Math.min(100, Math.round((storageUsed / storageQuota) * 100)) : 0),
    [storageUsed, storageQuota],
  );

  useEffect(() => {
    if (!isOpen || !userId) return;
    const revision = saveRevision.current;
    let cancelled = false;
    authService
      .getCurrentUser()
      .then((fetchedUser) => {
        if (!cancelled && revision === saveRevision.current) setUser(fetchedUser);
      })
      .catch((err: unknown) => {
        if (cancelled || revision !== saveRevision.current) return;
        const apiError = handleApiError(err);
        if (apiError.statusCode === 401) {
          logout();
          navigate('/auth/login');
        } else {
          setError({ error: apiError, fallback: 'Failed to load profile' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, userId, setUser, logout, navigate]);

  const handleProfileSave = useCallback(async () => {
    setError(null);
    setSavingProfile(true);
    try {
      const updated = await authService.updateProfile({ display_name: displayName });
      // A read started before saving must not restore older cached data.
      saveRevision.current++;
      setUser(updated);
      onClose();
      toast.success(t('Profile updated'), { description: t('Your display name has been saved.') });
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 401) {
        logout();
        navigate('/auth/login');
      } else {
        toast.error(t('Failed to update profile'));
      }
    } finally {
      setSavingProfile(false);
    }
  }, [displayName, setUser, onClose, logout, navigate]);

  const handlePasswordChange = useCallback(async () => {
    setError(null);
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match');
      return;
    }
    setChangingPassword(true);
    try {
      await authService.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
        confirm_password: confirmPassword,
      });
      onClose();
      toast.success(t('Password changed'), { description: t('Your new password is now active.') });
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 401) {
        logout();
        navigate('/auth/login');
      } else {
        const detail = (err as { response?: { data?: { detail?: string } } })?.response?.data
          ?.detail;
        toast.error(detail
          ? translateKnownMessage(detail, 'Failed to change password')
          : t('Failed to change password'));
      }
    } finally {
      setChangingPassword(false);
    }
  }, [currentPassword, newPassword, confirmPassword, onClose, logout, navigate]);

  const handleLogout = useCallback(() => {
    saveRevision.current++;
    logout();
    navigate('/auth/login');
    onClose();
  }, [logout, navigate, onClose]);

  const handleAccountDeletion = useCallback(async (credentials?: { email: string; password: string }): Promise<ErrorFeedback | null> => {
    setDeletingAccount(true);
    try {
      if (credentials) {
        await authService.deleteAccount(credentials);
      } else {
        authService.resetDemo();
      }
      handleLogout();
      toast.success(credentials ? t('Account deleted') : t('Demo reset'));
      return null;
    } catch (err: unknown) {
      const error = handleApiError(err);
      if (error.statusCode === 401) {
        handleLogout();
        return null;
      }
      if (error.statusCode === 400 || error.statusCode === 422) {
        return 'Check your email address and current password and try again.';
      }
      if (error.statusCode === 429) {
        return { error, fallback: 'Too many requests. Please wait a moment and try again.' };
      }
      return credentials ? 'Could not delete your account. Try again.' : 'Could not reset the demo. Try again.';
    } finally {
      setDeletingAccount(false);
    }
  }, [handleLogout]);

  return {
    user,
    email,
    displayName,
    setDisplayName,
    currentPassword,
    setCurrentPassword,
    newPassword,
    setNewPassword,
    confirmPassword,
    setConfirmPassword,
    error,
    savingProfile,
    changingPassword,
    hasUnsavedChanges: displayName !== (user?.display_name ?? '') ||
      Boolean(currentPassword || newPassword || confirmPassword),
    storageUsed,
    storageQuota,
    storagePercent,
    handleProfileSave,
    handlePasswordChange,
    handleLogout,
    deletingAccount,
    handleAccountDeletion,
  };
};
