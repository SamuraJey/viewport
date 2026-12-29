import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { TriangleAlert, LogOut, Trash2 } from 'lucide-react';
import { t } from '../../i18n';
import { localizeError, type ErrorFeedback } from '../../lib/errorHandling';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';

interface ProfileDangerZoneSectionProps {
  isDemo: boolean;
  deleteDisabled: boolean;
  onRequestDelete: () => void;
  onLogout: () => void;
  deleteButtonRef: RefObject<HTMLButtonElement | null>;
}

interface ProfileAccountDeletionDialogProps {
  isDemo: boolean;
  busy: boolean;
  onDelete: (credentials?: { email: string; password: string }) => Promise<ErrorFeedback | null>;
  onClose: () => void;
}

const button = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50';
const secondaryButton = `${button} border border-border bg-surface text-text hover:bg-surface-2`;
const dangerButton = `${button} bg-red-700 text-white hover:bg-red-800`;
const field = 'block min-h-11 w-full rounded-xl border border-border bg-surface px-3 py-2 text-base text-text focus-visible:outline-2 focus-visible:outline-accent';

export const ProfileAccountDeletionDialog = ({ isDemo, busy, onDelete, onClose }: ProfileAccountDeletionDialogProps) => {
  const [step, setStep] = useState<'warning' | 'credentials'>('warning');
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (step === 'credentials') titleRef.current?.focus();
  }, [step]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || (!isDemo && step !== 'credentials')) return;
    setError(null);
    const form = event.currentTarget;
    const values = isDemo ? null : new FormData(form);
    const password = String(values?.get('password') ?? '');
    if (values && new TextEncoder().encode(password).length > 72) {
      setError('Your password must be at most 72 bytes.');
      return;
    }
    const passwordField = form.elements.namedItem('password');
    if (passwordField instanceof HTMLInputElement) passwordField.value = '';
    const failure = await onDelete(values ? { email: String(values.get('email')).trim(), password } : undefined);
    if (failure) setError(failure);
    else onClose();
  };

  const warning = isDemo
    ? t('This clears changes made in this browser and signs you out. You can open a fresh demo anytime.')
    : t('Your account, projects, galleries, and uploaded media will be permanently deleted. Shared links will stop working. This cannot be undone.');

  return (
    <AppDialog open onClose={onClose} canClose={!busy} initialFocusRef={cancelRef} size="sm">
        <form onSubmit={submit} className="space-y-5 rounded-2xl border border-border bg-surface p-5 text-text sm:p-6" aria-busy={busy}>
          <div ref={titleRef} tabIndex={-1} className="space-y-2">
            <AppDialogTitle className="text-xl font-bold">
              {isDemo ? t('Reset demo?') : step === 'warning' ? t('Delete your account?') : t('Confirm account deletion')}
            </AppDialogTitle>
            <AppDialogDescription className="text-sm text-muted">
              {step === 'credentials' ? t('Enter your account email and current password to permanently delete your account.') : warning}
            </AppDialogDescription>
          </div>

          {step === 'credentials' && (
            <fieldset disabled={busy} className="space-y-3">
              <label className="block space-y-1 text-sm font-semibold">
                <span>{t('Email address')}</span>
                <input className={field} name="email" type="email" autoComplete="username" required />
              </label>
              <label className="block space-y-1 text-sm font-semibold">
                <span>{t('Current password')}</span>
                <input className={field} name="password" type="password" autoComplete="current-password" minLength={8} required />
              </label>
            </fieldset>
          )}

          {error && <p className="rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-sm" role="alert">{localizeError(error)}</p>}

          <div className="flex flex-wrap justify-end gap-2">
            <button ref={cancelRef} type="button" onClick={onClose} disabled={busy} className={secondaryButton}>
              {t('Cancel')}
            </button>
            {step === 'warning' && !isDemo ? (
              <button key="continue" type="button" onClick={() => setStep('credentials')} className={secondaryButton}>
                {t('Continue')}
              </button>
            ) : (
              <button key="submit" type="submit" disabled={busy} className={dangerButton}>
                {isDemo ? t('Reset demo') : busy ? t('Deleting account…') : t('Permanently delete account')}
              </button>
            )}
          </div>
        </form>
      </AppDialog>
  );
};

export const ProfileDangerZoneSection = ({ isDemo, deleteDisabled, onRequestDelete, onLogout, deleteButtonRef }: ProfileDangerZoneSectionProps) => {
  const descriptionId = useId();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border/50 bg-surface-1/60 p-4 dark:bg-surface-dark-1/40">
        <div>
          <p className="text-sm font-semibold text-text">{t('Sign out')}</p>
          <p className="mt-0.5 text-xs text-muted">{t('End your current session on this device.')}</p>
        </div>
        <button type="button" onClick={onLogout} className={secondaryButton}>
          <LogOut className="size-4" aria-hidden="true" />
          {t('Logout')}
        </button>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-danger/30 bg-danger/5 p-4">
        <div className="min-w-0 flex-1 basis-44">
          <p className="flex items-center gap-2 text-sm font-semibold text-text">
            <TriangleAlert className="size-4 shrink-0 text-danger" aria-hidden="true" />
            {isDemo ? t('Reset demo') : t('Delete account')}
          </p>
          <p id={descriptionId} className="mt-1 text-sm text-muted">
            {isDemo ? t('Discard your changes to this demo.') : t('Permanently remove your account and its data.')}
          </p>
        </div>
        <button ref={deleteButtonRef} type="button" disabled={deleteDisabled} aria-describedby={descriptionId} onClick={onRequestDelete} className={dangerButton}>
          <Trash2 className="size-4" aria-hidden="true" />
          {isDemo ? t('Reset demo') : t('Delete account')}
        </button>
      </div>
    </div>
  );
};
