import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { photoService } from '../services/photoService';
import { getMaxUploadSizeBytes } from '../constants/upload';
import { getSafeNameAndExtension } from '../lib/filenameUtils';
import { getUploadFileKey, getUploadValidationError } from '../features/upload/intake';
import type {
  PhotoUploadProgress,
  PhotoUploadResponse,
  UploadPreparedFile,
  UploadRenameWarning,
  PhotoUploadResult,
  UploadJob,
} from '../types';
import { t } from '../i18n';
import { createUploadPauseGate } from '../features/upload/pauseGate';
import { metadataFor, type UploadFileMetadata } from '../features/upload/sessionMetadata';
import { newUuid } from '../lib/uuid';
import type { UploadControl } from '../types';

export type UploadProgress = PhotoUploadProgress;
const EMPTY_FILENAMES: string[] = [];

interface UploadJobState {
  status: UploadJob['status'];
  progress: number;
  error?: string;
  feedback?: UploadJob['feedback'];
  retryable?: boolean;
}

function createJobResolver(baseJobs: UploadJob[]) {
  const cache = new WeakMap<UploadJobState, UploadJob>();
  return (states: Record<string, UploadJobState>) =>
    baseJobs.map((job) => {
      const state = states[job.id];
      if (!state) return job;
      let updated = cache.get(state);
      if (!updated) {
        updated = {
          ...job,
          ...state,
          error: state.error ?? job.error,
          retryable: job.error ? false : state.retryable,
        };
        cache.set(state, updated);
      }
      return updated;
    });
}

const mergeUploadResults = (
  previous: PhotoUploadResponse | null,
  incoming: PhotoUploadResponse,
): PhotoUploadResponse => {
  if (!previous) return incoming;

  const merged = [...previous.results];
  incoming.results.forEach((incomingItem) => {
    const incomingName = incomingItem.original_filename || incomingItem.filename;
    const index = merged.findIndex(
      (item) => (item.original_filename || item.filename) === incomingName,
    );
    if (index >= 0) merged[index] = incomingItem;
    else merged.push(incomingItem);
  });

  return {
    results: merged,
    total_files: merged.length,
    successful_uploads: merged.filter((item) => item.success).length,
    failed_uploads: merged.filter((item) => !item.success).length,
  };
};

export interface UploadSessionOptions {
  recovered?: UploadPreparedFile[];
  initialize: (files: UploadFileMetadata[]) => Promise<boolean | void>;
  checkpoint: (rows: ReadonlyMap<number, UploadFileMetadata>) => Promise<void>;
  onStarted?: () => void;
  onSettled?: () => void;
  onAccepted?: () => void;
}

export const usePhotoUpload = (
  galleryId: string,
  files: File[],
  existingFilenames: string[] = EMPTY_FILENAMES,
  onFilesChange?: (files: File[]) => void,
  session?: UploadSessionOptions,
) => {
  const [gate] = useState(createUploadPauseGate);
  const [manualPaused, setManualPaused] = useState(false);
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const setPaused = useCallback((paused: boolean) => {
    gate.setManual(paused);
    setManualPaused(paused);
  }, [gate]);
  useEffect(() => {
    const update = () => {
      gate.setOffline(!navigator.onLine);
      setOffline(!navigator.onLine);
    };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [gate]);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [result, setResult] = useState<PhotoUploadResponse | null>(null);
  const [jobStateById, setJobStateById] = useState<Record<string, UploadJobState>>({});
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeUploadPromiseRef = useRef<Promise<PhotoUploadResponse | null> | null>(null);
  const failedFilesRef = useRef<UploadPreparedFile[]>([]);
  const sessionResultRef = useRef<PhotoUploadResponse | null>(null);
  const nextRunGenerationRef = useRef(0);
  const activeRunGenerationRef = useRef<number | null>(null);
  const retryTasksRef = useRef(
    new Map<
      string,
      { controller: AbortController; promise: Promise<PhotoUploadResponse | null> }
    >(),
  );
  const retryPoolRef = useRef<{ active: number; waiting: (() => void)[] }>({
    active: 0,
    waiting: [],
  });
  const retryJobStateSnapshotRef = useRef<Record<string, UploadJobState> | null>(null);
  useEffect(() => () => {
    activeRunGenerationRef.current = null;
    abortControllerRef.current?.abort();
    retryTasksRef.current.forEach((task) => task.controller.abort());
  }, []);

  const recovered = session?.recovered;
  const { preparedFiles, renameWarnings } = useMemo(() => {
    if (recovered) return { preparedFiles: recovered, renameWarnings: [] };
    const occupied = new Set(existingFilenames);
    const nextSuffix = new Map<string, number>();
    const planned: UploadPreparedFile[] = [];
    const warnings: UploadRenameWarning[] = [];

    for (const file of files) {
      const { stem, ext } = getSafeNameAndExtension(file.name);
      let uniqueName = `${stem}${ext}`;
      let counter = nextSuffix.get(uniqueName) ?? 1;

      while (occupied.has(uniqueName)) {
        uniqueName = `${stem} (${counter})${ext}`;
        counter += 1;
      }
      nextSuffix.set(`${stem}${ext}`, counter);

      occupied.add(uniqueName);
      if (uniqueName !== file.name) {
        warnings.push({ original: file.name, unique: uniqueName });
      }
      planned.push({ file, filename: uniqueName });
    }

    return { preparedFiles: planned, renameWarnings: warnings };
  }, [files, existingFilenames, recovered]);

  const checkpoints = useRef(new Map<string, { index: number; row: UploadFileMetadata }>());
  const initialize = useCallback(() => {
    if (!session) return;
    const rows = preparedFiles.map(metadataFor);
    checkpoints.current = new Map(rows.map((row, index) => [row.filename, { index, row }]));
    return session.initialize(rows);
  }, [session, preparedFiles]);
  const preparedByFilename = useMemo(
    () => new Map(preparedFiles.map((item) => [item.filename, item])),
    [preparedFiles],
  );
  const persistPrepared = useCallback((items: readonly UploadPreparedFile[]) => {
    if (!session) return;
    const changes = new Map<number, UploadFileMetadata>();
    for (const item of items) {
      const checkpoint = checkpoints.current.get(item.filename);
      if (!checkpoint) continue;
      const next = metadataFor(item);
      const previous = checkpoint.row;
      if (previous.client_upload_id === next.client_upload_id && previous.photo_id === next.photo_id && previous.transferred === next.transferred && previous.accepted === next.accepted && previous.presignPending === next.presignPending && previous.upload_id === next.upload_id && previous.upload_mode === next.upload_mode && previous.parts_etags?.length === next.parts_etags?.length && previous.parts_etags?.every((part, index) => part.ETag === next.parts_etags![index].ETag && part.PartNumber === next.parts_etags![index].PartNumber) !== false) continue;
      checkpoint.row = next;
      changes.set(checkpoint.index, next);
    }
    return session.checkpoint(changes);
  }, [session]);
  const createControl = useCallback((): UploadControl => {
    if (!session) return gate.control;
    session.onStarted?.();
    return { ...gate.control, onCheckpoint: persistPrepared, onAccepted: session.onAccepted, onSettled: session.onSettled };
  }, [gate, session, persistPrepared]);
  const retryMetrics = useRef(new Map<string, UploadProgress>());

  const preparedById = useMemo(
    () => new Map(preparedFiles.map((item) => [getUploadFileKey(item.file), item])),
    [preparedFiles],
  );
  const jobIdByFilename = useMemo(
    () => new Map(preparedFiles.map((item) => [item.filename, getUploadFileKey(item.file)])),
    [preparedFiles],
  );

  const { totalSize, hasLargeFiles, validUploadCount, hasValidFiles, hasInvalidTypes } =
    useMemo(() => {
      const totalSize = files.reduce((sum, file) => sum + file.size, 0);
      const hasLargeFiles = files.some((file) => file.size > getMaxUploadSizeBytes(file));
      const validFiles = files.filter((file) => getUploadValidationError(file) === null);
      return {
        totalSize,
        hasLargeFiles,
        validUploadCount: validFiles.length,
        hasValidFiles: validFiles.length > 0,
        hasInvalidTypes: files.some((file) =>
          getUploadValidationError(file)?.startsWith(t('Unsupported format')),
        ),
      };
    }, [files]);

  const baseJobs = useMemo<UploadJob[]>(
    () =>
      preparedFiles.map((item) => {
        const id = getUploadFileKey(item.file);
        const validationError = getUploadValidationError(item.file);
        const renameWarning = item.filename !== item.file.name ? item.filename : undefined;
        return {
          id,
          file: item.file,
          filename: item.filename,
          status: item.accepted ? 'success' : item.transferred ? 'confirming' : validationError ? 'failed' : 'queued',
          progress: item.accepted || item.transferred ? 100 : 0,
          error: validationError ?? undefined,
          retryable: validationError ? false : undefined,
          renameWarning,
        };
      }),
    [preparedFiles],
  );

  // Metadata/validation is independent of network progress. Cache each derived
  // job by its state identity so memoized cards see changes only to their file.
  const resolveJobs = useMemo(() => createJobResolver(baseJobs), [baseJobs]);
  const jobIds = useMemo(() => baseJobs.map((job) => job.id), [baseJobs]);
  const jobs = useMemo(() => resolveJobs(jobStateById), [resolveJobs, jobStateById]);

  const syncFailedFiles = useCallback(
    (uploadResult: PhotoUploadResponse) => {
      failedFilesRef.current = uploadResult.results
        .filter((item) => !item.success && item.retryable !== false)
        .map((item) => preparedByFilename.get(item.original_filename || item.filename))
        .filter((item): item is UploadPreparedFile => item !== undefined);
    },
    [preparedByFilename],
  );

  const applyProgress = useCallback(
    (nextProgress: PhotoUploadProgress, runGeneration: number, merge = false) => {
      if (activeRunGenerationRef.current !== runGeneration) return;
      if (merge) retryMetrics.current.set(nextProgress.currentFile, nextProgress);
      const metrics = merge ? new Map(retryMetrics.current) : undefined;
      setProgress((current) => {
        if (!merge) return nextProgress;
        const files = { ...current?.files, ...nextProgress.files };
        // Include settled files from the session as well as all scheduled retries.
        const settledByFilename = new Map(
          sessionResultRef.current?.results.map((entry) => [
            entry.original_filename || entry.filename,
            entry,
          ]),
        );
        preparedFiles.forEach((item) => {
          if (files[item.filename]) return;
          const state = retryTasksRef.current.has(getUploadFileKey(item.file))
            ? { status: 'queued' as const, percentage: 0 }
            : settledByFilename.get(item.filename);
          files[item.filename] =
            state && 'success' in state
              ? {
                  status: state.success ? 'success' : 'failed',
                  percentage: state.success ? 100 : 0,
                }
              : (state ?? { status: 'queued', percentage: 0 });
        });
        const total = preparedFiles.reduce((sum, item) => sum + item.file.size, 0);
        const loaded = preparedFiles.reduce(
          (sum, item) => sum + (item.file.size * (files[item.filename]?.percentage ?? 0)) / 100,
          0,
        );
        let remainingBytes = 0;
        let bytesPerSecond = 0;
        for (const item of preparedFiles) {
          const state = files[item.filename];
          if (state.status !== 'queued' && state.status !== 'uploading') continue;
          const sample = metrics?.get(item.filename);
          remainingBytes += sample?.remainingBytes ?? item.file.size * (1 - state.percentage / 100);
          bytesPerSecond += sample?.bytesPerSecond ?? 0;
        }
        return {
          ...nextProgress,
          rateLimit: [...metrics!.values()].find((sample) => sample.rateLimit)?.rateLimit,
          remainingBytes, bytesPerSecond,
          etaSeconds: remainingBytes && bytesPerSecond ? Math.ceil(remainingBytes / bytesPerSecond) : undefined,
          files,
          total,
          loaded,
          percentage: total ? Math.round((loaded / total) * 100) : 0,
          successCount: Object.values(files).filter((file) => file.status === 'success').length,
          failedCount: Object.values(files).filter((file) => file.status === 'failed').length,
          transferredFiles: preparedFiles.filter((item) => item.transferred || item.accepted || files[item.filename]?.status === 'success' || files[item.filename]?.status === 'confirming').length,
          confirmedFiles: Object.values(files).filter((file) => file.status === 'success').length,
        };
      });
      setJobStateById((current) => {
        let next = current;
        const changedFilenames = nextProgress.changedFilenames ?? Object.keys(nextProgress.files);
        for (const filename of changedFilenames) {
          if (!Object.hasOwn(nextProgress.files, filename)) continue;
          const fileProgress = nextProgress.files[filename];
          const id = jobIdByFilename.get(filename);
          if (!id) continue;
          const previous = current[id];
          if (
            !previous &&
            fileProgress.status === 'queued' &&
            fileProgress.percentage === 0 &&
            !fileProgress.error
          )
            continue;
          const retryable = fileProgress.status === 'failed' ? true : undefined;
          if (
            previous?.status === fileProgress.status &&
            previous.progress === fileProgress.percentage &&
            previous.error === fileProgress.error &&
            previous.feedback === fileProgress.feedback &&
            previous.retryable === retryable
          )
            continue;
          if (next === current) next = { ...current };
          next[id] = {
            status: fileProgress.status,
            progress: fileProgress.percentage,
            error: fileProgress.error,
            feedback: fileProgress.feedback,
            retryable,
          };
        }
        return next;
      });
    },
    [jobIdByFilename, preparedFiles],
  );

  const applyResult = useCallback(
    (uploadResult: PhotoUploadResponse, runGeneration: number, updatedFilename?: string) => {
      if (activeRunGenerationRef.current !== runGeneration) return;
      setJobStateById((current) => {
        const next = { ...current };
        uploadResult.results.forEach((item) => {
          const prepared = preparedByFilename.get(item.original_filename || item.filename);
          if (!prepared) return;
          if (updatedFilename && prepared.filename !== updatedFilename) return;
          next[getUploadFileKey(prepared.file)] = {
            status: item.success ? 'success' : 'failed',
            progress: item.success ? 100 : 0,
            error: item.error,
            feedback: item.feedback,
            retryable: item.retryable,
          };
        });
        return next;
      });
      sessionResultRef.current = uploadResult;
      setResult(uploadResult);
      syncFailedFiles(uploadResult);
      return persistPrepared(updatedFilename ? [preparedByFilename.get(updatedFilename)!] : preparedFiles);
    },
    [preparedByFilename, preparedFiles, syncFailedFiles, persistPrepared],
  );

  const handleRemoveFile = useCallback(
    (fileIndex: number) => {
      onFilesChange?.(files.filter((_, index) => index !== fileIndex));
    },
    [files, onFilesChange],
  );

  const clearRetryBookkeeping = useCallback((jobId: string, filename: string) => {
    failedFilesRef.current = failedFilesRef.current.filter(
      (item) => getUploadFileKey(item.file) !== jobId,
    );
    const currentResult = sessionResultRef.current;
    if (!currentResult) return;

    const results = currentResult.results.filter(
      (item) => (item.original_filename || item.filename) !== filename,
    );
    const nextResult: PhotoUploadResponse = {
      results,
      total_files: results.length,
      successful_uploads: results.filter((item) => item.success).length,
      failed_uploads: results.filter((item) => !item.success).length,
    };
    sessionResultRef.current = nextResult;
    setResult(nextResult);
  }, []);

  const handleRemoveJob = useCallback(
    (jobId: string) => {
      const filename = preparedById.get(jobId)?.filename;
      if (!filename) return;
      onFilesChange?.(files.filter((file) => getUploadFileKey(file) !== jobId));
      clearRetryBookkeeping(jobId, filename);
      setJobStateById((current) => {
        const next = { ...current };
        delete next[jobId];
        return next;
      });
    },
    [clearRetryBookkeeping, files, onFilesChange, preparedById],
  );

  const handleReorderJobs = useCallback(
    (orderedJobs: UploadJob[]) => {
      onFilesChange?.(orderedJobs.map((job) => job.file));
    },
    [onFilesChange],
  );

  const handleReplaceFile = useCallback(
    (index: number, newFile: File) => {
      onFilesChange?.([...files.slice(0, index), newFile, ...files.slice(index + 1)]);
    },
    [files, onFilesChange],
  );

  const handleReplaceJob = useCallback(
    (jobId: string, newFile: File) => {
      const index = files.findIndex((file) => getUploadFileKey(file) === jobId);
      if (index < 0) return;
      const filename = preparedById.get(jobId)?.filename;
      if (!filename) return;
      handleReplaceFile(index, newFile);
      clearRetryBookkeeping(jobId, filename);
      setJobStateById((current) => {
        const next = { ...current };
        delete next[jobId];
        return next;
      });
    },
    [clearRetryBookkeeping, files, handleReplaceFile, preparedById],
  );

  const handleUpload = useCallback(async () => {
    if (!hasValidFiles || isUploading || activeUploadPromiseRef.current) return;
    retryJobStateSnapshotRef.current = null;
    setIsUploading(true);
    setProgress(null);
    setResult(null);
    sessionResultRef.current = null;
    failedFilesRef.current = [];
    // Queued/validation states already live in baseJobs. Keep the changing
    // progress table sparse instead of copying thousands of idle entries.
    setJobStateById({});

    const runGeneration = ++nextRunGenerationRef.current;
    activeRunGenerationRef.current = runGeneration;
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    const uploadPromise = (async () => {
      for (const item of preparedFiles) item.client_upload_id ??= newUuid();
      const initialized = session ? await initialize() : undefined;
      if (initialized === false || abortController.signal.aborted) return null;
      return photoService.uploadPhotosPresigned(
        galleryId, preparedFiles, (nextProgress) => applyProgress(nextProgress, runGeneration),
        abortController.signal, createControl(),
      );
    })();
    activeUploadPromiseRef.current = uploadPromise;
    try {
      const uploadResult = await uploadPromise;
      if (uploadResult) await applyResult(uploadResult, runGeneration);
    } catch {
      if (!abortController.signal.aborted) {
        const failedResult: PhotoUploadResponse = {
          results: preparedFiles.map((item): PhotoUploadResult => ({
            filename: item.filename,
            original_filename: item.filename,
            success: false,
            error: t('Upload failed. Check your connection and retry this file.'),
          })),
          total_files: preparedFiles.length,
          successful_uploads: 0,
          failed_uploads: preparedFiles.length,
        };
        await applyResult(failedResult, runGeneration);
      }
    } finally {
      if (activeUploadPromiseRef.current === uploadPromise) {
        activeUploadPromiseRef.current = null;
      }
      if (activeRunGenerationRef.current === runGeneration) {
        activeRunGenerationRef.current = null;
        setIsUploading(false);
        setProgress(null);
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
        }
      }
    }
  }, [applyProgress, applyResult, galleryId, hasValidFiles, isUploading, preparedFiles, createControl, initialize, session]);

  const retryPreparedFiles = useCallback(
    async (items: UploadPreparedFile[]) => {
      // Initial uploads own their pool; retries share four slots and can be added at any time.
      if (activeUploadPromiseRef.current) return;
      const failedIds = new Set(failedFilesRef.current.map((item) => getUploadFileKey(item.file)));
      const eligible = items.filter((item) => {
        const id = getUploadFileKey(item.file);
        return !retryTasksRef.current.has(id) && failedIds.has(id);
      });
      if (eligible.length === 0) return;
      if (retryTasksRef.current.size === 0) {
        activeRunGenerationRef.current = ++nextRunGenerationRef.current;
        retryJobStateSnapshotRef.current = {};
        retryMetrics.current.clear();
        setProgress(null);
      }
      const runGeneration = activeRunGenerationRef.current!;
      setIsUploading(true);
      const promises = eligible.map((item) => {
        const id = getUploadFileKey(item.file);
        retryMetrics.current.delete(item.filename);
        retryJobStateSnapshotRef.current![id] = jobStateById[id];
        setJobStateById((current) => ({
          ...current,
          [id]: { status: 'queued', progress: 0 },
        }));
        const controller = new AbortController();
        const pool = retryPoolRef.current;
        const ready = new Promise<void>((resolve) => {
          if (pool.active < 4) {
            pool.active += 1;
            resolve();
          } else pool.waiting.push(resolve);
        });
        setProgress((current) =>
          current
            ? {
                ...current,
                files: { ...current.files, [item.filename]: { status: 'queued', percentage: 0 } },
              }
            : current,
        );
        const promise = ready.then(async () => {
          if (controller.signal.aborted) return null;
          setJobStateById((current) => ({
            ...current,
            [id]: { status: 'uploading', progress: 0 },
          }));
          let retryResult: PhotoUploadResponse;
          try {
            retryResult = await photoService.retryFailedUploads(
              galleryId,
              [item],
              (nextProgress) => applyProgress(nextProgress, runGeneration, true),
              controller.signal,
              createControl(),
            );
          } catch {
            retryResult = {
              results: [
                {
                  filename: item.filename,
                  original_filename: item.filename,
                  success: false,
                  error: t('Retry failed. Check your connection and try again.'),
                },
              ],
              total_files: 1,
              successful_uploads: 0,
              failed_uploads: 1,
            };
          }
          if (activeRunGenerationRef.current === runGeneration) {
            const outcome = retryResult.results[0];
            if (outcome) {
              const sample = retryMetrics.current.get(item.filename);
              if (sample && ['queued', 'uploading', 'confirming'].includes(sample.files[item.filename]?.status)) {
                applyProgress({
                  ...sample,
                  changedFilenames: [item.filename],
                  rateLimit: undefined,
                  files: { [item.filename]: { status: outcome.success ? 'success' : 'failed', percentage: outcome.success ? 100 : 0, error: outcome.error, feedback: outcome.feedback } },
                }, runGeneration, true);
              }
            }
            await applyResult(
              mergeUploadResults(sessionResultRef.current, retryResult),
              runGeneration,
              item.filename,
            );
          }
          return retryResult;
        });
        const task = { controller, promise };
        retryTasksRef.current.set(id, task);
        return promise.finally(() => {
          const next = pool.waiting.shift();
          if (next) next();
          else pool.active -= 1;
          if (retryTasksRef.current.get(id) !== task) return;
          retryTasksRef.current.delete(id);
          if (retryJobStateSnapshotRef.current) delete retryJobStateSnapshotRef.current[id];
          if (
            retryTasksRef.current.size === 0 &&
            activeRunGenerationRef.current === runGeneration
          ) {
            activeRunGenerationRef.current = null;
            retryJobStateSnapshotRef.current = null;
            setIsUploading(false);
            setProgress(null);
          }
        });
      });
      await Promise.all(promises);
    },
    [applyProgress, applyResult, galleryId, jobStateById, createControl],
  );

  const handleRetryFile = useCallback(
    async (jobId: string) => {
      const prepared = preparedById.get(jobId);
      if (!prepared || getUploadValidationError(prepared.file)) return;
      await retryPreparedFiles([prepared]);
    },
    [preparedById, retryPreparedFiles],
  );

  const handleRetryFailed = useCallback(async () => {
    await retryPreparedFiles(failedFilesRef.current);
  }, [retryPreparedFiles]);

  const cancelUpload = useCallback(async (): Promise<PhotoUploadResponse | null> => {
    const retryJobStateSnapshot = retryJobStateSnapshotRef.current;
    const activeUploadPromise = activeUploadPromiseRef.current;
    const retryTasks = [...retryTasksRef.current.values()];
    const previousResult = sessionResultRef.current;
    retryTasks.forEach((task) => task.controller.abort());
    retryTasksRef.current.clear();
    retryPoolRef.current = { active: 0, waiting: [] };
    retryJobStateSnapshotRef.current = null;
    activeRunGenerationRef.current = null;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setJobStateById((current) =>
      Object.fromEntries(
        Object.entries(current).map(([id, state]) => [
          id,
          state.status === 'uploading' || state.status === 'confirming' || retryJobStateSnapshot?.[id]
            ? (retryJobStateSnapshot?.[id] ?? {
                ...state,
                status: 'queued',
                progress: 0,
                error: undefined,
                feedback: undefined,
                retryable: undefined,
              })
            : state,
        ]),
      ),
    );
    setProgress(null);
    setResult(null);
    setIsUploading(false);

    if (!activeUploadPromise) {
      const partials = await Promise.all(retryTasks.map((task) => task.promise));
      const partial = partials.reduce<PhotoUploadResponse | null>(
        (merged, incoming) => (incoming ? mergeUploadResults(merged, incoming) : merged),
        previousResult,
      );
      return partial && partial.successful_uploads > 0 ? partial : null;
    }

    try {
      const partialResult = await activeUploadPromise;
      return partialResult && partialResult.successful_uploads > 0 ? partialResult : null;
    } catch {
      return null;
    } finally {
      if (activeUploadPromiseRef.current === activeUploadPromise) {
        activeUploadPromiseRef.current = null;
      }
    }
  }, []);

  return {
    isUploading,
    manualPaused,
    offline,
    setPaused,
    progress,
    result,
    setResult,
    jobs,
    jobIds,
    totalSize,
    hasLargeFiles,
    validUploadCount,
    hasValidFiles,
    hasInvalidTypes,
    renameWarnings,
    handleRemoveFile,
    handleRemoveJob,
    handleReorderJobs,
    handleReplaceFile,
    handleReplaceJob,
    handleUpload,
    handleRetryFile,
    handleRetryFailed,
    cancelUpload,
    failedFilesRef,
  };
};
