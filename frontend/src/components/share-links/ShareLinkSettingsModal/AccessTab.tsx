import { t } from '../../../i18n';
import { CalendarField } from '../../ui/CalendarField';
import { useState } from 'react';
import { Eye, EyeOff, LockKeyhole } from 'lucide-react';
import { getTtlOptions, SHARE_LINK_PASSWORD_MIN_LENGTH, SHARE_LINK_PASSWORD_MAX_BYTES } from './constants';
import type { EditableShareLink, PasswordMode, ShareLinkSettingsMode, TtlPreset } from './types';

interface AccessTabProps {
  mode: ShareLinkSettingsMode;
  isActive: boolean;
  setIsActive: (value: boolean) => void;
  ttlPreset: TtlPreset;
  setTtlPreset: (value: TtlPreset) => void;
  customExpiresAt: string;
  expirationErrorId?: string;
  setCustomExpiresAt: (value: string) => void;
  passwordMode: PasswordMode;
  setPasswordMode: (value: PasswordMode) => void;
  password: string;
  setPassword: (value: string) => void;
  link?: EditableShareLink | null;
  isSaving: boolean;
}

export const AccessTab = ({
  mode,
  isActive,
  setIsActive,
  ttlPreset,
  setTtlPreset,
  customExpiresAt,
  expirationErrorId,
  setCustomExpiresAt,
  passwordMode,
  setPasswordMode,
  password,
  setPassword,
  link,
  isSaving,
}: AccessTabProps) => {
  const [showPassword, setShowPassword] = useState(false);
  const ttlOptions = getTtlOptions();

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-text">{t('Availability')}</h3>
          <p className="text-xs text-muted">{t('Choose whether the public URL works immediately.')}</p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {[
            {
              value: true,
              label: mode === 'create' ? t('Active on create') : t('Active'),
              description: t('Visitors can open the link immediately.'),
            },
            {
              value: false,
              label: mode === 'create' ? t('Create paused') : t('Paused'),
              description: t('Public access stays hidden until you activate it.'),
            },
          ].map((option) => (
            <button
              key={option.label}
              type="button"
              onClick={() => setIsActive(option.value)}
              disabled={isSaving}
              className={`rounded-xl border px-4 py-3 text-left transition-colors ${
                isActive === option.value
                  ? 'border-accent bg-accent/10 text-text'
                  : 'border-border/50 bg-surface-1 text-text hover:border-accent/40'
              }`}
            >
              <span className="block text-sm font-semibold">{option.label}</span>
              <span className="mt-1 block text-xs text-muted">{option.description}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-text">{t('Expiration')}</h3>
          <p className="text-xs text-muted">{t('TTL is stored in UTC.')}</p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {ttlOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setTtlPreset(option.value)}
              disabled={isSaving}
              className={`rounded-xl border px-3 py-3 text-left transition-colors ${
                ttlPreset === option.value
                  ? 'border-accent bg-accent/10 text-text'
                  : 'border-border/50 bg-surface-1 text-text hover:border-accent/40'
              }`}
            >
              <span className="block text-sm font-semibold">{option.label}</span>
              <span className="mt-1 block text-xs text-muted">{option.description}</span>
            </button>
          ))}
        </div>
        {ttlPreset === 'custom' ? (
          <div className="space-y-2">
            <label htmlFor="share-link-expiration" className="text-xs font-semibold text-text">
              {t('Custom expiration')}
            </label>
            <CalendarField
              id="share-link-expiration"
              label={t('Custom expiration')}
              value={customExpiresAt}
              errorId={expirationErrorId}
              onChange={setCustomExpiresAt}
              withTime
              disabled={isSaving}
            />
          </div>
        ) : null}
      </section>

      <section className="space-y-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-text">
            <LockKeyhole className="h-4 w-4 text-accent" aria-hidden="true" />
            {t('Password protection')}
          </h3>
          <p className="text-xs text-muted">
            {t('Store only a hash; send the password to clients separately.')}
          </p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {(mode === 'edit' && link?.has_password
            ? [
                {
                  value: 'keep' as const,
                  label: t('Keep current password'),
                  description: t('Do not change protection.'),
                },
                {
                  value: 'set' as const,
                  label: t('Replace password'),
                  description: t('Set a new password.'),
                },
                {
                  value: 'clear' as const,
                  label: t('Remove password'),
                  description: t('Make the link open without password.'),
                },
              ]
            : [
                {
                  value: 'none' as const,
                  label: t('No password'),
                  description: t('Anyone with the link can open it.'),
                },
                {
                  value: 'set' as const,
                  label: t('Require password'),
                  description: t('Clients must enter a password.'),
                },
              ]
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => {
                setShowPassword(false);
                setPasswordMode(option.value);
              }}
              disabled={isSaving}
              className={`rounded-xl border px-4 py-3 text-left transition-colors ${
                passwordMode === option.value
                  ? 'border-accent bg-accent/10 text-text'
                  : 'border-border/50 bg-surface-1 text-text hover:border-accent/40'
              }`}
            >
              <span className="block text-sm font-semibold">{option.label}</span>
              <span className="mt-1 block text-xs text-muted">{option.description}</span>
            </button>
          ))}
        </div>
        {passwordMode === 'set' ? (
          <div className="space-y-1.5 text-sm">
            <label htmlFor="share-link-password" className="font-semibold text-text">
              {t('New share password')}
            </label>
            <div className="relative group">
              <input
                id="share-link-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                minLength={SHARE_LINK_PASSWORD_MIN_LENGTH}
                maxLength={SHARE_LINK_PASSWORD_MAX_BYTES}
                autoComplete="new-password"
                className="w-full rounded-xl border border-border/50 bg-surface-1 pl-3 pr-12 py-2.5 text-sm text-text outline-none transition-colors focus:border-accent dark:bg-surface-dark-1"
                disabled={isSaving}
              />
              <button
                type="button"
                className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:text-text focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent group-focus-within:text-accent disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => setShowPassword((previous) => !previous)}
                aria-label={showPassword ? t('Hide password') : t('Show password')}
                disabled={isSaving}
              >
                {showPassword ? (
                  <EyeOff className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <Eye className="h-5 w-5" aria-hidden="true" />
                )}
              </button>
            </div>
            <span className="block text-xs text-muted">
              {t('Use at least 8 characters and at most 72 UTF-8 bytes. The password cannot be recovered later.')}
            </span>
          </div>
        ) : null}
      </section>
    </div>
  );
};
