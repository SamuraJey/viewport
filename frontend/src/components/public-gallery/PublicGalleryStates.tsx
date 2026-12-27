import { t } from '../../i18n';
import { LanguageSelect } from '../LanguageSelect';
import { CircleAlert } from 'lucide-react';
import { Clock3 } from 'lucide-react';
import { Link } from 'react-router';

interface PublicGalleryErrorProps {
  error: string;
  onRetry?: () => void;
}

export const PublicGalleryError = ({ error, onRetry }: PublicGalleryErrorProps) => (
  <div className="flex min-h-screen items-center justify-center bg-surface p-4 text-text">
    <div className="fixed top-4 right-4 z-30 sm:top-6 sm:right-6">
      <LanguageSelect />
    </div>
    <div className="w-full max-w-md rounded-3xl border border-border/50 bg-surface p-8 text-center shadow-2xl sm:p-10">
      <div className="w-20 h-20 bg-danger/10 rounded-full flex items-center justify-center mx-auto mb-6">
        <CircleAlert className="w-10 h-10 text-danger" />
      </div>
      <h1 className="mb-3 text-3xl font-bold tracking-tight text-text">{t('Gallery Not Available')}</h1>
      <p className="text-lg font-medium text-muted">{error}</p>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-6 min-h-11 rounded-xl bg-accent px-5 py-2 text-sm font-semibold text-accent-foreground"
        >
          {t('Try Again')}
        </button>
      ) : null}
    </div>
  </div>
);

export const PublicGalleryExpired = () => (
  <div className="flex min-h-screen items-center justify-center bg-surface p-4 text-text">
    <div className="fixed top-4 right-4 z-30 sm:top-6 sm:right-6">
      <LanguageSelect />
    </div>
    <div className="w-full max-w-lg rounded-3xl border border-border/50 bg-surface p-8 text-center shadow-2xl sm:p-10">
      <div className="w-20 h-20 bg-accent/10 rounded-full flex items-center justify-center mx-auto mb-6">
        <Clock3 className="w-10 h-10 text-accent" />
      </div>
      <h1 className="mb-3 text-3xl font-bold tracking-tight text-text">{t('Link Has Expired')}</h1>
      <p className="text-base font-medium text-muted sm:text-lg">
        {t('This share link is no longer active. Ask the photographer for a new one.')}
      </p>

      <Link
        to="/"
        className="mt-7 inline-flex items-center justify-center rounded-xl bg-accent px-5 py-2.5 text-sm font-semibold text-accent-foreground transition-all duration-200 hover:-translate-y-0.5 hover:bg-accent/90 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
      >
        {t('Go to home page')}
      </Link>
    </div>
  </div>
);
