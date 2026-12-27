import { t, useLocale } from '../i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Copy,
  Download,
  Eye,
  ExternalLink,
  FileDown,
  FilterX,
  Grid2X2,
  Info,
  Link2,
  ListChecks,
  LoaderCircle,
  Lock,
  LockOpen,
  Ellipsis,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { PaginationControls } from '../components/PaginationControls';
import { ShareLinkEditorModal } from '../components/share-links/ShareLinkEditorModal';
import { AppPopover } from '../components/ui/AppPopover';
import { ShareLinkStatusBadge } from '../components/share-links/ShareLinkStatusBadge';
import { getShareLinkStatus } from '../components/share-links/shareLinkStatus';
import { useConfirmation } from '../features/confirmation/useConfirmation';
import { usePagination } from '../hooks/usePagination';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { shareLinkService } from '../services/shareLinkService';
import { copyTextToClipboard } from '../lib/clipboard';
import { apiErrorFeedback, localizeError, type ErrorFeedback } from '../lib/errorHandling';
import { cn } from '../lib/utils';
import type {
  ShareLinkDailyPoint,
  ShareLinkDashboardItem,
  ShareLinksDashboardSummary,
} from '../types';

import {
  SEARCH_DEBOUNCE_MS,
  EMPTY_SUMMARY,
  getStatusFilters,
} from '../components/share-links-dashboard/constants';
import type { StatusFilter } from '../components/share-links-dashboard/constants';
import type { SummaryMetric } from '../components/share-links-dashboard/types';
import {
  numberFormatter,
  formatDateLabel,
  formatRelativeDateLabel,
  formatSelectionStatusLabel,
  getShareLinkSource,
  getShareLinkTitle,
  getPublicLinkLabel,
  getTotalDownloads,
  getCurrentPageGalleryIds,
  planSelectionBulkAction,
  resetScrollForBreadcrumbNavigation,
} from '../components/share-links-dashboard/utils';
import { DashboardMetricCard } from '../components/share-links-dashboard/DashboardMetricCard';
import { ShareLinkPreview } from '../components/share-links-dashboard/ShareLinkPreview';
import { QuickInsightRow } from '../components/share-links-dashboard/QuickInsightRow';
import {
  ShareLinksListSkeleton,
  ShareLinksOverviewSkeleton,
  ShareLinksSidebarSkeleton,
} from '../components/share-links-dashboard/ShareLinksDashboardSkeleton';

export const ShareLinksDashboardPage = () => {
  useLocale();
  const statusFilters = getStatusFilters();
  useDocumentTitle(t('Share Links · Viewport'));
  const pagination = usePagination({ pageSize: 20, syncWithUrl: true });
  const { openConfirm, ConfirmModal } = useConfirmation();

  const [links, setLinks] = useState<ShareLinkDashboardItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [summary, setSummary] = useState<ShareLinksDashboardSummary>(EMPTY_SUMMARY);
  const [dailyPoints, setDailyPoints] = useState<ShareLinkDailyPoint[]>();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [copiedLinkId, setCopiedLinkId] = useState<string | null>(null);
  const [editingLink, setEditingLink] = useState<ShareLinkDashboardItem | null>(null);
  const [selectionActionError, setSelectionActionError] = useState<ErrorFeedback | null>(null);
  const [selectionActionNotice, setSelectionActionNotice] = useState('');
  const [selectionActionBusy, setSelectionActionBusy] = useState(false);
  const [selectedLinkIds, setSelectedLinkIds] = useState<Set<string>>(() => new Set());

  const { page, pageSize, setTotal, goToPage } = pagination;

  const previousSearchRef = useRef(debouncedSearch);
  const copyResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRequestIdRef = useRef(0);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [searchInput]);

  useEffect(() => {
    if (previousSearchRef.current !== debouncedSearch) {
      previousSearchRef.current = debouncedSearch;
      goToPage(1);
    }
  }, [debouncedSearch, goToPage]);

  useEffect(
    () => () => {
      if (copyResetTimeoutRef.current) {
        clearTimeout(copyResetTimeoutRef.current);
      }
    },
    [],
  );

  const fetchLinks = useCallback(
    async ({ preserveRows = false } = {}) => {
      const requestId = latestRequestIdRef.current + 1;
      latestRequestIdRef.current = requestId;
      if (preserveRows) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setError(null);

      try {
        const response = await shareLinkService.getOwnerShareLinks(
          page,
          pageSize,
          debouncedSearch || undefined,
          statusFilter === 'all' ? undefined : statusFilter,
        );
        if (latestRequestIdRef.current !== requestId) {
          return;
        }
        setLinks(response.share_links);
        setTotal(response.total);
        setSummary(response.summary ?? EMPTY_SUMMARY);
        setDailyPoints(response.has_daily_history ? response.points : undefined);
        setHasLoadedOnce(true);
      } catch (err) {
        if (latestRequestIdRef.current !== requestId) {
          return;
        }
        setError(apiErrorFeedback(err, 'Failed to load share links dashboard'));
      } finally {
        if (latestRequestIdRef.current === requestId) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [debouncedSearch, page, pageSize, setTotal, statusFilter],
  );

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchLinks();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchLinks]);

  const [lastPruneLinks, setLastPruneLinks] = useState(links);
  if (lastPruneLinks !== links) {
    setLastPruneLinks(links);
    setSelectedLinkIds((current) => {
      if (current.size === 0) return current;
      const visibleIds = new Set(links.map((link) => link.id));
      const next = new Set([...current].filter((linkId) => visibleIds.has(linkId)));
      return next.size === current.size ? current : next;
    });
  }

  const handleToggleLinkSelection = (linkId: string) => {
    setSelectedLinkIds((current) => {
      const next = new Set(current);
      if (next.has(linkId)) {
        next.delete(linkId);
      } else {
        next.add(linkId);
      }
      return next;
    });
  };

  const handleToggleVisibleSelection = () => {
    setSelectedLinkIds((current) => {
      if (links.length === 0) return current;
      const visibleIds = links.map((link) => link.id);
      const allVisibleSelected = visibleIds.every((linkId) => current.has(linkId));
      const next = new Set(current);
      if (allVisibleSelected) {
        visibleIds.forEach((linkId) => next.delete(linkId));
      } else {
        visibleIds.forEach((linkId) => next.add(linkId));
      }
      return next;
    });
  };

  const handleClearSelectedLinks = () => {
    setSelectedLinkIds(new Set());
  };

  const handleResetFilters = () => {
    setSearchInput('');
    setDebouncedSearch('');
    setStatusFilter('all');
    goToPage(1);
  };

  const handleCopyLink = async (linkId: string) => {
    const fullUrl = `${window.location.origin}/share/${linkId}`;
    const copied = await copyTextToClipboard(fullUrl);
    if (!copied) {
      return;
    }
    setCopiedLinkId(linkId);
    if (copyResetTimeoutRef.current) {
      clearTimeout(copyResetTimeoutRef.current);
    }
    copyResetTimeoutRef.current = setTimeout(() => {
      setCopiedLinkId(null);
      copyResetTimeoutRef.current = null;
    }, 2000);
  };

  const isProjectLink = (link: ShareLinkDashboardItem) => link.scope_type === 'project';

  const getSelectionSummary = (link: ShareLinkDashboardItem) =>
    link.selection_summary ?? {
      is_enabled: false,
      status: 'not_available',
      total_sessions: 0,
      submitted_sessions: 0,
      in_progress_sessions: 0,
      closed_sessions: 0,
      selected_count: 0,
      latest_activity_at: null,
    };

  const selectedLinks = useMemo(
    () => links.filter((link) => selectedLinkIds.has(link.id)),
    [links, selectedLinkIds],
  );
  const selectedLinkCount = selectedLinks.length;
  const allVisibleLinksSelected =
    links.length > 0 && links.every((link) => selectedLinkIds.has(link.id));
  const closePlan = useMemo(() => planSelectionBulkAction(selectedLinks, 'close'), [selectedLinks]);
  const reopenPlan = useMemo(() => planSelectionBulkAction(selectedLinks, 'reopen'), [selectedLinks]);
  const selectedClosableSessionCount = closePlan.sessionCount;
  const selectedReopenableSessionCount = reopenPlan.sessionCount;
  const selectedGalleryCount = getCurrentPageGalleryIds(selectedLinks).length;

  const handleDeleteLink = (link: ShareLinkDashboardItem) => {
    openConfirm({
      copy: () => ({
        title: t('Delete share link'),
        message: t('This will permanently remove the share link and its analytics data. Continue?'),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        try {
          if (isProjectLink(link)) {
            await shareLinkService.deleteProjectShareLink(link.project_id!, link.id);
          } else {
            await shareLinkService.deleteShareLink(link.gallery_id!, link.id);
          }
          await fetchLinks();
        } catch (err) {
          setError(apiErrorFeedback(err, 'Failed to delete share link'));
        }
      },
    });
  };

  const handleSaveEditedLink = async (payload: {
    label?: string | null;
    is_active?: boolean;
    expires_at?: string | null;
  }) => {
    if (!editingLink) {
      return;
    }

    if (isProjectLink(editingLink)) {
      await shareLinkService.updateProjectShareLink(editingLink.project_id!, editingLink.id, payload);
    } else {
      await shareLinkService.updateShareLink(editingLink.gallery_id!, editingLink.id, payload);
    }
    await fetchLinks();
  };

  const handleToggleLinkActive = async (link: ShareLinkDashboardItem, isActive: boolean) => {
    try {
      if (isProjectLink(link)) {
        await shareLinkService.updateProjectShareLink(link.project_id!, link.id, {
          is_active: isActive,
        });
      } else {
        await shareLinkService.updateShareLink(link.gallery_id!, link.id, { is_active: isActive });
      }
      await fetchLinks({ preserveRows: true });
    } catch (err) {
      setError(apiErrorFeedback(err, 'Failed to update share link'));
    }
  };

  const handleCloseSelectedSelections = async () => {
    const targetLinks = closePlan.links;
    if (targetLinks.length === 0) return;
    setSelectionActionBusy(true);
    setSelectionActionError(null);
    setSelectionActionNotice('');
    try {
      const results = await Promise.all(
        targetLinks.map((link) => shareLinkService.closeAllShareLinkSelections(link.id)),
      );
      const affectedCount = results.reduce((sum, result) => sum + result.affected_count, 0);
      setSelectionActionNotice(
        t('Closed sessions: {sessions} · Selected links: {links}', { sessions: numberFormatter.format(affectedCount), links: numberFormatter.format(targetLinks.length) }),
      );
      await fetchLinks();
    } catch (err) {
      setSelectionActionError(apiErrorFeedback(err, 'Failed to close selections'));
    } finally {
      setSelectionActionBusy(false);
    }
  };

  const handleReopenSelectedSelections = async () => {
    const targetLinks = reopenPlan.links;
    if (targetLinks.length === 0) return;
    setSelectionActionBusy(true);
    setSelectionActionError(null);
    setSelectionActionNotice('');
    try {
      const results = await Promise.all(
        targetLinks.map((link) => shareLinkService.openAllShareLinkSelections(link.id)),
      );
      const affectedCount = results.reduce((sum, result) => sum + result.affected_count, 0);
      setSelectionActionNotice(
        t('Reopened sessions: {sessions} · Selected links: {links}', { sessions: numberFormatter.format(affectedCount), links: numberFormatter.format(targetLinks.length) }),
      );
      await fetchLinks();
    } catch (err) {
      setSelectionActionError(apiErrorFeedback(err, 'Failed to open selections'));
    } finally {
      setSelectionActionBusy(false);
    }
  };

  const handleExportSelectedSummary = async () => {
    if (selectedLinkIds.size === 0) return;
    setSelectionActionBusy(true);
    setSelectionActionError(null);
    try {
      const uniqueGalleryIds = getCurrentPageGalleryIds(selectedLinks);
      for (const galleryId of uniqueGalleryIds) {
        await shareLinkService.exportGallerySelectionSummaryCsv(galleryId);
      }
    } catch (err) {
      setSelectionActionError(apiErrorFeedback(err, 'Failed to export selection summary'));
    } finally {
      setSelectionActionBusy(false);
    }
  };

  const handleExportSelectedLinks = async () => {
    if (selectedLinkIds.size === 0) return;
    setSelectionActionBusy(true);
    setSelectionActionError(null);
    try {
      const uniqueGalleryIds = getCurrentPageGalleryIds(selectedLinks);
      for (const galleryId of uniqueGalleryIds) {
        await shareLinkService.exportGallerySelectionLinksCsv(galleryId);
      }
    } catch (err) {
      setSelectionActionError(apiErrorFeedback(err, 'Failed to export links summary'));
    } finally {
      setSelectionActionBusy(false);
    }
  };

  const pageInsights = useMemo(() => {
    return links.reduce(
      (acc, link) => {
        const status = getShareLinkStatus(link);
        const selectionSummary = getSelectionSummary(link);
        const selectionStatus = selectionSummary.status ?? null;
        const projectLink = isProjectLink(link);

        if (status === 'active') acc.active += 1;
        if (status === 'inactive') acc.inactive += 1;
        if (status === 'expired') acc.expired += 1;
        if (selectionStatus === 'in_progress') acc.selectionInProgress += 1;
        if (selectionStatus === 'submitted') acc.selectionSubmitted += 1;
        if (projectLink) acc.projectLinks += 1;
        if (!projectLink) acc.galleryLinks += 1;
        acc.pageViews += link.views ?? 0;
        acc.pageDownloads += getTotalDownloads(link);
        acc.selectionSessions += selectionSummary.total_sessions ?? 0;

        return acc;
      },
      {
        active: 0,
        inactive: 0,
        expired: 0,
        selectionInProgress: 0,
        selectionSubmitted: 0,
        projectLinks: 0,
        galleryLinks: 0,
        pageViews: 0,
        pageDownloads: 0,
        selectionSessions: 0,
      },
    );
  }, [links]);

  const filteredLinks = links;
  const topByViews = useMemo(
    () => [...filteredLinks].sort((a, b) => (b.views ?? 0) - (a.views ?? 0))[0] ?? null,
    [filteredLinks],
  );

  const topByDownloads = useMemo(
    () => [...filteredLinks].sort((a, b) => getTotalDownloads(b) - getTotalDownloads(a))[0] ?? null,
    [filteredLinks],
  );

  const latestActivityLink = filteredLinks[0] ?? null;
  const hasActiveFilters = statusFilter !== 'all' || debouncedSearch.length > 0;
  const visibleStatusCounts: Record<StatusFilter, number> = {
    all: links.length,
    active: pageInsights.active,
    inactive: pageInsights.inactive,
    expired: pageInsights.expired,
  };
  const focusItems = [
    {
      label: t('Live client work'),
      value: t('{count} in progress', { count: pageInsights.selectionInProgress }),
      detail:
        pageInsights.selectionInProgress > 0
          ? t('Close sessions after reviewing selections.')
          : t('No clients are actively selecting right now.'),
      tone: pageInsights.selectionInProgress > 0 ? 'danger' : 'neutral',
    },
    {
      label: t('Paused or expired'),
      value: (pageInsights.inactive + pageInsights.expired) === 1
        ? t('{count} link', { count: pageInsights.inactive + pageInsights.expired })
        : t('{count} links', { count: pageInsights.inactive + pageInsights.expired }),
      detail:
        pageInsights.inactive + pageInsights.expired > 0
          ? t('Review before sending old links again.')
          : t('All visible links are reachable.'),
      tone: pageInsights.inactive + pageInsights.expired > 0 ? 'accent' : 'neutral',
    },
    {
      label: t('Selected for action'),
      value: t('{count} selected', { count: selectedLinkCount }),
      detail:
        selectedLinkCount > 0
          ? t('{closable} can close · {reopenable} can reopen', { closable: numberFormatter.format(selectedClosableSessionCount), reopenable: numberFormatter.format(selectedReopenableSessionCount) })
          : t('Select rows to unlock bulk selection tools.'),
      tone: selectedLinkCount > 0 ? 'success' : 'neutral',
    },
  ];

  const chartValues = dailyPoints?.map((point) => point.views_total);

  const totalDownloads = summary.zip_downloads + summary.single_downloads;
  const isInitialLoading = isLoading && !hasLoadedOnce;
  const summaryItems: SummaryMetric[] = [
    {
      icon: Eye,
      label: t('Total views'),
      value: numberFormatter.format(summary.views),
      hint: statusFilter === 'all' ? t('Across all share links') : t('Across filtered results'),
      tone: 'success',
      sparklineValues: chartValues,
    },
    {
      icon: Link2,
      label: t('Active links'),
      value: numberFormatter.format(summary.active_links),
      hint: statusFilter === 'all' ? t('No change in current result set') : t('Across filtered results'),
      tone: 'accent',
    },
    {
      icon: FileDown,
      label: t('Downloads'),
      value: numberFormatter.format(totalDownloads),
      hint: t('{zip} ZIP · {single} single', { zip: numberFormatter.format(summary.zip_downloads), single: numberFormatter.format(summary.single_downloads) }),
      tone: totalDownloads > 0 ? 'success' : 'neutral',
    },
    {
      icon: Activity,
      label: t('Sessions'),
      value: numberFormatter.format(pageInsights.selectionSessions),
      hint:
        pageInsights.selectionInProgress > 0
          ? t('{count} active right now', { count: pageInsights.selectionInProgress })
          : t('No active sessions'),
      tone: pageInsights.selectionInProgress > 0 ? 'danger' : 'neutral',
    },
    {
      icon: LockOpen,
      label: t('Selection submitted'),
      value: numberFormatter.format(pageInsights.selectionSubmitted),
      hint: t('Links with a completed client selection'),
      tone: pageInsights.selectionSubmitted > 0 ? 'success' : 'neutral',
    },
  ];

  return (
    <div className="relative max-w-full space-y-4 overflow-x-clip">
      {isInitialLoading ? (
        <p className="sr-only" role="status" aria-live="polite" aria-label={t('Loading share links')}>
          {t('Loading share links')}
        </p>
      ) : null}
      <div className="pointer-events-none absolute -inset-x-4 -top-8 -z-10 h-72 bg-[radial-gradient(circle_at_18%_20%,rgba(31,144,255,0.16),transparent_34%),radial-gradient(circle_at_78%_0%,rgba(59,130,246,0.12),transparent_34%)]" />

      <section className="relative px-1 pt-0 pb-1">
        <div className="pointer-events-none absolute inset-y-0 right-0 -z-10 w-2/3 bg-[radial-gradient(circle_at_top_right,rgba(31,144,255,0.16),transparent_55%)]" />
        <div className="relative">
          <nav aria-label={t('Breadcrumb')} className="flex items-center gap-2 text-sm font-semibold">
            <Link
              to="/dashboard"
              onClick={resetScrollForBreadcrumbNavigation}
              className="text-accent transition-colors hover:text-accent/80"
            >
              {t('Dashboard')}
            </Link>
            <span className="text-muted">›</span>
            <span className="text-muted">{t('Share Links')}</span>
          </nav>

          <div className="mt-2 flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
            <h1 className="font-oswald text-4xl font-bold tracking-tight text-text dark:text-accent-foreground lg:text-5xl">
              {t('Share Links Dashboard')}
            </h1>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Link
                to="/dashboard"
                className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-accent-foreground transition-all duration-200 hover:bg-accent/90 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
              >
                <Plus className="h-4 w-4" />
                {t('Create share link')}
              </Link>
              <button
                type="button"
                onClick={() => void fetchLinks({ preserveRows: true })}
                aria-label={t('Refresh list')}
                disabled={isRefreshing}
                className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface-1/80 px-4 py-2.5 text-sm font-bold text-text transition-all duration-200 hover:border-accent/40 hover:bg-surface-2 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:border-white/10 dark:bg-white/[0.035] dark:text-accent-foreground dark:hover:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isRefreshing ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {isRefreshing ? t('Refreshing…') : t('Refresh')}
              </button>
            </div>
          </div>
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-muted">
            {t('Monitor performance, manage share links, and act on client activity — all in one place.')}
          </p>
        </div>
      </section>

      {selectionActionError ? (
        <div
          className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger"
          role="alert"
        >
          {localizeError(selectionActionError)}
        </div>
      ) : null}
      {selectionActionNotice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-4 py-3 text-sm font-semibold text-success">
          {selectionActionNotice}
        </div>
      ) : null}

      <div className="grid max-w-full gap-5 2xl:grid-cols-[minmax(0,1fr)_20rem]">
        <main className="min-w-0 space-y-5">
          <section className="rounded-[1.35rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-text dark:text-accent-foreground">
                  {t('Overview')} <span className="text-sm font-medium text-muted">{t('(last 30 days)')}</span>
                </h2>
              </div>
            </div>

            {isInitialLoading ? (
              <ShareLinksOverviewSkeleton />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-5">
                {summaryItems.map((item) => (
                  <DashboardMetricCard key={item.label} metric={item} />
                ))}
              </div>
            )}
          </section>

          <section className="rounded-[1.35rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90 lg:p-5">
            <div className="flex flex-col gap-4 border-b border-border/35 pb-4 dark:border-white/10 2xl:flex-row 2xl:items-end 2xl:justify-between">
              <div>
                <h2 className="text-xl font-bold text-text dark:text-accent-foreground">
                  {t('Share links')}
                </h2>
                <p className="mt-1 text-sm text-muted">{t('Sorted by most recent activity')}</p>
              </div>
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
                <div className="flex flex-wrap items-center gap-2">
                  {statusFilters.map((filter) => {
                    const active = filter.value === statusFilter;
                    return (
                      <button
                        key={filter.value}
                        type="button"
                        onClick={() => {
                          setStatusFilter(filter.value);
                          goToPage(1);
                        }}
                        className={cn(
                          'cursor-pointer rounded-full border px-4 py-2 text-sm font-bold transition-all duration-200 hover:-translate-y-0.5 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface',
                          active
                            ? 'border-accent/50 bg-accent text-accent-foreground'
                            : 'border-border/50 bg-surface-1 text-muted hover:border-accent/35 hover:bg-surface-2 hover:text-text dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.07]',
                        )}
                      >
                        <span>{filter.label}</span>
                        <span
                          className={cn(
                            'ml-2 rounded-full px-2 py-0.5 text-xs',
                            active
                              ? 'bg-accent-foreground/18 text-accent-foreground'
                              : 'bg-surface text-muted dark:bg-white/6',
                          )}
                        >
                          {numberFormatter.format(visibleStatusCounts[filter.value])}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <label
                  htmlFor="share-links-search"
                  className="flex h-11 min-w-0 items-center gap-2 rounded-xl border border-border/45 bg-surface-1 px-3 text-sm text-text transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15 dark:border-white/10 dark:bg-white/[0.035] lg:w-64"
                >
                  <Search className="h-4 w-4 shrink-0 text-muted" />
                  <input
                    id="share-links-search"
                    type="search"
                    value={searchInput}
                    onChange={(event) => setSearchInput(event.target.value)}
                    placeholder={t('Search by label, share link id, or gallery')}
                    className="h-full w-full bg-transparent text-sm text-text outline-none placeholder:text-muted"
                  />
                </label>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-2 rounded-2xl border border-border/45 bg-surface-1/80 px-4 py-3 text-sm dark:border-white/10 dark:bg-white/[0.035] sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-2 text-muted">
                <ListChecks className="h-4 w-4 shrink-0 text-accent" />
                <span>
                  {debouncedSearch
                    ? t('Showing {count} on this page for “{query}”', { count: filteredLinks.length, query: debouncedSearch })
                    : t('Showing {count} on this page', { count: filteredLinks.length })}
                  {statusFilter !== 'all' ? ` · ${t('Status: {status}', { status: statusFilters.find((filter) => filter.value === statusFilter)?.label ?? '' })}` : ''}
                </span>
              </div>
              {hasActiveFilters ? (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/45 bg-surface px-3 py-2 text-sm font-bold text-text transition-all hover:border-accent/35 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:border-white/10 dark:bg-white/[0.035] dark:text-accent-foreground"
                >
                  <FilterX className="h-4 w-4" />
                  {t('Clear filters')}
                </button>
              ) : null}
            </div>

            {hasLoadedOnce && filteredLinks.length > 0 ? (
              <div className="mt-4 rounded-2xl border border-border/45 bg-surface-1/85 px-3 py-2.5 dark:border-white/10 dark:bg-white/[0.035]">
                {selectedLinkCount === 0 ? (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <label className="inline-flex cursor-pointer items-center gap-3 text-sm font-bold text-text dark:text-accent-foreground">
                      <input
                        type="checkbox"
                        checked={allVisibleLinksSelected}
                        onChange={handleToggleVisibleSelection}
                        aria-label={t('Select all shown share links')}
                        className="h-4 w-4 cursor-pointer rounded border-border text-accent focus:ring-accent"
                      />
                      {t('Select all shown')}
                    </label>
                    <p className="text-sm text-muted">
                      {t('Projects: {projects} · Galleries: {galleries}', { projects: numberFormatter.format(pageInsights.projectLinks), galleries: numberFormatter.format(pageInsights.galleryLinks) })}
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="text-sm font-bold text-text dark:text-accent-foreground">
                        {t('{count} selected', { count: selectedLinkCount })}
                      </p>
                      <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-muted">
                        <input
                          type="checkbox"
                          checked={allVisibleLinksSelected}
                          onChange={handleToggleVisibleSelection}
                          aria-label={t('Toggle all shown share links')}
                          className="h-4 w-4 cursor-pointer rounded border-border text-accent focus:ring-accent"
                        />
                        {t('Select all shown')}
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleExportSelectedLinks()}
                        disabled={selectionActionBusy || selectedGalleryCount === 0}
                        className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface px-3 py-2 text-sm font-bold text-text transition-all hover:border-accent/35 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.07]"
                      >
                        <Download className="h-4 w-4" />
                        {t('Export links')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleExportSelectedSummary()}
                        disabled={selectionActionBusy || selectedGalleryCount === 0}
                        className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface px-3 py-2 text-sm font-bold text-text transition-all hover:border-accent/35 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.07]"
                      >
                        <Download className="h-4 w-4" />
                        {t('Export summaries')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCloseSelectedSelections()}
                        disabled={selectionActionBusy || selectedClosableSessionCount === 0}
                        aria-label={selectedClosableSessionCount === 1
                          ? t('Close selection intake for {count} selected active session', { count: selectedClosableSessionCount })
                          : t('Close selection intake for {count} selected active sessions', { count: selectedClosableSessionCount })}
                        className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-danger/35 bg-danger/8 px-3 py-2 text-sm font-bold text-danger transition-all hover:bg-danger/12 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <Lock className="h-4 w-4" />
                        {t('Close selected')}
                      </button>
                      {selectedReopenableSessionCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => void handleReopenSelectedSelections()}
                          disabled={selectionActionBusy}
                          aria-label={selectedReopenableSessionCount === 1
                            ? t('Reopen selection intake for {count} selected closed session', { count: selectedReopenableSessionCount })
                            : t('Reopen selection intake for {count} selected closed sessions', { count: selectedReopenableSessionCount })}
                          className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface px-3 py-2 text-sm font-bold text-text transition-all hover:border-accent/35 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.07]"
                        >
                          <LockOpen className="h-4 w-4" />
                          {t('Reopen selected')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={handleClearSelectedLinks}
                        disabled={selectionActionBusy}
                        className="inline-flex cursor-pointer items-center justify-center rounded-xl px-3 py-2 text-sm font-bold text-muted transition-colors hover:bg-surface-2 hover:text-text disabled:cursor-not-allowed disabled:opacity-60 dark:hover:bg-white/[0.07]"
                      >
                        {t('Clear')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            <div className="mt-4">
              {(isLoading || isRefreshing) && hasLoadedOnce ? (
                <div
                  className="mb-3 flex items-center gap-3 rounded-xl border border-border/45 bg-surface-1 px-4 py-3 text-sm text-muted dark:border-white/10 dark:bg-white/[0.035]"
                  role="status"
                  aria-live="polite"
                  aria-label={t('Updating share links')}
                >
                  <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                  <span>{t('Updating share links…')}</span>
                </div>
              ) : null}
              {error && hasLoadedOnce && filteredLinks.length > 0 ? (
                <div
                  className="mb-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger"
                  role="alert"
                >
                  {localizeError(error)}
                </div>
              ) : null}
              {isInitialLoading ? (
                <ShareLinksListSkeleton />
              ) : error && filteredLinks.length === 0 ? (
                <div
                  className="rounded-2xl border border-danger/30 bg-danger/10 px-4 py-8 text-center text-danger"
                  role="alert"
                >
                  {localizeError(error)}
                </div>
              ) : filteredLinks.length === 0 ? (
                <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-10 text-center text-muted dark:border-white/10 dark:bg-white/[0.035]">
                  {t('No links on this page match the selected filter.')}
                </div>
              ) : (
                <>
                  <div className="space-y-3 lg:hidden">
                    {filteredLinks.map((link, index) => {
                      const linkStatus = getShareLinkStatus(link);
                      const selectionSummary = getSelectionSummary(link);
                      const projectLink = isProjectLink(link);
                      const linkTitle = getShareLinkTitle(link);
                      const sourceName = getShareLinkSource(link);
                      const latestActivityDate = link.latest_activity_at;
                      const totalLinkDownloads = getTotalDownloads(link);
                      const sessions = selectionSummary.total_sessions ?? 0;
                      const isSelected = selectedLinkIds.has(link.id);

                      return (
                        <article
                          key={`mobile-${link.id}`}
                          className={cn(
                            'rounded-2xl border border-border/45 bg-surface-1/85 p-4 shadow-xs transition-colors duration-200 dark:border-white/10 dark:bg-white/[0.035] motion-reduce:transition-none',
                            isSelected ? 'border-accent/45 bg-accent/8 ring-1 ring-accent/35' : '',
                          )}
                        >
                          <div className="flex items-start gap-3">
                            <ShareLinkPreview
                              index={index}
                              title={linkTitle}
                              source={sourceName}
                              projectLink={projectLink}
                              thumbnailUrl={link.cover_photo_thumbnail_url}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Link
                                  to={`/share-links/${link.id}`}
                                  onClick={resetScrollForBreadcrumbNavigation}
                                  className="min-w-0 truncate text-base font-bold text-text transition-colors hover:text-accent focus:outline-hidden focus-visible:rounded-md focus-visible:ring-[3px] focus-visible:ring-accent dark:text-accent-foreground"
                                >
                                  {linkTitle}
                                </Link>
                                <ShareLinkStatusBadge status={linkStatus} />
                              </div>
                              <p className="mt-1 text-sm text-muted">
                                {projectLink ? t('Project link') : t('{name} gallery link', { name: sourceName })}
                              </p>
                            </div>
                          </div>

                          <div className="mt-4 grid grid-cols-3 gap-2 text-center text-sm">
                            <div className="rounded-xl border border-border/40 bg-surface px-2 py-2 dark:border-white/10 dark:bg-surface-dark">
                              <p className="font-bold text-text dark:text-accent-foreground">
                                {numberFormatter.format(link.views ?? 0)}
                              </p>
                              <p className="text-xs text-muted">{t('Views')}</p>
                            </div>
                            <div className="rounded-xl border border-border/40 bg-surface px-2 py-2 dark:border-white/10 dark:bg-surface-dark">
                              <p className="font-bold text-text dark:text-accent-foreground">
                                {numberFormatter.format(totalLinkDownloads)}
                              </p>
                              <p className="text-xs text-muted">{t('Downloads')}</p>
                            </div>
                            <div className="rounded-xl border border-border/40 bg-surface px-2 py-2 dark:border-white/10 dark:bg-surface-dark">
                              <p className="font-bold text-text dark:text-accent-foreground">
                                {numberFormatter.format(sessions)}
                              </p>
                              <p className="text-xs text-muted">{t('Sessions')}</p>
                            </div>
                          </div>

                          <div className="mt-3 flex items-center justify-between gap-3 text-sm">
                            <span className="text-muted">
                              {t('Last activity:')}{' '}
                              <strong className="text-text dark:text-accent-foreground">
                                {formatRelativeDateLabel(latestActivityDate)}
                              </strong>
                            </span>
                            <label className="inline-flex cursor-pointer items-center gap-2 font-semibold text-muted">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => handleToggleLinkSelection(link.id)}
                                aria-label={t('Select mobile card {name}', { name: linkTitle })}
                                className="h-4 w-4 cursor-pointer rounded border-border text-accent focus:ring-accent"
                              />
                              {t('Select')}
                            </label>
                          </div>

                          <div className="mt-4 grid grid-cols-2 gap-2">
                            <Link
                              to={`/share-links/${link.id}`}
                              onClick={resetScrollForBreadcrumbNavigation}
                              className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-accent/45 bg-accent/10 px-3 py-2 text-sm font-bold text-accent transition-all hover:bg-accent hover:text-accent-foreground focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent"
                            >
                              {t('Open')}
                              <ExternalLink className="h-3.5 w-3.5" />
                            </Link>
                            <button
                              type="button"
                              onClick={() => void handleCopyLink(link.id)}
                              className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/45 bg-surface px-3 py-2 text-sm font-bold text-text transition-colors duration-200 hover:border-accent/35 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent dark:border-white/10 dark:bg-white/[0.035] dark:text-accent-foreground motion-reduce:transition-none"
                            >
                              <Copy className="h-4 w-4" />
                              {copiedLinkId === link.id ? t('Copied') : t('Copy')}
                            </button>
                            <AppPopover
                              className="relative"
                              buttonAriaLabel={t('Card actions for {name}', { name: linkTitle })}
                              buttonClassName={(open) =>
                                cn(
                                  'inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/45 bg-surface px-3 py-2 text-sm font-bold text-text transition-colors duration-200 hover:border-accent/35 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent dark:border-white/10 dark:bg-white/[0.035] dark:text-accent-foreground motion-reduce:transition-none',
                                  open ? 'border-accent/45 text-accent' : '',
                                )
                              }
                              buttonContent={
                                <>
                                  <Ellipsis className="h-4 w-4" />
                                  {t('More')}
                                </>
                              }
                              panelClassName="w-64 rounded-2xl border border-border/50 bg-surface p-2 shadow-lg dark:border-white/10 dark:bg-surface-dark-1"
                              panel={(close) => (
                                <div
                                  className="space-y-1"
                                  role="group"
                                  aria-label={t('More actions for {name}', { name: linkTitle })}
                                >
                                  <Link
                                    to={`/share-links/${link.id}`}
                                    onClick={() => {
                                      resetScrollForBreadcrumbNavigation();
                                      close();
                                    }}
                                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                  >
                                    <ExternalLink className="h-4 w-4" />
                                    {t('Details')}
                                  </Link>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      close();
                                      setEditingLink(link);
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                  >
                                    <Ellipsis className="h-4 w-4" />
                                    {t('Edit label')}
                                  </button>
                                  {linkStatus === 'active' ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        close();
                                        void handleToggleLinkActive(link, false);
                                      }}
                                      className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                    >
                                      <Lock className="h-4 w-4" />
                                      {t('Pause link')}
                                    </button>
                                  ) : null}
                                  {linkStatus === 'inactive' ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        close();
                                        void handleToggleLinkActive(link, true);
                                      }}
                                      className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                    >
                                      <LockOpen className="h-4 w-4" />
                                      {t('Resume link')}
                                    </button>
                                  ) : null}
                                  <div className="my-1 h-px bg-border/50 dark:bg-white/10" />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      close();
                                      handleDeleteLink(link);
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-danger transition-colors hover:bg-danger/10"
                                  >
                                    <Trash2 className="h-4 w-4" />
                                    {t('Delete link')}
                                  </button>
                                </div>
                              )}
                            />
                            <button
                              type="button"
                              onClick={() => handleDeleteLink(link)}
                              className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-sm font-bold text-danger transition-all hover:bg-danger/15 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-danger"
                            >
                              <Trash2 className="h-4 w-4" />
                              {t('Delete')}
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>

                  <div className="hidden overflow-x-auto rounded-2xl border border-border/45 bg-surface-1/85 dark:border-white/10 dark:bg-white/[0.035] lg:block">
                    <div className="grid min-w-248 grid-cols-[minmax(24rem,1fr)_6.5rem_7.5rem_7rem_9.5rem_11rem] gap-3 border-b border-border/45 px-4 py-3 text-[0.68rem] font-bold uppercase tracking-[0.16em] text-muted dark:border-white/10">
                      <span>{t('Link')}</span>
                      <span className="text-right">{t('Views')}</span>
                      <span className="text-right">{t('Downloads')}</span>
                      <span className="text-right">{t('Sessions')}</span>
                      <span>{t('Last activity')}</span>
                      <span className="text-right">{t('Actions')}</span>
                    </div>

                    <div className="divide-y divide-border/35 dark:divide-white/10">
                      {filteredLinks.map((link, index) => {
                        const fullUrl = `${window.location.origin}/share/${link.id}`;
                        const linkStatus = getShareLinkStatus(link);
                        const selectionSummary = getSelectionSummary(link);
                        const selectionStatus = selectionSummary.status ?? null;
                        const projectLink = isProjectLink(link);
                        const importantSelectionLabel =
                          !projectLink &&
                          (selectionStatus === 'submitted' || selectionStatus === 'in_progress')
                            ? t('Selection {status}', { status: formatSelectionStatusLabel(selectionStatus) })
                            : null;
                        const linkTitle = getShareLinkTitle(link);
                        const sourceName = getShareLinkSource(link);
                        const createdDate = formatDateLabel(link.created_at);
                        const expiresDate = formatDateLabel(link.expires_at, t('No expiration'));
                        const latestActivityDate = link.latest_activity_at;
                        const latestActivity = formatDateLabel(latestActivityDate);
                        const totalLinkDownloads = getTotalDownloads(link);
                        const sessions = selectionSummary.total_sessions ?? 0;
                        const isSelected = selectedLinkIds.has(link.id);

                        return (
                          <article
                            key={link.id}
                            className={cn(
                              'group grid min-w-248 grid-cols-[minmax(24rem,1fr)_6.5rem_7.5rem_7rem_9.5rem_11rem] gap-3 px-4 py-3.5 transition-colors duration-200 hover:bg-surface-2/70 dark:hover:bg-white/5.5',
                              isSelected ? 'bg-accent/8 ring-1 ring-inset ring-accent/35' : '',
                            )}
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <label className="inline-flex cursor-pointer items-center border-r border-border/35 pr-3 dark:border-white/10">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => handleToggleLinkSelection(link.id)}
                                  aria-label={t('Select share link {name}', { name: linkTitle })}
                                  className="h-4 w-4 cursor-pointer rounded border-border text-accent focus:ring-accent"
                                />
                              </label>
                              <ShareLinkPreview
                                index={index}
                                title={linkTitle}
                                source={sourceName}
                                projectLink={projectLink}
                                thumbnailUrl={link.cover_photo_thumbnail_url}
                              />
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                  <Link
                                    to={`/share-links/${link.id}`}
                                    onClick={resetScrollForBreadcrumbNavigation}
                                    className="min-w-0 truncate text-[1.05rem] font-bold leading-tight text-text transition-colors hover:text-accent focus:outline-hidden focus-visible:rounded-md focus-visible:ring-[3px] focus-visible:ring-accent dark:text-accent-foreground"
                                  >
                                    {linkTitle}
                                  </Link>
                                  <ShareLinkStatusBadge status={linkStatus} />
                                  <span className="inline-flex rounded-full border border-border/45 bg-surface px-2 py-0.5 text-[0.68rem] font-bold uppercase tracking-wide text-muted dark:border-white/10 dark:bg-white/4">
                                    {projectLink ? t('Project') : t('Gallery')}
                                  </span>
                                  {importantSelectionLabel ? (
                                    <span className="inline-flex rounded-full border border-success/25 bg-success/10 px-2 py-0.5 text-[0.68rem] font-bold uppercase tracking-wide text-success">
                                      {importantSelectionLabel}
                                    </span>
                                  ) : null}
                                  {link.has_password ? (
                                    <span className="inline-flex items-center gap-1 rounded-full border border-border/45 bg-surface px-2 py-0.5 text-[0.68rem] font-bold uppercase tracking-wide text-muted dark:border-white/10 dark:bg-white/4">
                                      <Lock className="h-3 w-3" />
                                      {t('Password')}
                                    </span>
                                  ) : null}
                                </div>

                                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
                                  <a
                                    href={fullUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="min-w-0 truncate font-semibold text-accent transition-colors hover:text-accent/80"
                                  >
                                    {getPublicLinkLabel(link.id)}
                                  </a>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    {projectLink ? t('Project link') : t('{name} gallery link', { name: sourceName })}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span>{t('Created')} {createdDate}</span>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    {expiresDate === 'No expiration'
                                      ? t('No expiration')
                                      : t('Expires {date}', { date: expiresDate })}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center justify-end font-sans text-sm font-bold text-text [font-variant-numeric:tabular-nums] dark:text-accent-foreground">
                              {numberFormatter.format(link.views ?? 0)}
                            </div>
                            <div className="flex items-center justify-end font-sans text-sm font-bold text-text [font-variant-numeric:tabular-nums] dark:text-accent-foreground">
                              {numberFormatter.format(totalLinkDownloads)}
                            </div>
                            <div className="flex items-center justify-end font-sans text-sm font-bold text-text [font-variant-numeric:tabular-nums] dark:text-accent-foreground">
                              {numberFormatter.format(sessions)}
                            </div>
                            <div className="flex flex-col justify-center text-sm">
                              <span className="font-bold text-text dark:text-accent-foreground">
                                {latestActivity}
                              </span>
                              <span className="text-xs text-muted">
                                {formatRelativeDateLabel(latestActivityDate)}
                              </span>
                            </div>

                            <div className="flex items-center justify-end gap-2">
                              <Link
                                to={`/share-links/${link.id}`}
                                onClick={resetScrollForBreadcrumbNavigation}
                                aria-label={t('Open details for {name}', { name: linkTitle })}
                                className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-accent/50 bg-accent/10 px-3 py-2 text-sm font-bold text-accent transition-all hover:bg-accent hover:text-accent-foreground focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
                              >
                                {t('Open')}
                                <ExternalLink className="h-3.5 w-3.5" />
                              </Link>
                              <button
                                type="button"
                                onClick={() => void handleCopyLink(link.id)}
                                className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-border/45 bg-surface px-3 py-2 text-sm font-bold text-text transition-all hover:border-accent/35 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:border-white/10 dark:bg-white/[0.035]"
                                aria-label={t('Copy link {name}', { name: linkTitle })}
                              >
                                <Copy className="h-4 w-4" />
                                {copiedLinkId === link.id ? t('Copied') : t('Copy')}
                              </button>
                              <AppPopover
                                className="relative"
                                buttonAriaLabel={t('More actions for {name}', { name: linkTitle })}
                                buttonClassName={(open) =>
                                  cn(
                                    'inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl border border-border/45 bg-surface text-text transition-all hover:border-accent/35 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:border-white/10 dark:bg-white/[0.035]',
                                    open ? 'border-accent/45 text-accent' : '',
                                  )
                                }
                                buttonContent={<Ellipsis className="h-4 w-4" />}
                                panelClassName="w-56 rounded-2xl border border-border/50 bg-surface p-2 shadow-lg dark:border-white/10 dark:bg-surface-dark-1"
                                panel={(close) => (
                                  <div
                                    className="space-y-1"
                                    role="group"
                                    aria-label={t('More actions for {name}', { name: linkTitle })}
                                  >
                                    <Link
                                      to={`/share-links/${link.id}`}
                                      onClick={() => {
                                        resetScrollForBreadcrumbNavigation();
                                        close();
                                      }}
                                      className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                    >
                                      <ExternalLink className="h-4 w-4" />
                                      {t('Details')}
                                    </Link>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        close();
                                        setEditingLink(link);
                                      }}
                                      className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                    >
                                      <Ellipsis className="h-4 w-4" />
                                      {t('Edit label')}
                                    </button>
                                    {linkStatus === 'active' ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          close();
                                          void handleToggleLinkActive(link, false);
                                        }}
                                        className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                      >
                                        <Lock className="h-4 w-4" />
                                        {t('Pause link')}
                                      </button>
                                    ) : null}
                                    {linkStatus === 'inactive' ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          close();
                                          void handleToggleLinkActive(link, true);
                                        }}
                                        className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-text transition-colors hover:bg-surface-1 dark:text-accent-foreground dark:hover:bg-white/6"
                                      >
                                        <LockOpen className="h-4 w-4" />
                                        {t('Resume link')}
                                      </button>
                                    ) : null}
                                    <div className="my-1 h-px bg-border/50 dark:bg-white/10" />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        close();
                                        handleDeleteLink(link);
                                      }}
                                      className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-semibold text-danger transition-colors hover:bg-danger/10"
                                    >
                                      <Trash2 className="h-4 w-4" />
                                      {t('Delete link')}
                                    </button>
                                  </div>
                                )}
                              />
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
            {hasLoadedOnce && filteredLinks.length > 0 ? (
              <p className="mt-4 text-center text-sm text-muted">
                {t('Showing {start}–{end} of {total} links', { start: numberFormatter.format((page - 1) * pageSize + 1), end: numberFormatter.format((page - 1) * pageSize + filteredLinks.length), total: numberFormatter.format(pagination.total) })}
              </p>
            ) : null}
          </section>
        </main>

        {isInitialLoading ? (
          <aside className="min-w-0">
            <ShareLinksSidebarSkeleton />
          </aside>
        ) : (
          <aside className="min-w-0 space-y-4">
            <section className="rounded-[1.35rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90 lg:p-5">
              <div className="flex items-start gap-3">
                <span className="inline-flex h-10 w-10 items-center justify-center rounded-2xl bg-accent/10 text-accent">
                  <Grid2X2 className="h-5 w-5" />
                </span>
                <div>
                  <h2 className="text-lg font-bold text-text dark:text-accent-foreground">
                    {t('Today’s focus')}
                  </h2>
                  <p className="mt-1 text-sm text-muted">
                    {t('The shortest path to the next owner action on this page.')}
                  </p>
                </div>
              </div>

              <div className="mt-4 space-y-2">
                {focusItems.map((item) => (
                  <div
                    key={item.label}
                    className={cn(
                      'rounded-2xl border px-4 py-3',
                      item.tone === 'danger'
                        ? 'border-danger/25 bg-danger/10'
                        : item.tone === 'success'
                          ? 'border-success/25 bg-success/10'
                          : item.tone === 'accent'
                            ? 'border-accent/25 bg-accent/10'
                            : 'border-border/45 bg-surface-1 dark:border-white/10 dark:bg-white/[0.035]',
                    )}
                  >
                    <p className="text-xs font-bold uppercase tracking-wide text-muted">
                      {item.label}
                    </p>
                    <p className="mt-1 font-bold text-text dark:text-accent-foreground">
                      {item.value}
                    </p>
                    <p className="mt-1 text-sm text-muted">{item.detail}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-[1.35rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90 lg:p-5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <span className="inline-flex h-10 w-10 items-center justify-center rounded-2xl bg-accent/10 text-accent">
                    <BarChart3 className="h-5 w-5" />
                  </span>
                  <h2 className="text-lg font-bold text-text dark:text-accent-foreground">
                    {t('Quick insights')}
                  </h2>
                </div>
                <select
                  aria-label={t('Insights range')}
                  className="cursor-pointer rounded-xl border border-border/45 bg-surface-1 px-3 py-2 text-xs font-semibold text-text outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 dark:border-white/10 dark:bg-white/[0.035] dark:text-accent-foreground"
                  defaultValue="30"
                >
                  <option value="30">{t('Last 30 days')}</option>
                </select>
              </div>

              <div className="mt-5">
                <QuickInsightRow
                  label={t('Top link by views')}
                  value={topByViews ? getShareLinkTitle(topByViews) : t('No viewed links yet')}
                  detail={numberFormatter.format(topByViews?.views ?? 0)}
                />
                <QuickInsightRow
                  label={t('Top link by downloads')}
                  value={topByDownloads ? getShareLinkTitle(topByDownloads) : t('No downloads yet')}
                  detail={numberFormatter.format(
                    topByDownloads ? getTotalDownloads(topByDownloads) : 0,
                  )}
                />
                <QuickInsightRow
                  label={t('Latest activity')}
                  value={
                    latestActivityLink
                      ? formatDateLabel(latestActivityLink.latest_activity_at)
                      : t('No activity')
                  }
                  detail={
                    latestActivityLink
                      ? formatRelativeDateLabel(latestActivityLink.latest_activity_at)
                      : '—'
                  }
                />
                <QuickInsightRow
                  label={t('Selection progress')}
                  value={t('{count} in progress', { count: pageInsights.selectionInProgress })}
                  detail={t('{count} submitted', { count: pageInsights.selectionSubmitted })}
                />
              </div>

              <Link
                to="/share-links"
                className="mt-4 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-border/45 bg-surface-1 px-4 py-3 text-sm font-bold text-text transition-all hover:border-accent/35 hover:bg-surface-2 hover:text-accent dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.07]"
              >
                {t('View full analytics')}
                <ArrowUpRight className="h-4 w-4" />
              </Link>
            </section>

            <section className="rounded-[1.35rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90 lg:p-5">
              <div className="flex items-start gap-3">
                <div className="rounded-xl bg-accent/10 p-2.5 text-accent">
                  <SlidersHorizontal className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-lg font-bold text-text dark:text-accent-foreground">
                    {t('Selection scope')}
                  </h2>
                  <p className="mt-1 text-sm text-muted">
                    {t('Use the checkboxes beside share links, then run bulk actions from the toolbar above the list.')}
                  </p>
                </div>
              </div>

              <div className="mt-5 rounded-2xl border border-border/45 bg-surface-1 px-4 py-3 text-sm dark:border-white/10 dark:bg-white/[0.035]">
                <p className="font-bold text-text dark:text-accent-foreground">
                  {t('{count} selected', { count: selectedLinkCount })}
                </p>
                <p className="mt-1 text-muted">
                  {t('Active sessions that can be closed: {closable} · Closed sessions that can be reopened: {reopenable}', { closable: numberFormatter.format(selectedClosableSessionCount), reopenable: numberFormatter.format(selectedReopenableSessionCount) })}
                </p>
              </div>
            </section>

            <section className="rounded-[1.15rem] border border-border/50 bg-surface/95 p-4 dark:border-white/10 dark:bg-surface-dark/90">
              <div className="flex items-start gap-3">
                <Info className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
                <div className="min-w-0 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <p className="font-bold text-text dark:text-accent-foreground">
                      {t('Active links: {count}', { count: pageInsights.active })}
                    </p>
                    <Link to="/share-links" className="font-bold text-accent hover:underline">
                      {t('View sessions')}
                    </Link>
                  </div>
                  <p className="mt-1 text-muted">
                    {t('In progress: {active} · Submitted: {submitted}', { active: numberFormatter.format(pageInsights.selectionInProgress), submitted: numberFormatter.format(pageInsights.selectionSubmitted) })}
                  </p>
                </div>
              </div>
            </section>
          </aside>
        )}
      </div>

      <PaginationControls pagination={pagination} isLoading={isLoading} />

      {editingLink ? (
        <ShareLinkEditorModal
          isOpen={Boolean(editingLink)}
          link={editingLink}
          onClose={() => setEditingLink(null)}
          onSave={handleSaveEditedLink}
        />
      ) : null}

      {ConfirmModal}
    </div>
  );
};
