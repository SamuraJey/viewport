import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  TriangleAlert,
  CircleCheckBig,
  Images,
  LoaderCircle,
  Shrink,
  Upload,
  Minus,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { PhotoUploadResponse } from '../../types';
import { usePhotoUpload, type UploadSessionOptions } from '../../hooks/usePhotoUpload';
import { resizeImageForUpload } from '../../lib/imageResize';
import { formatFileSize } from '../../lib/utils';
import { MAX_UPLOAD_FILE_SIZE_MB } from '../../constants/upload';
import {
  isResizableOversizedImage,
  filterUploadIntake,
  extractFilesFromEvent,
  transferUploadSourcePath,
} from '../../features/upload/intake';
import { rememberResizedSource } from '../../features/upload/sessionMetadata';
import { PasteHandler } from './PasteHandler';
import { UploadQueueList } from './UploadQueueList';
import { UploadProgressContent } from '../upload-confirm/UploadProgressContent';
import { UploadResultContent } from '../upload-confirm/UploadResultContent';
import { UploadCancelWarning } from '../upload-confirm/UploadModalActions';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { t, useLocale } from '../../i18n';

export interface UploadConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  files: File[];
  existingFilenames?: string[];
  galleryId: string;
  onUploadComplete: (result: PhotoUploadResponse) => void;
  onFilesAdded?: (files: File[]) => number | void;
  onFilesChange?: (files: File[]) => void;
  onModalStateChange?: (isOpen: boolean) => void;
  onBusyChange?: (isBusy: boolean) => void;
  galleryName?: string;
  onMinimize?: () => void;
  onRestore?: () => void;
  session?: UploadSessionOptions;
  storageFailed?: boolean;
}

const showCompletionToast = (result: PhotoUploadResponse) => {
  if (result.failed_uploads === 0) {
    toast.success(t('Upload complete'), {
      description: result.total_files === 1
        ? t('{successfulCount} of {totalCount} file uploaded successfully.', {
            totalCount: result.total_files,
            successfulCount: result.successful_uploads,
          })
        : t('{successfulCount} of {totalCount} files uploaded successfully.', {
            totalCount: result.total_files,
            successfulCount: result.successful_uploads,
          }),
    });
    return;
  }
  if (result.successful_uploads > 0) {
    toast.warning(t('Upload finished with issues'), {
      description: t('{successfulCount} uploaded and {failedCount} need attention.', {
        successfulCount: result.successful_uploads,
        failedCount: result.failed_uploads,
      }),
    });
    return;
  }
  toast.error(t('Upload failed'), {
    description: t('None of the {totalCount} files could be uploaded. Retry files individually below.', { totalCount: result.total_files }),
  });
};

export const UploadConfirmModal = memo(
  ({
    isOpen,
    onClose,
    files,
    existingFilenames,
    galleryId,
    onUploadComplete,
    onFilesAdded,
    onFilesChange,
    onModalStateChange,
    onBusyChange,
    galleryName, onMinimize, onRestore, session, storageFailed,
  }: UploadConfirmModalProps) => {
    const locale = useLocale();
    const {
      isUploading,
      manualPaused, offline, setPaused,
      progress,
      result,
      setResult,
      jobs,
      jobIds,
      totalSize,
      validUploadCount,
      hasValidFiles,
      handleRemoveJob,
      handleReorderJobs,
      handleReplaceJob,
      handleUpload,
      handleRetryFile,
      handleRetryFailed,
      cancelUpload,
    } = usePhotoUpload(galleryId, files, existingFilenames, onFilesChange, session);
    const [queueFilter, setQueueFilter] = useState<'all' | 'failed'>('all');
    const [showCancelWarning, setShowCancelWarning] = useState(false);
    const [resizingJobId, setResizingJobId] = useState<string | null>(null);
    const [isResizingAll, setIsResizingAll] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [isScanningDrop, setIsScanningDrop] = useState(false);
    const uploadButtonRef = useRef<HTMLButtonElement>(null);
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const isActiveRef = useRef(true);

    const resizableJobs = useMemo(
      () => session?.recovered ? [] : jobs.filter((job) => isResizableOversizedImage(job.file)),
      [jobs, session?.recovered],
    );
    const failedFilenames = useMemo(
      () =>
        new Set(
          result?.results
            .filter((item) => !item.success)
            .map((item) => item.original_filename || item.filename),
        ),
      [result],
    );
    const failedJobs = jobs.filter(
      (job) =>
        job.status === 'failed' ||
        ((job.status === 'queued' || job.status === 'uploading' || job.status === 'confirming') &&
          failedFilenames.has(job.filename)),
    );
    const visibleJobs = queueFilter === 'failed' ? failedJobs : jobs;
    const retryableCount = jobs.filter(
      (job) => job.status === 'failed' && job.retryable !== false,
    ).length;
    const retryDisabled = (isUploading && !result) || isResizingAll || resizingJobId !== null;

    const intakeDisabled =
      !onFilesAdded ||
      isUploading ||
      isResizingAll ||
      resizingJobId !== null ||
      Boolean(result) ||
      isScanningDrop;
    const addFiles = useCallback((files: File[]) => {
      const { acceptedFiles, error } = filterUploadIntake(files);
      if (error) toast.warning(error);
      return acceptedFiles.length ? onFilesAdded?.(acceptedFiles) ?? 0 : 0;
    }, [onFilesAdded]);

    const handlePaste = useCallback(
      (pastedFiles: File[]) => {
        const stagedCount = addFiles(pastedFiles);
        if (stagedCount === 0) return;
        toast.info((stagedCount === 1 ? t('{count} file pasted', { count: stagedCount }) : t('{count} files pasted', { count: stagedCount })), {
          description:
            stagedCount === 1 && pastedFiles.length === 1
              ? pastedFiles[0]?.name
              : t('Added to the current upload queue from the clipboard.'),
        });
      },
      [addFiles],
    );

    const handleDragOver = useCallback(
      (event: DragEvent<HTMLDivElement>) => {
        if (intakeDisabled) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
        setIsDragOver(true);
      },
      [intakeDisabled],
    );

    const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      setIsDragOver(false);
    }, []);

    const handleDrop = useCallback(
      async (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragOver(false);
        if (intakeDisabled || event.dataTransfer.files.length === 0) return;
        setIsScanningDrop(true);
        try {
          const { files } = await extractFilesFromEvent(event.nativeEvent as Event);
          if (!isActiveRef.current) return;
          addFiles(files);
        } catch (error) {
          if (isActiveRef.current) {
            toast.error(t('Could not read the dropped folder'), {
              description: error instanceof Error ? error.message : t('Try again.'),
            });
          }
        } finally {
          if (isActiveRef.current) setIsScanningDrop(false);
        }
      },
      [intakeDisabled, addFiles],
    );

    useEffect(() => {
      onBusyChange?.(isUploading || isResizingAll || resizingJobId !== null);
    }, [isResizingAll, isUploading, onBusyChange, resizingJobId]);

    useEffect(() => {
      isActiveRef.current = isOpen;
      return () => { isActiveRef.current = false; };
    }, [isOpen]);
    useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

    const handleForceClose = useCallback(async () => {
      isActiveRef.current = false;
      const partialResult = await cancelUpload();
      setShowCancelWarning(false);
      if (partialResult) {
        onUploadComplete(partialResult);
      }
      setQueueFilter('all');
      onClose();
      onModalStateChange?.(false);
    }, [cancelUpload, onClose, onModalStateChange, onUploadComplete]);

    const handleClose = useCallback(() => {
      if (result && !isUploading) {
        showCompletionToast(result);
        onUploadComplete(result);
        setResult(null);
        setShowCancelWarning(false);
        setQueueFilter('all');
        onClose();
        onModalStateChange?.(false);
        return;
      }
      if (files.length === 0) {
        isActiveRef.current = false;
        setQueueFilter('all');
        onClose();
        onModalStateChange?.(false);
        return;
      }
      setShowCancelWarning(true);
    }, [
      files.length,
      isUploading,
      onClose,
      onModalStateChange,
      onUploadComplete,
      result,
      setResult,
    ]);

    const handleResize = useCallback(
      async (jobId: string) => {
        const job = jobs.find((candidate) => candidate.id === jobId);
        if (!job) return;
        setResizingJobId(jobId);
        try {
          const resized = await resizeImageForUpload(job.file);
          if (session) await rememberResizedSource(job.file, resized);
          if (!isActiveRef.current) return;
          transferUploadSourcePath(job.file, resized);
          handleReplaceJob(jobId, resized);
        } catch (error) {
          if (!isActiveRef.current) return;
          toast.error(t('Could not resize {name}', { name: job.file.name }), {
            description: error instanceof Error ? error.message : t('Try a smaller source file.'),
          });
        } finally {
          if (isActiveRef.current) setResizingJobId(null);
        }
      },
      [handleReplaceJob, jobs, session],
    );

    const handleResizeAll = useCallback(async () => {
      if (isResizingAll || resizableJobs.length === 0) return;
      setIsResizingAll(true);
      const workingFiles = [...files];
      try {
        for (const job of resizableJobs) {
          if (!isActiveRef.current) break;
          const index = workingFiles.findIndex((file) => file === job.file);
          if (index < 0) continue;
          setResizingJobId(job.id);
          try {
            const resized = await resizeImageForUpload(job.file);
            if (session) await rememberResizedSource(job.file, resized);
            if (!isActiveRef.current) break;
            transferUploadSourcePath(job.file, resized);
            workingFiles[index] = resized;
          } catch (error) {
            if (!isActiveRef.current) break;
            toast.error(t('Could not resize {name}', { name: job.file.name }), {
              description: error instanceof Error ? error.message : t('Try a smaller source file.'),
            });
          }
        }
      } finally {
        setResizingJobId(null);
        setIsResizingAll(false);
        if (isActiveRef.current) onFilesChange?.(workingFiles);
      }
    }, [files, isResizingAll, onFilesChange, resizableJobs, session]);

    const liveMessage = isScanningDrop
      ? t('Scanning dropped folder for photos and videos.')
      : progress
        ? t('Upload in progress. {uploaded} of {total} files uploaded.', { uploaded: progress.successCount, total: files.length }) +
          (progress.failedCount > 0 ? t(' {count} failed.', { count: progress.failedCount }) : '')
        : result
          ? t('{successfulCount} of {totalCount} files uploaded. {failedCount} failed.', {
              successfulCount: result.successful_uploads,
              totalCount: result.total_files,
              failedCount: result.failed_uploads,
            })
          : t('{validUploadCount} of {length} files ready to upload.', { validUploadCount, length: files.length });

    if (!isOpen) return onRestore ? (
      <section aria-label={t('Upload progress')} className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 max-w-sm rounded-2xl border border-border bg-surface p-4 text-text shadow-lg md:bottom-5 md:left-auto md:right-5 dark:bg-surface-dark">
        <div className="mb-2 flex items-center justify-between gap-3">
          <p className="min-w-0 truncate font-bold" title={galleryName}>{galleryName}</p>
          <button type="button" className="min-h-11 shrink-0 rounded-xl border border-border px-3 text-sm font-bold focus-visible:ring-[3px] focus-visible:ring-accent" onClick={onRestore}>{t('Restore upload')}</button>
        </div>
        {progress ? <UploadProgressContent progress={progress} totalCount={files.length} paused={manualPaused} offline={offline} /> : <p role="status" className="text-sm text-muted">{isUploading ? offline ? t('Offline — resumes when connected') : manualPaused ? t('Upload paused') : t('Preparing files') : result ? liveMessage : t('Review files')}</p>}
        {isUploading && <button type="button" className="mt-2 min-h-11 rounded-xl border border-border px-3 text-sm font-bold focus-visible:ring-[3px] focus-visible:ring-accent" onClick={() => setPaused(!manualPaused)}>{manualPaused ? t('Resume upload') : t('Pause upload')}</button>}
      </section>
    ) : null;

    return (
      <>
        <PasteHandler onPaste={handlePaste} disabled={intakeDisabled} />
        <AppDialog
          open={isOpen}
          onClose={handleClose}
          size="5xl"
          initialFocusRef={isUploading || result || !hasValidFiles || isResizingAll || resizingJobId ? closeButtonRef : uploadButtonRef}
          focusControlOnMobile={isUploading || Boolean(result)}
          panelProps={{
            'data-upload-dropzone': 'review-queue',
            onDragEnter: handleDragOver,
            onDragOver: handleDragOver,
            onDragLeave: handleDragLeave,
            onDrop: handleDrop,
          }}
          containerClassName="fixed inset-0 flex w-screen items-start justify-center overflow-y-auto p-3 sm:p-6"
          backdropClassName="fixed inset-0 bg-slate-950/60 backdrop-blur-md"
          panelClassName="relative my-1 flex min-h-0 max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-3xl bg-surface shadow-2xl sm:my-8 sm:max-h-[calc(100dvh-4rem)] dark:bg-surface-foreground"
        >
          <div className="shrink-0 border-b border-border/45 bg-surface px-4 py-4 sm:px-7 sm:py-5 dark:bg-surface-foreground">
            <div className="relative">
              <div>
                <div className="mb-2 flex min-h-11 flex-wrap content-center items-center gap-2 pr-28 sm:mb-3">
                  <span className="inline-flex items-center gap-2 rounded-full bg-accent/10 px-3 py-1 text-xs font-bold uppercase tracking-[0.14em] text-accent">
                    {result ? (
                      <CircleCheckBig className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : isUploading ? (
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Images className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isUploading ? t('Uploading') : result ? t('Transfer summary') : t('Upload queue')}
                  </span>
                  <span className="text-xs font-bold uppercase tracking-[0.14em] text-muted">
                    {files.length === 1 ? t('{count} file', { count: files.length }) : t('{count} files', { count: files.length })} · {formatFileSize(totalSize)}
                  </span>
                </div>
                <AppDialogTitle className="font-oswald text-2xl font-bold uppercase text-text sm:text-3xl">
                  {isUploading
                    ? result
                      ? t('Retrying uploads')
                      : onMinimize ? t('Uploading files') : t('Keep this window open')
                    : result
                      ? t('Upload finished')
                      : t('Review files')}
                </AppDialogTitle>
                <AppDialogDescription className="mt-2 max-w-2xl text-sm font-medium leading-6 text-muted">
                  {result
                    ? t('Successful files are being processed. Retry only the files that need attention.')
                    : isUploading
                      ? onMinimize ? t('You can minimize this dialog and keep working. Keep this browser tab open.') : t('Progress updates below are live for every file in the queue.')
                      : session?.recovered ? t('Resume the recovered upload with the selected original files.') : t('Drop more files here, or use the grips to set the upload order.')}
                </AppDialogDescription>
              </div>
              <div className="absolute right-0 top-0 flex gap-1 sm:gap-2">
              {onMinimize && (isUploading || result) && <button type="button" onClick={onMinimize} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-surface-1 text-muted hover:text-text focus-visible:ring-[3px] focus-visible:ring-accent dark:bg-surface-dark-1" aria-label={t('Minimize upload')}><Minus className="h-5 w-5" aria-hidden="true" /></button>}
              <button
                ref={closeButtonRef}
                type="button"
                onClick={handleClose}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-surface-1 text-muted transition-colors hover:bg-surface-2 hover:text-text focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent dark:bg-surface-dark-1 dark:hover:bg-surface-dark-2"
                aria-label={t('Close upload dialog')}
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
              </div>
            </div>
            {progress && (
              <div className="mt-4 border-t border-border/40 pt-4">
                <UploadProgressContent
                  progress={progress}
                  totalCount={files.length}
                  retriesAvailable={Boolean(result)}
                  paused={manualPaused}
                  offline={offline}
                />
              </div>
            )}
            {galleryName && <p className="mt-2 truncate text-sm text-muted" title={galleryName}>{galleryName}</p>}
            {storageFailed && <p role="status" className="mt-2 text-sm text-warning">{t('Upload recovery is unavailable in this browser. Keep this tab open.')}</p>}
          </div>

          {showCancelWarning && (
            <UploadCancelWarning
              isUploading={isUploading}
              onConfirmClose={handleForceClose}
              onCancelClose={() => setShowCancelWarning(false)}
            />
          )}

          <div
            data-lenis-prevent
            data-testid="upload-scroll-region"
            className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-6"
          >
            {!progress && (
              <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {liveMessage}
              </div>
            )}

            {result && !isUploading && (
              <div className="mb-5">
                <UploadResultContent result={result} />
              </div>
            )}

            {!result && resizableJobs.length > 0 && (
              <div className="mb-5 flex flex-col gap-3 rounded-2xl bg-warning/10 p-4 sm:flex-row sm:items-center">
                <TriangleAlert className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
                <p className="min-w-0 flex-1 text-sm font-semibold leading-6 text-text">
                  {validUploadCount === 0
                    ? t('All selected files exceed the maximum size. Resize the images below or remove them.')
                    : (resizableJobs.length === 1 ? t('{count} oversized image can be compressed to ≤ {maxUploadFileSizeMb} MB before upload.', { count: resizableJobs.length, maxUploadFileSizeMb: MAX_UPLOAD_FILE_SIZE_MB }) : t('{count} oversized images can be compressed to ≤ {maxUploadFileSizeMb} MB before upload.', { count: resizableJobs.length, maxUploadFileSizeMb: MAX_UPLOAD_FILE_SIZE_MB }))}
                </p>
                <button
                  type="button"
                  onClick={() => void handleResizeAll()}
                  disabled={isResizingAll || isUploading}
                  className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-warning/15 px-4 text-xs font-bold text-amber-800 transition-colors hover:bg-warning/25 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-warning dark:text-amber-200 disabled:cursor-not-allowed disabled:opacity-45"
                  aria-label={t('Resize all oversized images')}
                >
                  {isResizingAll ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Shrink className="h-4 w-4" aria-hidden="true" />
                  )}
                  {t('Resize all')}
                </button>
              </div>
            )}

            <div
              className="mb-4 flex flex-wrap items-center justify-between gap-3"
              aria-label={t('Upload queue filters')}
            >
              <div className="flex flex-wrap gap-2">
                {(['all', 'failed'] as const).map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={queueFilter === filter}
                    onClick={() => setQueueFilter(filter)}
                    className="inline-flex min-h-11 items-center rounded-xl border border-border px-4 text-sm font-bold text-muted transition-colors hover:text-text aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-accent"
                  >
                    {filter === 'all'
                      ? t('All files ({length})', { length: jobs.length })
                      : t('Failed uploads ({length})', { length: failedJobs.length })}
                  </button>
                ))}
              </div>
              {result && retryableCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRetryFailed()}
                  disabled={retryDisabled}
                  className="inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-bold text-white hover:bg-accent/90 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-accent disabled:opacity-45"
                >
                  {t('Retry all failed ({count})', { count: retryableCount })}
                </button>
              )}
            </div>
            {queueFilter === 'failed' && visibleJobs.length === 0 && (
              <p role="status" className="py-8 text-center text-sm font-semibold text-muted">
                {t('No failed uploads.')}
              </p>
            )}
            <UploadQueueList
              locale={locale}
              jobs={visibleJobs}
              jobIds={queueFilter === 'all' ? jobIds : undefined}
              reorderDisabled={
                Boolean(session?.recovered) ||
                isUploading ||
                isResizingAll ||
                resizingJobId !== null ||
                Boolean(result) ||
                queueFilter !== 'all'
              }
              actionsDisabled={
                isUploading || isResizingAll || resizingJobId !== null || Boolean(result)
                || Boolean(session?.recovered)
              }
              retryDisabled={retryDisabled}
              resizingJobId={resizingJobId}
              onReorder={handleReorderJobs}
              onRetry={handleRetryFile}
              onRemove={handleRemoveJob}
              onResize={handleResize}
            />
          </div>

          {(isDragOver || isScanningDrop) && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-surface/95 px-6 text-center text-accent dark:bg-surface-foreground/95"
            >
              {isScanningDrop ? (
                <LoaderCircle className="mb-3 h-8 w-8 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="mb-3 h-8 w-8" aria-hidden="true" />
              )}
              <p className="text-base font-bold">
                {isScanningDrop ? t('Scanning folder') : t('Drop to add files')}
              </p>
              <p className="mt-1 max-w-md text-sm font-medium text-muted">
                {isScanningDrop
                  ? t('Collecting photos and videos from the folder.')
                  : t('They will join the current queue without changing its order.')}
              </p>
            </div>
          )}

          <div className="flex flex-col gap-3 border-t border-border/45 bg-surface px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7 dark:bg-surface-foreground">
            <p className="text-sm font-semibold text-muted">
              {result
                ? result.failed_uploads > 0
                  ? t('Retry failed files from their row, then finish.')
                  : t('All files transferred successfully.')
                : isUploading
                  ? (offline ? t('Offline — resumes when connected') : manualPaused ? t('Upload paused') : t('Uploading'))
                  : hasValidFiles
                    ? t('{validUploadCount} ready to upload', { validUploadCount })
                  : t('Fix or remove files with errors to continue.')}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isUploading && <button type="button" onClick={() => setPaused(!manualPaused)} className="inline-flex min-h-11 items-center rounded-xl border border-border px-4 text-sm font-bold focus-visible:ring-[3px] focus-visible:ring-accent">{manualPaused ? t('Resume upload') : t('Pause upload')}</button>}
              {!result && (
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={Boolean(isUploading && !onMinimize)}
                  className="inline-flex h-11 items-center rounded-xl px-5 text-sm font-bold text-muted transition-colors hover:bg-surface-1 hover:text-text focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent disabled:opacity-45 dark:hover:bg-surface-dark-1"
                >
                  {t('Cancel')}
                </button>
              )}
              {result ? (
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isUploading}
                  className="inline-flex h-11 items-center rounded-xl bg-accent px-6 text-sm font-bold text-white transition-colors hover:bg-accent/90 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-45"
                >
                  {t('Done')}
                </button>
              ) : (
                <button
                  ref={uploadButtonRef}
                  type="button"
                  onClick={() => void handleUpload()}
                  disabled={
                    !hasValidFiles || isUploading || isResizingAll || resizingJobId !== null
                  }
                  className="inline-flex h-11 min-w-32 items-center justify-center gap-2 rounded-xl bg-text px-6 text-sm font-bold text-surface transition-colors hover:bg-text/90 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {isUploading ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Upload className="h-4 w-4" aria-hidden="true" />
                  )}
                  {isUploading ? t('Uploading') : session?.recovered ? t('Resume upload') : t('Upload')}
                </button>
              )}
            </div>
          </div>
        </AppDialog>
      </>
    );
  },
);

UploadConfirmModal.displayName = 'UploadConfirmModal';
