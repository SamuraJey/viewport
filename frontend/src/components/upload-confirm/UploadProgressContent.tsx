import { formatFileSize } from '../../lib/utils';
import type { UploadProgress } from '../../hooks/usePhotoUpload';
import { t } from '../../i18n';
import { localizeError } from '../../lib/errorHandling';

interface UploadProgressContentProps {
  progress: UploadProgress;
  totalCount: number;
  retriesAvailable?: boolean;
  paused?: boolean;
  offline?: boolean;
}

export const UploadProgressContent = ({ progress, totalCount, retriesAvailable = false, paused = false, offline = false }: UploadProgressContentProps) => {
  const confirmed = progress.confirmedFiles ?? progress.successCount;
  const transferred = progress.transferredFiles ?? confirmed;
  const failed = progress.failedCount;
  const stopped = offline || paused;
  const confirming = Object.values(progress.files).some((file) => file.status === 'confirming');
  const transferring = progress.remainingBytes === undefined
    ? Object.values(progress.files).some((file) => file.status === 'queued' || file.status === 'uploading')
    : progress.remainingBytes > 0;
  const state = offline ? t('Offline — resumes when connected') : paused ? t('Upload paused') : confirming && !transferring ? t('Confirming uploads') : t('Uploading');
  const counts = t('{transferred} transferred · {confirmed} confirmed of {total}', { transferred, confirmed, total: totalCount });
  const seconds = transferring ? progress.etaSeconds : undefined;
  const eta = seconds === undefined || !Number.isFinite(seconds) || stopped ? null : seconds < 60 ? t('About {count} sec left', { count: Math.ceil(seconds) }) : t('About {count} min left', { count: Math.ceil(seconds / 60) });
  return (
    <div data-testid="upload-overall-status" className="space-y-2.5">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{state}. {counts}{failed > 0 ? t(' {count} failed.', { count: failed }) : ''}</div>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm font-bold text-text">{state}</p>
        <p className="shrink-0 text-sm font-bold tabular-nums text-text">{progress.percentage}%</p>
      </div>
      <div role="progressbar" aria-label={t('Overall upload progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percentage} className="h-2.5 w-full overflow-hidden rounded-full bg-surface-2 dark:bg-surface-dark-2">
        <div className="h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${progress.percentage}%` }} />
      </div>
      <p className="text-sm font-semibold tabular-nums text-text">{counts}</p>
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs font-medium tabular-nums text-muted">
        <span>{formatFileSize(progress.loaded)} / {formatFileSize(progress.total)}</span>
        {!stopped && Boolean(progress.bytesPerSecond) && <span>{t('{speed}/s', { speed: formatFileSize(progress.bytesPerSecond!) })}</span>}
        {eta && <span>{eta}</span>}
      </div>
      {!stopped && <p className="truncate text-xs text-muted">{progress.currentFile || t('Preparing files')}</p>}
      {progress.rateLimit && <p role="status" className="text-xs font-semibold text-warning">{localizeError(progress.rateLimit)}</p>}
      {failed > 0 && <p className="text-xs font-semibold text-danger">{t('{count} failed', { count: failed })} — {retriesAvailable ? t('you can retry other failed files now.') : t('retry will be available when this run finishes.')}</p>}
    </div>
  );
};
