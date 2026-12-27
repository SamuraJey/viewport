import { Eye, Palette, Type, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  type ReadabilityContrast,
  type ReadabilityFontScale,
  type ReadabilityLineSpacing,
  useReadabilityStore,
} from '../stores/readabilityStore';
import { AppDialog, AppDialogDescription, AppDialogTitle } from './ui/AppDialog';
import { AppSwitch } from './ui/AppSwitch';
import { t, useLocale } from '../i18n';

interface ReadabilitySettingsButtonProps {
  variant?: 'floating' | 'inline' | 'public-gallery';
}


const fontScaleOptions: ReadabilityFontScale[] = ['100', '125', '150'];

export const ReadabilitySettingsButton = ({
  variant = 'inline',
}: ReadabilitySettingsButtonProps) => {
  useLocale();
  const contrastOptions: { value: ReadabilityContrast; label: string }[] = [
    { value: 'black-on-white', label: t('Black on white') },
    { value: 'white-on-black', label: t('White on black') },
  ];
  const lineSpacingOptions: { value: ReadabilityLineSpacing; label: string }[] = [
    { value: 'normal', label: t('Normal') },
    { value: 'comfortable', label: t('Relaxed') },
    { value: 'spacious', label: t('Spacious') },
  ];
  const [isOpen, setIsOpen] = useState(false);
  const {
    enabled,
    contrast,
    fontScale,
    lineSpacing,
    reset,
    toggleEnabled,
    setContrast,
    setFontScale,
    setLineSpacing,
  } = useReadabilityStore();

  const buttonClassName =
    variant === 'floating'
      ? 'fixed right-18 top-4 z-50 inline-flex h-10 min-w-10 items-center justify-center rounded-xl border border-border/40 bg-surface/80 px-3 text-text shadow-lg backdrop-blur-md transition-all hover:shadow-xl hover:scale-110 dark:bg-surface-dark/80'
      : variant === 'public-gallery'
        ? 'inline-flex h-11 items-center gap-2 rounded-2xl border border-border/50 bg-surface/90 px-4 text-sm font-semibold text-text shadow-lg backdrop-blur-xl transition-all hover:-translate-y-0.5 hover:border-accent/40 hover:text-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-accent'
        : 'inline-flex h-10 min-w-10 items-center justify-center rounded-xl border border-border/40 bg-surface-1 px-3 text-text shadow-xs transition-all hover:-translate-y-0.5 hover:shadow-sm dark:border-border/50 dark:bg-surface-dark-1';
  const controlsDisabled = !enabled;
  const disabledControlClassName =
    'disabled:cursor-not-allowed disabled:border-border/30 disabled:bg-surface-1/60 disabled:text-muted disabled:shadow-none disabled:hover:translate-y-0 disabled:hover:border-border/30 disabled:hover:text-muted dark:disabled:bg-surface-dark-1/60';

  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        className={buttonClassName}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={enabled ? t('Open readability settings') : t('Open low-vision settings')}
      >
        <Eye className="h-4 w-4" />
        {variant === 'inline' || variant === 'public-gallery' ? (
          <span
            className={
              variant === 'public-gallery'
                ? 'hidden sm:inline'
                : 'ml-2 hidden text-xs font-semibold sm:inline'
            }
          >
            {enabled ? t('Low vision on') : t('Low vision')}
          </span>
        ) : null}
      </button>

      <AppDialog
        open={isOpen}
        onClose={() => setIsOpen(false)}
        size="lg"
        className="z-[60]"
        containerClassName="fixed inset-0 flex w-screen items-start justify-center overflow-y-auto p-4 sm:p-6 sm:items-center"
        panelClassName="relative z-10 my-4 overflow-y-auto rounded-3xl border border-border/50 bg-surface p-6 shadow-2xl max-sm:max-h-[calc(100dvh-2rem)] sm:max-h-[min(48rem,calc(100dvh-3rem))] dark:border-border/30 dark:bg-surface-dark"
      >
        <div className="flex items-start justify-between gap-4 border-b border-border/40 pb-4">
          <div>
            <AppDialogTitle className="text-xl font-bold text-text">{t('Low-vision mode')}</AppDialogTitle>
            <AppDialogDescription className="mt-1 text-sm text-muted">
              {t('Increase readability with stronger contrast, larger text, and larger controls.')}
            </AppDialogDescription>
          </div>
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-border/50 bg-surface-1 text-muted transition-colors hover:text-text dark:bg-surface-dark-1"
            aria-label={t('Close readability settings')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 space-y-6">
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-border/40 bg-surface-1 p-4 dark:bg-surface-dark-1">
              <div>
                <p className="text-sm font-semibold text-text">{t('Enable low-vision mode')}</p>
                <p className="text-xs text-muted">
                  {t('Applies system-wide readability settings and larger controls.')}
                </p>
              </div>
              <AppSwitch
                checked={enabled}
                onChange={toggleEnabled}
                className="inline-flex h-7 w-12 items-center rounded-full bg-border/50 px-0.5 transition data-checked:bg-accent"
                thumbClassName="size-6 translate-x-0 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-5"
                aria-label={t('Enable low-vision mode')}
              >
                <span className="sr-only">{enabled ? t('Enabled') : t('Disabled')}</span>
              </AppSwitch>
            </div>
          </section>

          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Palette className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
                {t('Contrast theme')}
              </h3>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {contrastOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setContrast(option.value)}
                  disabled={controlsDisabled}
                  aria-disabled={controlsDisabled}
                  className={`rounded-2xl border px-4 py-3 text-left text-sm font-semibold transition-colors ${
                    contrast === option.value
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-border/50 bg-surface-1 text-text dark:bg-surface-dark-1'
                  } ${disabledControlClassName}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Type className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
                {t('Font scale')}
              </h3>
            </div>
            <div className="flex flex-wrap gap-2">
              {fontScaleOptions.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setFontScale(option)}
                  disabled={controlsDisabled}
                  aria-disabled={controlsDisabled}
                  className={`rounded-xl px-4 py-2 text-sm font-semibold transition-colors ${
                    fontScale === option
                      ? 'bg-accent text-accent-foreground'
                      : 'border border-border/50 bg-surface-1 text-text dark:bg-surface-dark-1'
                  } ${disabledControlClassName}`}
                >
                  {option}%
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
              {t('Line spacing')}
            </h3>
            <div className="flex flex-wrap gap-2">
              {lineSpacingOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setLineSpacing(option.value)}
                  disabled={controlsDisabled}
                  aria-disabled={controlsDisabled}
                  className={`rounded-xl px-4 py-2 text-sm font-semibold transition-colors ${
                    lineSpacing === option.value
                      ? 'bg-accent text-accent-foreground'
                      : 'border border-border/50 bg-surface-1 text-text dark:bg-surface-dark-1'
                  } ${disabledControlClassName}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </section>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-4">
          <Link
            to="/accessibility"
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border/50 bg-surface-1 px-3 py-2 text-sm font-semibold text-text transition-all duration-200 hover:border-accent/40 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:bg-surface-dark-1"
          >
            {t('Accessibility page')}
          </Link>
          <button
            type="button"
            onClick={reset}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border/50 bg-surface px-3 py-2 text-sm font-semibold text-text transition-all duration-200 hover:border-accent/40 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:bg-surface-dark-1"
          >
            {t('Reset')}
          </button>
        </div>
      </AppDialog>
    </>
  );
};
