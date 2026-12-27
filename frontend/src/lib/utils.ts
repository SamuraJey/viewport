import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { getLocale, t } from '../i18n';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

let fileSizeFormatterLocale = getLocale();
let fileSizeFormatter = new Intl.NumberFormat(fileSizeFormatterLocale, {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
  useGrouping: false,
});
function getFileSizeFormatter(): Intl.NumberFormat {
  const currentLocale = getLocale();
  if (currentLocale !== fileSizeFormatterLocale) {
    fileSizeFormatterLocale = currentLocale;
    fileSizeFormatter = new Intl.NumberFormat(currentLocale, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
      useGrouping: false,
    });
  }
  return fileSizeFormatter;
}

export function formatDateOnly(date: string | Date): string {
  return new Intl.DateTimeFormat(getLocale(), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? { timeZone: 'UTC' }
      : {}),
  }).format(new Date(date));
}

export function validateEmail(email: string): boolean {
  // Keep this aligned with backend EmailStr by requiring alphabetic TLD (2+ chars).
  const emailRegex = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
  return emailRegex.test(email);
}

export function validatePassword(password: string): {
  isValid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (password.length < 8) {
    errors.push(t('Password must be at least 8 characters long'));
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return t('0 Bytes');

  const k = 1024;
  const sizes = [t('Bytes'), t('KB'), t('MB'), t('GB'), t('TB')];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);

  return `${getFileSizeFormatter().format(bytes / k ** i)} ${sizes[i]}`;
}

/** Format milliseconds as MM:SS or H:MM:SS */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}
