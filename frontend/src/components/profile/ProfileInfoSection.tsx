import type { RefObject } from 'react';
import { CircleCheckBig, LoaderCircle, Lock, Mail, Save, User } from 'lucide-react';
import { getLocale, t, useLocale } from '../../i18n';

const DISPLAY_NAME_MAX = 48;

let formatterLocale = getLocale();
let wholeStorage = new Intl.NumberFormat(formatterLocale, { maximumFractionDigits: 0 });
let fractionalStorage = new Intl.NumberFormat(formatterLocale, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const formatBytes = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return t('0 B');
  const storageUnits = [t('B'), t('KB'), t('MB'), t('GB'), t('TB')];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < storageUnits.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const locale = getLocale();
  if (locale !== formatterLocale) {
    formatterLocale = locale;
    wholeStorage = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    fractionalStorage = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }
  const formatter = size >= 10 || unitIndex === 0 ? wholeStorage : fractionalStorage;
  return `${formatter.format(size)} ${storageUnits[unitIndex]}`;
};


interface ProfileInfoSectionProps {
  email: string;
  displayName: string;
  storageUsed: number;
  storageQuota: number;
  storagePercent: number;
  /** @deprecated kept for API compatibility — tooltip is now always inline */
  showStorageTooltip: boolean;
  savingProfile: boolean;
  firstFieldRef: RefObject<HTMLInputElement | null>;
  setDisplayName: (value: string) => void;
  /** @deprecated kept for API compatibility */
  setShowStorageTooltip: (show: boolean) => void;
  onProfileSave: () => void;
}

export const ProfileInfoSection = ({
  email,
  displayName,
  storageUsed,
  storageQuota,
  storagePercent,
  savingProfile,
  firstFieldRef,
  setDisplayName,
  onProfileSave,
}: ProfileInfoSectionProps) => {
  useLocale();
  const charsLeft = DISPLAY_NAME_MAX - displayName.length;
  const isNearLimit = charsLeft <= 10;
  const isAtLimit = charsLeft <= 0;
  const boundedStoragePercent = Math.min(100, Math.max(0, storagePercent));

  // Dynamic storage bar color
  const barColor =
    boundedStoragePercent >= 90
      ? 'bg-danger'
      : boundedStoragePercent >= 70
        ? 'bg-amber-500'
        : 'bg-accent';
  const storageLabelColor =
    boundedStoragePercent >= 90
      ? 'text-danger'
      : boundedStoragePercent >= 70
        ? 'text-amber-500'
        : 'text-muted';

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!savingProfile && displayName.trim().length > 0) {
          onProfileSave();
        }
      }}
    >
      {/* Email — read-only */}
      <div>
        <label
          htmlFor="email"
          className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted mb-2"
        >
          <Mail className="h-3.5 w-3.5" />
          {t('Email address')}
        </label>
        <div className="relative">
          <input
            id="email"
            type="email"
            value={email}
            readOnly
            aria-readonly="true"
            tabIndex={-1}
            className="w-full cursor-not-allowed rounded-xl border border-border/40 bg-surface-1/60 px-4 py-3 pr-10 text-sm text-muted dark:bg-surface-dark-1/40 focus:outline-hidden"
          />
          <Lock
            className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-border"
            aria-hidden="true"
          />
        </div>
        <p className="mt-1.5 text-xs text-muted/60">{t('Email cannot be changed after registration.')}</p>
      </div>

      {/* Display name */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <label
            htmlFor="displayName"
            className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted"
          >
            <User className="h-3.5 w-3.5" />
            {t('Display name')}
          </label>
          <span
            className={`text-xs font-semibold tabular-nums ${
              isAtLimit ? 'text-danger' : isNearLimit ? 'text-amber-500' : 'text-muted/50'
            }`}
            aria-live="polite"
          >
            {charsLeft}
          </span>
        </div>
        <input
          id="displayName"
          type="text"
          ref={firstFieldRef}
          value={displayName}
          maxLength={DISPLAY_NAME_MAX}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={t('Enter your display name')}
          autoComplete="name"
          className="w-full rounded-xl border border-border bg-transparent px-4 py-3 text-sm transition-all focus:border-transparent focus:outline-hidden focus:ring-2 focus:ring-accent"
        />
      </div>

      {/* Storage */}
      <div className="rounded-xl border border-border/40 bg-surface-1/50 px-5 py-4 dark:bg-surface-dark-1/40">
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-semibold text-text">{t('Storage')}</span>
          <span className={`text-xs font-bold tabular-nums ${storageLabelColor}`}>
            {formatBytes(storageUsed)}
            <span className="font-normal text-muted"> / {formatBytes(storageQuota)}</span>
          </span>
        </div>
        <div
          className="mt-3 h-2 w-full overflow-hidden rounded-full bg-border/30 dark:bg-border/20"
          role="progressbar"
          aria-valuenow={boundedStoragePercent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t('{boundedStoragePercent}% storage used', { boundedStoragePercent })}
        >
          <div
            className={`h-full rounded-full transition-all duration-500 ease-out ${barColor}`}
            style={{ width: `${boundedStoragePercent}%` }}
          />
        </div>
        <p className={`mt-2 text-xs font-medium ${storageLabelColor}`}>
          {boundedStoragePercent >= 90
            ? t('Critical — {boundedStoragePercent}% used', { boundedStoragePercent })
            : boundedStoragePercent >= 70
              ? t('Getting full — {boundedStoragePercent}% used', { boundedStoragePercent })
              : t('{boundedStoragePercent}% used', { boundedStoragePercent })}
        </p>
      </div>

      {/* Save */}
      <button
        type="submit"
        disabled={savingProfile || displayName.trim().length === 0}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-3 font-semibold text-accent-foreground shadow-sm transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50 disabled:transform-none focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
      >
        {savingProfile ? (
          <>
            <LoaderCircle className="h-4 w-4 animate-spin" />
            {t('Saving…')}
          </>
        ) : (
          <>
            <Save className="h-4 w-4" />
            {t('Save Profile')}
            {displayName.trim().length > 0 && <CircleCheckBig className="h-4 w-4 opacity-60" />}
          </>
        )}
      </button>
    </form>
  );
};
