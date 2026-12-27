import { Link } from 'react-router';
import { LoaderCircle } from 'lucide-react';
import { Skeleton } from '../ui/Skeleton';
import { t } from '../../i18n';

interface GalleryLoadErrorStateProps {
  error: string;
  onRetry: () => void;
}

export const GalleryInitialLoadingState = () => (
  <div
    className="space-y-6"
    role="status"
    aria-live="polite"
    aria-label={t('Loading gallery')}
    data-testid="gallery-initial-skeleton"
  >
    <Skeleton className="h-12 w-64 rounded-xl bg-surface-foreground/10 dark:bg-surface/20" />
    <div className="rounded-3xl border border-border/50 bg-surface p-8 dark:border-border/30 dark:bg-surface-foreground/5 shadow-xs">
      <div className="flex items-center gap-4 text-muted">
        <LoaderCircle className="h-6 w-6 animate-spin text-accent motion-reduce:animate-none" />
        <div>
          <span className="text-base font-bold">{t('Loading gallery content...')}</span>
          <p className="mt-1 text-sm">{t('Preparing photos, controls, and share settings.')}</p>
        </div>
      </div>
      <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
        {Array.from({ length: 6 }).map((_, index) => (
          <Skeleton
            key={index}
            className="aspect-4/3 rounded-2xl bg-surface-foreground/10 dark:bg-surface/20"
          />
        ))}
      </div>
    </div>
  </div>
);

export const GalleryLoadErrorState = ({ error, onRetry }: GalleryLoadErrorStateProps) => (
  <div className="flex items-center justify-center min-h-[60vh]">
    <div className="flex flex-col items-center gap-5 bg-surface dark:bg-surface-foreground/5 p-8 rounded-3xl border border-border/50 dark:border-border/30 shadow-xs">
      <div className="text-danger text-xl font-bold">{t('Failed to load gallery')}</div>
      <div className="text-muted dark:text-muted-dark font-medium">{error}</div>
      <button
        type="button"
        onClick={onRetry}
        className="cursor-pointer px-6 py-3 bg-accent text-accent-foreground font-bold rounded-xl shadow-sm hover:shadow-md hover:-translate-y-0.5 transition-all duration-200 border border-accent/20 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface active:translate-y-0"
      >
        {t('Try Again')}
      </button>
    </div>
  </div>
);

export const GalleryNotFoundState = () => (
  <div className="flex items-center justify-center min-h-[60vh]">
    <div className="text-center space-y-6 bg-surface dark:bg-surface-foreground/5 p-10 rounded-3xl border border-border/50 dark:border-border/30 shadow-xs">
      <div className="text-muted dark:text-muted-dark text-xl font-bold">{t('Gallery not found')}</div>
      <Link
        to="/dashboard"
        className="inline-flex items-center gap-2 text-accent hover:text-accent/80 font-bold transition-colors focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent rounded-lg px-2 py-1"
      >
        {t('← Back to Dashboard')}
      </Link>
    </div>
  </div>
);
