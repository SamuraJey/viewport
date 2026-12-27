import { getLocale, t } from '../../i18n';
let numberFormatterLocale = getLocale();
let numberFormatterInstance = new Intl.NumberFormat(numberFormatterLocale);
let percentFormatter = new Intl.NumberFormat(numberFormatterLocale, { style: 'percent' });

export const numberFormatter = {
  format(value?: number | bigint) {
    const currentLocale = getLocale();
    if (currentLocale !== numberFormatterLocale) {
      numberFormatterLocale = currentLocale;
      numberFormatterInstance = new Intl.NumberFormat(currentLocale);
      percentFormatter = new Intl.NumberFormat(currentLocale, { style: 'percent' });
    }
    return numberFormatterInstance.format(value ?? 0);
  },
};
let scrollBehaviorRestorationTimer: ReturnType<typeof setTimeout> | null = null;
let initialScrollBehavior: string | null = null;


export const formatPercent = (value: number) => {
  const currentLocale = getLocale();
  if (currentLocale !== numberFormatterLocale) {
    numberFormatterLocale = currentLocale;
    numberFormatterInstance = new Intl.NumberFormat(currentLocale);
    percentFormatter = new Intl.NumberFormat(currentLocale, { style: 'percent' });
  }
  return percentFormatter.format(value / 100);
};
export const parseIsoDayAsLocalDate = (isoDay: string): Date => {
  const [year, month, day] = isoDay.split('-').map((part) => Number.parseInt(part, 10));
  if (!year || !month || !day) {
    return new Date(isoDay);
  }
  return new Date(year, month - 1, day);
};

export const formatDay = (isoDay: string) =>
  parseIsoDayAsLocalDate(isoDay).toLocaleDateString(getLocale());

export const formatDateTime = (value?: string | null, fallback = t('Not set')) => {
  if (!value) {
    return fallback;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return fallback;
  }

  return date.toLocaleString(getLocale());
};

export const formatRelativeDateLabel = (value?: string | null) => {
  if (!value) return t('No activity yet');

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t('No activity yet');

  const diffMs = Date.now() - date.getTime();
  const diffDays = Math.max(0, Math.floor(diffMs / 86_400_000));

  if (diffDays === 0) return t('today');
  if (diffDays === 1) return t('yesterday');
  return t('{count} days ago', { count: diffDays });
};

export const selectionStatusLabel = (status?: string | null) => {
  switch (status) {
    case 'submitted': return t('Submitted');
    case 'in_progress': return t('In progress');
    case 'closed': return t('Closed');
    case 'not_started': return t('Not started');
    default: return t('Unknown');
  }
};

export const selectionStatusClasses = (status?: string | null) => {
  switch (status) {
    case 'submitted':
      return 'border-success/30 bg-success/10 text-success';
    case 'in_progress':
      return 'border-accent/30 bg-accent/10 text-accent';
    case 'closed':
      return 'border-border/60 bg-muted/10 text-muted';
    default:
      return 'border-border/50 bg-surface text-muted';
  }
};

export const resetScrollForBreadcrumbNavigation = () => {
  const root = document.documentElement;
  const resetScroll = () => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  };

  if (scrollBehaviorRestorationTimer === null) {
    initialScrollBehavior = root.style.scrollBehavior;
  } else {
    window.clearTimeout(scrollBehaviorRestorationTimer);
  }

  root.style.scrollBehavior = 'auto';
  resetScroll();
  scrollBehaviorRestorationTimer = window.setTimeout(() => {
    resetScroll();
    root.style.scrollBehavior = initialScrollBehavior ?? '';
    initialScrollBehavior = null;
    scrollBehaviorRestorationTimer = null;
  }, 0);
};
