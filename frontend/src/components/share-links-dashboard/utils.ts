import { getLocale, t } from '../../i18n';
import type { ShareLinkDashboardItem } from '../../types';
import { resetScrollForBreadcrumbNavigation } from '../share-link-detail/utils';

export { resetScrollForBreadcrumbNavigation };

let formatterLocale = getLocale();
let numberInstance = new Intl.NumberFormat(formatterLocale);
let compactInstance = new Intl.NumberFormat(formatterLocale, {
  notation: 'compact',
  maximumFractionDigits: 1,
});

const refreshFormatters = () => {
  const currentLocale = getLocale();
  if (formatterLocale === currentLocale) return;
  formatterLocale = currentLocale;
  numberInstance = new Intl.NumberFormat(currentLocale);
  compactInstance = new Intl.NumberFormat(currentLocale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  });
};

export const numberFormatter = {
  format(value?: number | bigint) {
    refreshFormatters();
    return numberInstance.format(value ?? 0);
  },
};

export const compactFormatter = {
  format(value?: number | bigint) {
    refreshFormatters();
    return compactInstance.format(value ?? 0);
  },
};

const parseDateLabelValue = (value: string) => {
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnlyMatch) {
    const [, year, month, day] = dateOnlyMatch;
    const yearValue = Number(year);
    const monthValue = Number(month);
    const dayValue = Number(day);
    const localDate = new Date(yearValue, monthValue - 1, dayValue);
    if (
      localDate.getFullYear() !== yearValue ||
      localDate.getMonth() !== monthValue - 1 ||
      localDate.getDate() !== dayValue
    ) {
      return new Date(Number.NaN);
    }
    return localDate;
  }
  return new Date(value);
};

export const formatDateLabel = (value?: string | null, fallback = t('Not set')) => {
  if (!value) return fallback;
  const date = parseDateLabelValue(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleDateString(getLocale(), {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

export const formatRelativeDateLabel = (value?: string | null) => {
  if (!value) return t('No recent activity');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t('No recent activity');
  const diffMs = Date.now() - date.getTime();
  const diffDays = Math.max(0, Math.floor(diffMs / 86_400_000));
  if (diffDays === 0) return t('today');
  if (diffDays === 1) return t('yesterday');
  return t('{count} days ago', { count: diffDays });
};

export const formatSelectionStatusLabel = (status: string | null | undefined) => {
  switch (status) {
    case 'submitted':
      return t('Submitted');
    case 'in_progress':
      return t('In progress');
    case 'closed':
      return t('Closed');
    case 'not_started':
    case null:
    case undefined:
      return t('Not started');
    default:
      return t('Unknown');
  }
};

export const getShareLinkSource = (link: ShareLinkDashboardItem) =>
  link.scope_type === 'project'
    ? link.project_name?.trim() || t('Untitled project')
    : link.gallery_name?.trim() || t('Untitled gallery');

export const getShareLinkTitle = (link: ShareLinkDashboardItem) => {
  const label = link.label?.trim();
  if (label) return label;
  const source = link.scope_type === 'project' ? link.project_name?.trim() : link.gallery_name?.trim();
  if (!source) return link.scope_type === 'project' ? t('Project share link') : t('Gallery share link');
  return t('Share link for “{name}”', { name: source });
};

export const getPublicLinkLabel = (id: string) =>
  id.length > 18 ? `vp.fyi/${id.slice(0, 8)}…${id.slice(-4)}` : `vp.fyi/${id}`;

export const getTotalDownloads = (
  link: Pick<ShareLinkDashboardItem, 'zip_downloads' | 'single_downloads'>,
) => (link.zip_downloads ?? 0) + (link.single_downloads ?? 0);

export const getCurrentPageGalleryIds = (links: ShareLinkDashboardItem[]) =>
  Array.from(
    new Set(
      links
        .filter((link) => link.scope_type !== 'project' && link.gallery_id)
        .map((link) => link.gallery_id!),
    ),
  );

export type SelectionBulkAction = 'close' | 'reopen';

// One calculation feeds both the confirmation copy and the mutation targets.
export const planSelectionBulkAction = (
  links: ShareLinkDashboardItem[],
  action: SelectionBulkAction,
) => {
  const sessionKey = action === 'close' ? 'in_progress_sessions' : 'closed_sessions';
  const targets = links.filter((link) => (link.selection_summary?.[sessionKey] ?? 0) > 0);
  return {
    links: targets,
    sessionCount: targets.reduce(
      (sum, link) => sum + (link.selection_summary?.[sessionKey] ?? 0),
      0,
    ),
  };
};