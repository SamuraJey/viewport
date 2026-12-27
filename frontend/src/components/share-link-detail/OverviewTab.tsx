import { t } from '../../i18n';
import {
  BarChart3,
  CircleCheckBig,
  Download,
  MousePointerClick,
  SlidersHorizontal,
} from 'lucide-react';
import { MetricCard } from '../dashboard/MetricCard';
import { ShareLinkTrendChart } from '../share-links/ShareLinkTrendChart';

import type { AnalyticsPoint } from './types';
import { formatPercent } from './utils';

export interface OverviewTabProps {
  totals: {
    totalViews: number;
    uniqueViews: number;
    zipDownloads: number;
    singleDownloads: number;
  };
  uniqueViewRate: number;
  downloadsPerView: number;
  selectionSummary: {
    selected_count: number;
    total_sessions: number;
    submitted_sessions: number;
    in_progress_sessions: number;
    is_enabled: boolean;
  };
  recentPoints: AnalyticsPoint[];
  analyticsPoints: AnalyticsPoint[];
  isProjectLink: boolean;
  latestPoint: AnalyticsPoint | null;
  onNavigateToAnalytics: () => void;
  onNavigateToSelection: () => void;
  numberFormatter: Pick<Intl.NumberFormat, 'format'>;
  formatDay: (isoDay: string) => string;
}

export const OverviewTab = ({
  totals,
  uniqueViewRate,
  downloadsPerView,
  selectionSummary,
  recentPoints,
  analyticsPoints,
  isProjectLink,
  latestPoint,
  onNavigateToAnalytics,
  onNavigateToSelection,
  numberFormatter,
  formatDay,
}: OverviewTabProps) => {
  const totalDownloads = totals.zipDownloads + totals.singleDownloads;

  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          icon={MousePointerClick}
          label={t('Total views')}
          value={numberFormatter.format(totals.totalViews)}
          helper={t('{unique} unique · {rate} unique rate', { unique: numberFormatter.format(totals.uniqueViews), rate: formatPercent(uniqueViewRate) })}
        />
        <MetricCard
          icon={BarChart3}
          label={t('Unique views')}
          value={numberFormatter.format(totals.uniqueViews)}
          helper={latestPoint ? t('Latest signal {date}', { date: formatDay(latestPoint.day) }) : t('No visits yet')}
        />
        <MetricCard
          icon={Download}
          label={t('Downloads')}
          value={numberFormatter.format(totalDownloads)}
          helper={t('{zip} ZIP · {single} single · {rate} per view', { zip: numberFormatter.format(totals.zipDownloads), single: numberFormatter.format(totals.singleDownloads), rate: formatPercent(downloadsPerView) })}
        />
        <MetricCard
          icon={CircleCheckBig}
          label={t('Selection')}
          value={numberFormatter.format(selectionSummary.selected_count)}
          helper={t('Sessions: {total} · Submitted: {submitted}', { total: numberFormatter.format(selectionSummary.total_sessions), submitted: numberFormatter.format(selectionSummary.submitted_sessions) })}
        />
      </div>

      <ShareLinkTrendChart points={analyticsPoints} />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.9fr)]">
        <div className="rounded-2xl border border-border/50 bg-surface p-5 shadow-xs">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-text">{t('Recent daily activity')}</h2>
              <p className="text-sm text-muted">
                {t('Quick read of the latest daily analytics.')}
              </p>
            </div>
            <button
              type="button"
              onClick={onNavigateToAnalytics}
              className="inline-flex items-center gap-2 rounded-xl border border-border/50 bg-surface-1 px-3 py-2 text-sm font-semibold text-text transition-colors hover:border-accent/40 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
            >
              <BarChart3 className="h-4 w-4" />
              {t('Open daily breakdown')}
            </button>
          </div>

          {recentPoints.length > 0 ? (
            <div className="mt-4 space-y-3">
              {recentPoints.map((point) => (
                <div
                  key={point.day}
                  className="grid gap-3 rounded-xl border border-border/50 bg-surface-1 px-4 py-3 text-sm text-text md:grid-cols-[minmax(0,1fr)_repeat(4,minmax(0,auto))] md:items-center"
                >
                  <div>
                    <p className="font-semibold">{formatDay(point.day)}</p>
                    <p className="text-xs text-muted">{t('Day summary')}</p>
                  </div>
                  <span className="text-xs text-muted md:text-right">
                    {t('Total')}{' '}
                    <strong className="text-text">
                      {numberFormatter.format(point.views_total)}
                    </strong>
                  </span>
                  <span className="text-xs text-muted md:text-right">
                    {t('Unique')}{' '}
                    <strong className="text-text">
                      {numberFormatter.format(point.views_unique)}
                    </strong>
                  </span>
                  <span className="text-xs text-muted md:text-right">
                    {t('ZIP')}{' '}
                    <strong className="text-text">
                      {numberFormatter.format(point.zip_downloads)}
                    </strong>
                  </span>
                  <span className="text-xs text-muted md:text-right">
                    {t('Single')}{' '}
                    <strong className="text-text">
                      {numberFormatter.format(point.single_downloads)}
                    </strong>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-4 text-sm text-muted">{t('No analytics points yet.')}</p>
          )}
        </div>

        <div className="rounded-2xl border border-border/50 bg-surface p-5 shadow-xs">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-text">{t('Selection admin')}</h2>
              <p className="text-sm text-muted">
                {isProjectLink
                  ? t('Manage one shared selection flow across every listed gallery in this project link.')
                  : t('Keep advanced photo-selection settings separate from the main link overview.')}
              </p>
            </div>
            <button
              type="button"
              onClick={onNavigateToSelection}
              className="inline-flex items-center gap-2 rounded-xl border border-border/50 bg-surface-1 px-3 py-2 text-sm font-semibold text-text transition-colors hover:border-accent/40 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
            >
              <SlidersHorizontal className="h-4 w-4" />
              {t('Open selection')}
            </button>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-border/50 bg-surface-1 px-4 py-3">
              <p className="text-xs uppercase tracking-wide text-muted">{t('Selection enabled')}</p>
              <p className="mt-2 text-lg font-semibold text-text">
                {selectionSummary.is_enabled ? t('Enabled') : t('Disabled')}
              </p>
            </div>
            <div className="rounded-xl border border-border/50 bg-surface-1 px-4 py-3">
              <p className="text-xs uppercase tracking-wide text-muted">{t('Total sessions')}</p>
              <p className="mt-2 text-lg font-semibold text-text">
                {numberFormatter.format(selectionSummary.total_sessions)}
              </p>
            </div>
            <div className="rounded-xl border border-border/50 bg-surface-1 px-4 py-3">
              <p className="text-xs uppercase tracking-wide text-muted">{t('In progress')}</p>
              <p className="mt-2 text-lg font-semibold text-text">
                {numberFormatter.format(selectionSummary.in_progress_sessions)}
              </p>
            </div>
            <div className="rounded-xl border border-border/50 bg-surface-1 px-4 py-3">
              <p className="text-xs uppercase tracking-wide text-muted">{t('Selected photos')}</p>
              <p className="mt-2 text-lg font-semibold text-text">
                {numberFormatter.format(selectionSummary.selected_count)}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
