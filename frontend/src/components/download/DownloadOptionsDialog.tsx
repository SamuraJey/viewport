import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { formatFileSize } from '../../lib/utils';
import { handleApiError, localizeApiError, type ApiError } from '../../lib/errorHandling';
import type { DownloadEstimate, DownloadOptions, DownloadQuality, ZipWait } from '../../types/download';
import { t, useLocale } from '../../i18n';

interface DownloadOptionsDialogProps {
  open: boolean;
  title: string;
  isArchive: boolean;
  onClose: () => void;
  loadEstimate: (includeVideos: boolean) => Promise<DownloadEstimate>;
  onDownload: (options: DownloadOptions, wait: ZipWait) => Promise<void>;
  isDemo?: boolean;
}

interface EstimateResult {
  loadEstimate: DownloadOptionsDialogProps['loadEstimate'];
  includeVideos: boolean;
  retry: number;
  estimate: DownloadEstimate | null;
  error: ApiError | null;
}

// Mount a fresh choice for every opening; never persist delivery preferences.
export const DownloadOptionsDialog = (props: DownloadOptionsDialogProps) =>
  props.open ? <DownloadOptionsContent {...props} /> : null;

const DownloadOptionsContent = ({
  title,
  isArchive,
  onClose,
  loadEstimate,
  onDownload,
  isDemo = false,
}: DownloadOptionsDialogProps) => {
  useLocale();
  const [quality, setQuality] = useState<DownloadQuality>('original');
  const [includeVideos, setIncludeVideos] = useState(true);
  const [estimateResult, setEstimateResult] = useState<EstimateResult | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [downloadError, setDownloadError] = useState<ApiError | null>(null);
  const [retry, setRetry] = useState(0);
  const radioName = useId();
  const mounted = useRef(false);
  const activeDownload = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeDownload.current?.abort();
    };
  }, []);

  useEffect(() => {
    let current = true;
    void loadEstimate(includeVideos).then(
      (estimate) => {
        if (!current) return;
        setEstimateResult({ loadEstimate, includeVideos, retry, estimate, error: null });
      },
      (reason: unknown) => {
        if (!current) return;
        setEstimateResult({
          loadEstimate, includeVideos, retry, estimate: null,
          error: handleApiError(reason),
        });
      },
    );
    return () => { current = false; };
  }, [includeVideos, loadEstimate, retry]);

  const loading = estimateResult === null ||
    estimateResult.loadEstimate !== loadEstimate ||
    estimateResult.includeVideos !== includeVideos ||
    estimateResult.retry !== retry;
  // Keep the available-video checkbox stable while its next estimate is in flight.
  const estimate = estimateResult?.estimate ?? null;
  const error = downloadError ?? (!loading ? estimateResult?.error : null);
  const zipBusy = isArchive && !isDemo && error === downloadError &&
    error?.statusCode === 503 && error.responseMessage !== undefined;

  const empty = estimate !== null && estimate.image_count + estimate.video_count === 0;
  const publicationUnavailable = estimate?.publication_size_bytes === null;
  const videoOnly = estimate !== null && estimate.image_count === 0;
  const confirmDisabled = loading || downloading || !estimate || empty ||
    (!videoOnly && quality === 'publication' && publicationUnavailable);
  const sizeLabel = (bytes: number | null | undefined) => {
    if (bytes === null || bytes === undefined) return t('Unavailable');
    const size = formatFileSize(bytes);
    return isArchive ? t('Approx. {size}', { size }) : size;
  };

  const close = () => {
    activeDownload.current?.abort();
    onClose();
  };

  const confirm = async () => {
    if (confirmDisabled || activeDownload.current) return;
    const controller = new AbortController();
    activeDownload.current = controller;
    setDownloading(true);
    setDownloadError(null);
    try {
      const options: DownloadOptions = { quality: videoOnly ? 'original' : quality, includeVideos };
      await onDownload(options, {
        signal: controller.signal,
        onWaiting: () => { if (!controller.signal.aborted) setWaiting(true); },
      });
      if (!controller.signal.aborted) onClose();
    } catch (reason) {
      if (!controller.signal.aborted) setDownloadError(handleApiError(reason));
    } finally {
      activeDownload.current = null;
      if (mounted.current) {
        setWaiting(false);
        setDownloading(false);
      }
    }
  };

  return (
    <AppDialog open onClose={close} size="sm" panelClassName="rounded-3xl bg-surface p-5 text-text shadow-xl sm:p-6">
      <AppDialogTitle className="text-xl font-semibold text-text">{title}</AppDialogTitle>
      <AppDialogDescription className="mt-2 text-sm text-muted">
        {t('Choose the files that suit your download.')}
      </AppDialogDescription>
      <div className="mt-5 space-y-4" aria-busy={loading}>
        {!videoOnly ? (
          <fieldset disabled={downloading} className="space-y-2">
            <legend className="sr-only">{t('Download quality')}</legend>
            {([
              ['original', t('Full size'), t('Full-resolution files for printing'), estimate?.original_size_bytes],
              ['publication', t('For publishing'), t('JPEG · up to 2048 px · sRGB'), estimate?.publication_size_bytes],
            ] as const).map(([value, label, description, bytes]) => (
              <label key={value} htmlFor={`${radioName}-${value}`} aria-label={label} className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border p-3 ${quality === value ? 'border-accent bg-accent/5' : 'border-border/60'} ${value === 'publication' && publicationUnavailable ? 'cursor-not-allowed opacity-60' : ''}`}>
                <input id={`${radioName}-${value}`} type="radio" name={radioName} value={value} checked={quality === value}
                  aria-describedby={`${radioName}-${value}-size ${radioName}-${value}-description`}
                  disabled={value === 'publication' && publicationUnavailable}
                  onChange={() => setQuality(value)} className="mt-1 !h-4 !min-h-0 w-4 shrink-0 accent-accent" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-sm font-semibold">
                    <span>{label}</span>
                    <span id={`${radioName}-${value}-size`} className="tabular-nums text-muted">{loading ? t('Estimating…') : sizeLabel(bytes)}</span>
                  </span>
                  <span id={`${radioName}-${value}-description`} className="mt-1 block text-sm text-muted">{description}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {isArchive && (estimate?.available_video_count ?? 0) > 0 ? (
          <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
            <input type="checkbox" checked={includeVideos} disabled={downloading}
              onChange={(event) => { setDownloadError(null); setIncludeVideos(event.target.checked); }}
              className="mt-1 !h-4 !min-h-0 w-4 shrink-0 accent-accent" />
            <span className="text-sm font-semibold">{t('Include videos')}
              <span className="mt-1 block font-normal text-muted">{t('Videos are included at their original quality')}</span>
            </span>
          </label>
        ) : null}
        {loading ? <p role="status" aria-label={t('Loading download estimate')} className="text-sm text-muted">{t('Loading download estimate…')}</p> : null}
        {!loading && estimate && !empty ? (
          <p className="text-sm text-muted">
            {estimate.image_count === 1
              ? t('{count} photo', { count: estimate.image_count })
              : t('{count} photos', { count: estimate.image_count })} · {estimate.video_count === 1
              ? t('{count} video', { count: estimate.video_count })
              : t('{count} videos', { count: estimate.video_count })}
            {videoOnly ? ` · ${sizeLabel(estimate.original_size_bytes)}` : ''}
          </p>
        ) : null}
        {!loading && estimate && estimate.publication_pending_count > 0 ? (
          <p className="text-sm text-muted">
            {estimate.publication_pending_count === 1
              ? t('{count} photo unavailable for publishing. Publishing files are not available yet. Full-size files remain available.', { count: estimate.publication_pending_count })
              : t('{count} photos unavailable for publishing. Publishing files are not available yet. Full-size files remain available.', { count: estimate.publication_pending_count })}
          </p>
        ) : null}
        {!loading && empty ? <p role="status" className="text-sm text-muted">{t('No downloadable files')}</p> : null}
        {error ? (
          <div role="alert" className="rounded-xl bg-danger/10 p-3 text-sm text-danger">
            <p>{zipBusy && error.responseMessage === null
              ? t('ZIP downloads are busy. Please wait and try again.')
              : localizeApiError(error, zipBusy
                ? 'ZIP downloads are busy. Please wait and try again.'
                : 'An unexpected error occurred.')}</p>
            {zipBusy && error.retryAfterSeconds !== undefined ? (
              <p className="mt-1">{error.retryAfterSeconds === 1
                ? t('Wait at least {count} second before trying again.', { count: error.retryAfterSeconds })
                : t('Wait at least {count} seconds before trying again.', { count: error.retryAfterSeconds })}</p>
            ) : null}
            {!estimate ? <button type="button" onClick={() => setRetry((value) => value + 1)} className="mt-2 min-h-11 underline underline-offset-4">{t('Retry estimate')}</button> : null}
          </div>
        ) : null}
        {isArchive && !isDemo ? (
          <div role="status" aria-atomic="true" className={waiting ? 'rounded-xl border border-info/30 bg-info/10 p-3 text-sm text-text' : 'sr-only'}>
            {waiting ? (
              <>
                <p className="font-semibold">{t('Your ZIP is in line.')}</p>
                <p className="mt-1">{t('Keep this dialog open. The download will start automatically.')}</p>
              </>
            ) : null}
          </div>
        ) : null}
        {isDemo ? <p className="text-sm text-muted">{t('Demo: sizes and archive downloads are simulated. Sample photo downloads do not demonstrate the publishing JPEG profile.')}</p> : null}
      </div>
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={close} className="min-h-11 rounded-xl border border-border/60 px-4 text-sm font-semibold text-text hover:bg-surface-1">{waiting ? t('Cancel download') : t('Cancel')}</button>
        <button type="button" disabled={confirmDisabled} onClick={() => { void confirm(); }}
          className="min-h-11 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50">
          {waiting ? t('Waiting for ZIP…') : downloading ? t('Starting download…') : t('Download')}
        </button>
      </div>
    </AppDialog>
  );
};
