import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { GripVertical, ImageIcon, LoaderCircle, RotateCw, Shrink, Video, X } from 'lucide-react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { AppBadge } from '../ui/AppBadge';
import { formatFileSize } from '../../lib/utils';
import { createImageThumbnail } from '../../lib/imageThumbnail';
import { observeNearViewport } from '../../lib/observeNearViewport';
import {
  isImageUploadFile,
  isVideoUploadFile,
  MAX_UPLOAD_FILE_SIZE_MB,
} from '../../constants/upload';
import type { UploadJob } from '../../types';
import { getUploadValidationError, isResizableOversizedImage } from '../../features/upload/intake';
import { t, translateKnownMessage } from '../../i18n';
import { localizeError } from '../../lib/errorHandling';

interface UploadQueueItemProps {
  locale?: string;
  job: UploadJob;
  index: number;
  totalCount: number;
  reorderDisabled: boolean;
  actionsDisabled: boolean;
  retryDisabled: boolean;
  isResizing?: boolean;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
  onResize?: (id: string) => void;
}

// Queue cards are at most a few hundred CSS pixels wide. Keeping the generated
// bitmap at the established 400px cap avoids extra decode/encode work while
// preserving a crisp preview at every grid breakpoint.
const UPLOAD_PREVIEW_MAX_DIMENSION = 400;

const statusBadge = (job: UploadJob) => {
  if (job.status === 'uploading' || job.status === 'confirming') {
    return (
      <AppBadge tone="info" variant="subtle" size="xs">
        {job.status === 'confirming' ? t('Confirming') : t('Uploading')}
      </AppBadge>
    );
  }
  if (job.status === 'success') {
    return (
      <AppBadge tone="success" variant="subtle" size="xs">
        {t('Uploaded')}
      </AppBadge>
    );
  }
  if (job.status === 'failed') {
    return (
      <AppBadge tone="danger" variant="subtle" size="xs">
        {t('Failed')}
      </AppBadge>
    );
  }
  return null;
};

export const UploadQueueItem = memo(function UploadQueueItem({
  job,
  index,
  totalCount,
  reorderDisabled,
  actionsDisabled,
  retryDisabled,
  isResizing = false,
  onRetry,
  onRemove,
  onResize,
}: UploadQueueItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: job.id, disabled: reorderDisabled });
  const rowRef = useRef<HTMLLIElement | null>(null);
  const [shouldLoadThumbnail, setShouldLoadThumbnail] = useState(false);
  const [thumbnail, setThumbnail] = useState<{ file: File; url: string | null } | null>(null);
  const thumbnailUrl = thumbnail?.file === job.file ? thumbnail.url : null;
  const validationError = getUploadValidationError(job.file);
  const canResize = Boolean(onResize) && isResizableOversizedImage(job.file);
  const canRetry = job.status === 'failed' && job.retryable !== false && !validationError;
  const isVideo = isVideoUploadFile(job.file);
  const isImage = isImageUploadFile(job.file);

  const setRowRef = useCallback(
    (node: HTMLLIElement | null) => {
      rowRef.current = node;
      setNodeRef(node);
    },
    [setNodeRef],
  );

  useEffect(() => {
    const node = rowRef.current;
    if (!node) return;

    return observeNearViewport(node, () => setShouldLoadThumbnail(true));
  }, []);

  useEffect(() => {
    if (!shouldLoadThumbnail) return;

    let disposed = false;
    let cleanup = () => {};
    const controller = new AbortController();

    void createImageThumbnail(job.file, UPLOAD_PREVIEW_MAX_DIMENSION, controller.signal).then(
      (result) => {
        if (disposed) {
          result.cleanup();
          return;
        }
        cleanup = result.cleanup;
        setThumbnail({ file: job.file, url: result.url });
      },
    );

    return () => {
      disposed = true;
      controller.abort();
      cleanup();
    };
  }, [job.file, shouldLoadThumbnail]);

  const visibleError = job.feedback ? localizeError(job.feedback) : job.error ?? validationError;
  const displayedName = job.filename || job.file.name;

  return (
    <li
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={totalCount}
      ref={setRowRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.4 : 1,
      }}
      className={`group relative flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-surface transition-colors hover:border-accent/40 dark:bg-surface-dark-1 ${
        visibleError ? 'border-danger/35' : 'border-border/40'
      } ${visibleError ? 'ring-1 ring-danger/35' : ''}`}
      data-upload-job={job.id}
    >
      <div className="relative aspect-[4/3] w-full overflow-hidden bg-slate-950">
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          disabled={reorderDisabled}
          className="absolute left-2 top-2 z-20 inline-flex h-10 w-10 touch-none cursor-grab items-center justify-center rounded-full bg-black/55 text-white shadow-sm backdrop-blur-sm transition-colors hover:bg-black/80 focus:cursor-grabbing focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950 disabled:cursor-not-allowed disabled:opacity-35"
          aria-label={t('Reorder {displayedName}, position {position} of {totalCount}', { displayedName, position: index + 1, totalCount })}
          title={t('Drag or use the keyboard to reorder')}
          data-upload-control="reorder"
        >
          <GripVertical className="h-4 w-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => onRemove(job.id)}
          disabled={actionsDisabled}
          className="absolute right-2 top-2 z-20 inline-flex h-10 w-10 items-center justify-center rounded-full bg-black/55 text-white shadow-sm backdrop-blur-sm transition-colors hover:bg-danger focus:outline-none focus-visible:ring-[3px] focus-visible:ring-danger focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950 disabled:cursor-not-allowed disabled:opacity-35"
          aria-label={t('Remove {displayedName}', { displayedName })}
          data-upload-control="remove"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>

        {thumbnailUrl ? (
          <img
            src={thumbnailUrl}
            alt={t('Preview of {displayedName}', { displayedName })}
            className="h-full w-full object-cover"
            loading="lazy"
            decoding="async"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-surface-2 text-muted dark:bg-surface-dark-2">
            {isVideo ? (
              <Video className="h-10 w-10" aria-hidden="true" />
            ) : isImage ? (
              <ImageIcon className="h-10 w-10" aria-hidden="true" />
            ) : null}
            <span className="text-xs font-bold uppercase tracking-[0.14em]">{t('Preparing preview')}</span>
          </div>
        )}
        {isResizing && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-slate-950/70 text-white backdrop-blur-sm">
            <LoaderCircle className="h-8 w-8 animate-spin" aria-hidden="true" />
            <span className="text-sm font-bold">{t('Resizing preview')}</span>
          </div>
        )}
        {job.status !== 'queued' && (
          <div className="absolute bottom-2 left-2 z-20">{statusBadge(job)}</div>
        )}
      </div>

      <div className="flex min-w-0 flex-1 flex-col p-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p
            className="min-w-0 flex-1 truncate text-sm font-semibold text-text"
            title={displayedName}
          >
            {displayedName}
          </p>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted">
          <span>
            {canResize
              ? t('{formattedFileSize} → ≤ {maxUploadFileSizeMb} MB', { formattedFileSize: formatFileSize(job.file.size), maxUploadFileSizeMb: MAX_UPLOAD_FILE_SIZE_MB })
              : formatFileSize(job.file.size)}
          </span>
          {job.renameWarning && (
            <span className="text-warning">{t('Renamed to')} {job.renameWarning}</span>
          )}
          {job.status === 'uploading' && <span className="tabular-nums">{job.progress}%</span>}
        </div>

        {visibleError && (
          <p className="mt-1.5 text-xs font-semibold leading-5 text-danger">{job.feedback ? visibleError : visibleError === 'quota_exceeded' ? t('Storage quota exceeded. Free up space or upgrade before retrying.') : translateKnownMessage(visibleError, 'An unexpected error occurred.')}</p>
        )}

        {job.status === 'uploading' && (
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2 dark:bg-surface-dark-2"
            role="progressbar"
            aria-label={t('Uploading {displayedName}', { displayedName })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={job.progress}
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${job.progress}%` }}
            />
          </div>
        )}

        {(canResize || canRetry) && (
          <div className="mt-auto flex flex-wrap items-center justify-end gap-1 pt-3">
            {canResize && (
              <button
                type="button"
                onClick={() => onResize?.(job.id)}
                disabled={actionsDisabled || isResizing}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold text-accent transition-colors hover:bg-accent/10 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45"
                aria-label={t('Resize {displayedName} to fit size limit', { displayedName })}
                data-upload-control="resize"
              >
                {isResizing ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Shrink className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('Resize')}</span>
              </button>
            )}
            {canRetry && (
              <button
                type="button"
                onClick={() => onRetry(job.id)}
                disabled={retryDisabled}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold text-accent transition-colors hover:bg-accent/10 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45"
                aria-label={t('Retry {displayedName}', { displayedName })}
                data-upload-control="retry"
              >
                <RotateCw className="h-4 w-4" aria-hidden="true" />
                <span>{t('Retry')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
});
