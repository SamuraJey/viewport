import { MAX_CONCURRENT_FILE_UPLOADS, VIDEO_PART_SIZE, getUploadContentType, isVideoUploadFile } from '../constants/upload';
import { ApiError, apiErrorFeedback } from '../lib/errorHandling';
import type { ErrorFeedback } from '../lib/errorHandling';
import { newUuid } from '../lib/uuid';
import type {
  BatchPresignedUploadsRequest,
  PhotoUploadProgress, PhotoUploadResponse, PhotoUploadResult, UploadControl, UploadFileProgress, UploadPreparedFile,
} from '../types';
import { completeMultipartUpload, resumeMultipartUpload, settleMultipartDiscard, uploadMultipartToS3 } from './uploadMultipart';
import {
  isTransientUploadStatus, PutError, putImage, uploadCancelled, uploadStatus,
  waitForUploadOnline, waitForUploadResume, waitForUploadRetry,
} from './uploadRequests';
import { confirmUploadDecisions, MAX_CONFIRM_ITEMS, UNVERIFIED_CONFIRMATION } from './uploadConfirmation';
import { uploadTransportService } from './uploadTransportService';
import type { UploadPresignItem } from './uploadTransportService';

const BUFFER_LIMIT = 50;
const REFILL_FLOOR = 12;
const URL_TTL_MS = 15 * 60_000;
const URL_MIN_SAFETY_MS = 1000;
const URL_SAFETY_MS = 15_000;
const LEASE_RENEW_MS = 10 * 60_000;
const CONFIRM_SIZE = 10;
const CONFIRM_INTERVAL_MS = 2_000;
const CONFIRM_BACKLOG_LIMIT = MAX_CONFIRM_ITEMS;
const STALE_INTENT = 'Upload intent is no longer available';
const QUOTA_EXCEEDED = 'quota_exceeded';

type Item = UploadPresignItem;
type Job = { file: UploadPreparedFile; bytes: number; networkBytes?: number; result?: PhotoUploadResult; staleRetried?: boolean; replayable?: boolean; keepReservation?: boolean; completionCheckpoint?: Promise<void> };
type Confirmation = { job: Job; id: string; success: boolean };
const DEFAULT_TRANSFER_MS = 500;
type Refresh = { job: Job; apply: (item: Item) => void; reject: (error: unknown) => void; signal?: AbortSignal; lease: boolean };

export const resetUploadIntent = (file: UploadPreparedFile) => {
  file.client_upload_id = undefined;
  file.presignPending = undefined;
  file.photo_id = undefined;
  file.transferred = undefined;
  file.accepted = undefined;
  file.presigned_data = undefined;
  file.presigned_expires_at = undefined;
  file.presigned_urls = undefined;
  file.upload_mode = undefined;
  file.upload_id = undefined;
  file.part_size = undefined;
  file.expected_total_size = undefined;
  file.parts_etags = undefined;
};

const failureMessage = (error: unknown, fallback: string) =>
  uploadStatus(error) === 507 ? QUOTA_EXCEEDED : error instanceof Error ? error.message : fallback;

const hasFreshUrl = (file: UploadPreparedFile) => !!file.photo_id &&
  (file.upload_mode === 'multipart' ? !!file.presigned_urls?.length : !!file.presigned_data) &&
  (file.presigned_expires_at ?? 0) > Date.now() + URL_MIN_SAFETY_MS;

export const uploadOwnerPhotos = async (
  galleryId: string,
  files: UploadPreparedFile[],
  validate: (file: File) => string | null,
  onProgress?: (progress: PhotoUploadProgress) => void,
  signal?: AbortSignal,
  control?: UploadControl,
): Promise<PhotoUploadResponse> => {
  const jobs: Job[] = files.map((file) => ({ file, bytes: 0, replayable: !!(file.photo_id || file.presignPending) }));
  const total = files.reduce((sum, file) => sum + file.file.size, 0);
  let remainingBytes = total;
  const checkpoint = (file: UploadPreparedFile) => control?.onCheckpoint?.([file]);
  const checkpointForCompletion = (job: Job) => job.completionCheckpoint ??= Promise.resolve(checkpoint(job.file));
  let transferredBytes = 0;
  let multipartControls = 0;
  let networkTransfers = 0;
  let networkStarted = 0;
  let networkMs = 0;
  const trackNetwork = (delta: 1 | -1) => {
    if (delta === 1 && networkTransfers === 0) networkStarted = Date.now();
    networkTransfers += delta;
    if (delta === -1 && networkTransfers === 0) networkMs += Date.now() - networkStarted;
  };
  let loaded = 0;
  let transferredFiles = 0;
  let confirmedFiles = 0;
  let failedFiles = 0;
  let stopped = false;
  let snapshot: PhotoUploadProgress['files'] = onProgress ? Object.fromEntries(
    files.map(({ filename }) => [filename, { percentage: 0, status: 'queued' }]),
  ) : {};
  const changes = new Map<string, UploadFileProgress>();
  let currentFile = '';
  let lastEmit = -Infinity;
  let idleWorkerMs = 0;
  let idleSince: number | undefined;
  let idleSlots = 0;
  const rateLimits = new Map<symbol, ErrorFeedback>();
  let rateLimit: ErrorFeedback | undefined;
  let rateLimitChanged = false;

  const emit = (force = false) => {
    if (!onProgress || stopped || (!changes.size && !rateLimitChanged) || (!force && Date.now() - lastEmit < 100)) return;
    lastEmit = Date.now();
    const transferTime = networkMs + (networkTransfers ? lastEmit - networkStarted : 0);
    const bytesPerSecond = transferTime > 0 ? transferredBytes * 1000 / transferTime : 0;
    if (changes.size) snapshot = { ...snapshot, ...Object.fromEntries(changes) };
    const changedFilenames = [...changes.keys()];
    changes.clear();
    rateLimitChanged = false;
    onProgress({
      loaded, total, percentage: total ? Math.round(100 * loaded / total) : 0,
      currentFile, successCount: confirmedFiles, failedCount: failedFiles,
      files: snapshot, changedFilenames, transferredFiles, confirmedFiles,
      remainingBytes,
      rateLimit,
      bytesPerSecond,
      etaSeconds: remainingBytes === 0 ? 0 : bytesPerSecond ? Math.ceil(remainingBytes / bytesPerSecond) : undefined,
      idleWorkerMs: idleWorkerMs + (idleSince === undefined ? 0 : (lastEmit - idleSince) * idleSlots),
    });
  };
  const observeRateLimit = (error: ApiError) => {
    const id = Symbol();
    const update = () => {
      let next: ErrorFeedback | undefined;
      let longest = -1;
      for (const feedback of rateLimits.values()) {
        const wait = typeof feedback === 'string' ? 0 : (feedback.error.retryAfterSeconds ?? 0);
        if (wait > longest) { next = feedback; longest = wait; }
      }
      if (next === rateLimit) return;
      rateLimit = next;
      rateLimitChanged = true;
      emit(true);
    };
    rateLimits.set(id, apiErrorFeedback(error, 'Upload failed'));
    update();
    return () => { rateLimits.delete(id); update(); };
  };
  const report = (job: Job, status: UploadFileProgress['status'], error?: string, feedback?: ErrorFeedback) => {
    if (!onProgress || stopped) return;
    currentFile = job.file.filename;
    changes.set(currentFile, { status, percentage: job.file.file.size ? Math.round(100 * job.bytes / job.file.file.size) : 0, ...(error ? { error } : {}), ...(feedback ? { feedback } : {}) });
  };
  const setBytes = (job: Job, bytes: number, restored = false) => {
    // Count useful bytes once, even when the same body is retried.
    if (bytes <= job.bytes) return;
    loaded += bytes - job.bytes;
    remainingBytes -= bytes - job.bytes;
    if (!restored) {
      const delta = bytes - job.bytes;
      transferredBytes += delta;
      job.networkBytes = (job.networkBytes ?? 0) + delta;
    }
    job.bytes = bytes;
  };
  const transfer = (job: Job, restored = false) => {
    setBytes(job, job.file.file.size, restored);
    job.file.transferred = true;
    transferredFiles++;
    report(job, 'confirming');
  };
  const finish = (job: Job, error?: string, retryable?: boolean, feedback?: ErrorFeedback) => {
    if (error === undefined && !job.file.accepted) {
      job.file.accepted = true;
      job.file.transferred = true;
      checkpoint(job.file);
      control?.onAccepted?.(job.file);
    }
    if (job.result) return;
    const filename = job.file.filename;
    job.result = { filename, original_filename: filename, success: error === undefined, ...(error !== undefined ? { error } : {}), ...(retryable === undefined ? {} : { retryable }), ...(feedback ? { feedback } : {}) };
    if (error === undefined) {
      confirmedFiles++;
    } else {
      failedFiles++;
      remainingBytes -= job.file.file.size - job.bytes;
    }
    report(job, error === undefined ? 'success' : 'failed', error, feedback);
  };
  const failRequest = (job: Job, error: unknown, fallback: 'Failed to get presigned URL' | 'Upload failed') => {
    const detail = failureMessage(error, fallback);
    finish(job, detail, undefined, detail !== QUOTA_EXCEEDED && error instanceof ApiError ? apiErrorFeedback(error, fallback) : undefined);
  };

  let confirming: Promise<void> | undefined;
  let confirmTimer: number | undefined;
  let draining = false;
  const confirmations: Confirmation[] = [];
  let outstandingConfirmations = 0;
  let confirmationBlocked = false;
  const flushConfirm = () => {
    if (confirming || !confirmations.length) return;
    const cancelled = !!signal?.aborted;
    if (!draining && !cancelled && confirmations.length < CONFIRM_SIZE && confirmTimer !== undefined) return;
    window.clearTimeout(confirmTimer);
    confirmTimer = undefined;
    confirming = (async () => {
      await Promise.resolve(); // Publish the in-flight marker before user/API callbacks can cancel.
      // Timer/threshold batches remain small; end/cancel can drain in larger API-sized chunks.
      const pending = confirmations.splice(0, draining || cancelled ? MAX_CONFIRM_ITEMS : CONFIRM_SIZE);
      const submitted = pending.length;
      emit(true);
      const { pending: unresolved, failure } = await confirmUploadDecisions(galleryId, pending, ({ job, id, success }, reply) => {
        if (job.file.photo_id === id && !reply.success) {
          resetUploadIntent(job.file);
          checkpoint(job.file);
        }
        if (!success && job.result) report(job, 'failed', job.result.error, job.result.feedback);
        if (success) finish(job, reply.success ? undefined : reply.error || 'Upload confirmation rejected');
        else if (reply.success && job.file.photo_id === id) {
          if (!job.result) transfer(job, true);
          finish(job);
        }
        return true;
      }, { control, uploadSignal: signal, observeRateLimit });
      for (const { job, success } of unresolved) {
        if (success && !signal?.aborted) {
          confirmationBlocked = true;
          finish(job, UNVERIFIED_CONFIRMATION, undefined, failure && apiErrorFeedback(failure, 'Upload failed'));
        }
      }
      outstandingConfirmations -= submitted;
      emit(true);
    })().finally(() => {
      confirming = undefined;
      scheduleConfirm();
      pump();
    });
  };
  const scheduleConfirm = () => {
    if (confirmations.length >= CONFIRM_SIZE || draining || signal?.aborted) {
      window.clearTimeout(confirmTimer);
      confirmTimer = undefined;
      flushConfirm();
    } else if (confirmations.length && confirmTimer === undefined) {
      confirmTimer = window.setTimeout(() => {
        confirmTimer = undefined;
        flushConfirm();
      }, CONFIRM_INTERVAL_MS);
    }
  };
  const queueConfirm = (job: Job, success: boolean) => {
    outstandingConfirmations++;
    confirmations.push({ job, id: job.file.photo_id!, success });
    scheduleConfirm();
  };

  const releasing = new Set<string>();
  let detached = 0;
  const cleanup = (job: Job) => {
    const file = job.file;
    const id = file.photo_id;
    if (!id || file.accepted || releasing.has(id) || (file.transferred && file.upload_mode !== 'multipart')) return;
    releasing.add(id);
    if (file.upload_mode === 'multipart' && file.upload_id) {
      const uploadId = file.upload_id;
      detached++;
      const settlement = file.transferred
        ? Promise.resolve().then(() => checkpointForCompletion(job)).then(() => settleMultipartDiscard(galleryId, id, uploadId, file.parts_etags?.length ? file.parts_etags : null))
        : settleMultipartDiscard(galleryId, id, uploadId, undefined, undefined, false);
      void settlement.then((outcome) => {
        if (file.photo_id !== id) return;
        if (outcome === 'accepted') finish(job);
        else {
          resetUploadIntent(file);
          checkpoint(file);
        }
      }, () => undefined).finally(() => {
        detached--;
        checkDone();
      });
      return;
    }
    queueConfirm(job, false);
  };
  const applyPresign = (job: Job, item: Item) => {
    const { file } = job;
    if (file.presignPending && !item.success && !job.replayable) {
      file.presignPending = undefined;
      checkpoint(file);
    }
    if (!item.success) {
      if (item.error === STALE_INTENT) {
        resetUploadIntent(file);
        job.replayable = false;
        checkpoint(file);
        if (!job.staleRetried && !signal?.aborted && !quotaBlocked) {
          job.staleRetried = true;
          return;
        }
        if (quotaBlocked) throw new Error(QUOTA_EXCEEDED);
      }
      job.keepReservation = true;
      throw new Error(item.error || 'File rejected by server');
    }
    if (!item.photo_id) throw new Error('Server returned no upload data');
    file.photo_id = item.photo_id;
    file.presignPending = undefined;
    file.upload_mode = item.upload_mode ?? 'single';
    if (item.accepted) {
      transfer(job, true);
      finish(job);
      return;
    }
    file.upload_id = item.upload_id ?? undefined;
    file.part_size = item.part_size ?? undefined;
    file.presigned_urls = item.presigned_urls ?? undefined;
    file.expected_total_size = item.expected_total_size ?? undefined;
    file.presigned_data = item.presigned_data ?? undefined;
    file.presigned_expires_at = Date.now() + (item.expires_in == null ? URL_TTL_MS : item.expires_in * 1000);
    checkpoint(file);
    if (!file.presigned_data && !file.presigned_urls?.length) throw new Error('Server returned no upload data');
  };

  const unsigned: Job[] = [];
  const ready: Job[] = [];
  const refreshes: Refresh[] = [];
  const restoredConfirmations: Job[] = [];
  let nextRestored = 0;
  let nextUnsigned = 0;
  let quotaBlocked = false;
  let signing = false;
  let active = 0;
  let checkpointing = 0;
  let slots = MAX_CONCURRENT_FILE_UPLOADS;
  let stableTransfers = 0;
  let signMs = 0;
  let transferMs = 0;
  let waiting = false;
  let resolveDone!: () => void;
  let settled = false;
  // Keep the ES2022 browser target (Promise.withResolvers is ES2024).
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const checkDone = () => {
    if (signal?.aborted ? active !== multipartControls : active || signing || ready.length || nextUnsigned < unsigned.length || nextRestored < restoredConfirmations.length) return;
    draining = true;
    scheduleConfirm();
    // Cancelling must not wait on blocked API calls; their cleanup continues.
    if (signal?.aborted || (!confirming && !confirmations.length)) resolveDone();
    if (!settled && !active && !signing && !confirming && !confirmations.length && !detached && nextRestored === restoredConfirmations.length) {
      settled = true;
      control?.onSettled?.();
    }
  };

  const multipartControl = async <T>(request: () => Promise<T>): Promise<T> => {
    multipartControls++;
    try {
      const response = request();
      if (signal?.aborted) checkDone();
      return await response;
    } finally {
      multipartControls--;
    }
  };

  const requestPresigns = async (batch: Job[], video: boolean, lease: boolean, replayOnly = false) => {
    const assigned: UploadPreparedFile[] = [];
    const request: BatchPresignedUploadsRequest = { ...(replayOnly ? { replay_only: true } : {}), files: batch.map((job) => {
      const { file } = job;
      if (!video && !file.client_upload_id) {
        file.client_upload_id = newUuid();
        if (control?.onCheckpoint) assigned.push(file);
        report(job, 'queued');
      }
      return { filename: file.filename, file_size: file.file.size, content_type: getUploadContentType(file.file),
        ...(video ? {} : { client_upload_id: file.client_upload_id }) };
    }) };
    if (assigned.length) control?.onCheckpoint?.(assigned);
    emit(true);
    for (let attempt = 0; ; attempt++) {
      if (lease) await waitForUploadOnline(control, signal);
      else await waitForUploadResume(control, signal);
      const dispatched: UploadPreparedFile[] = [];
      if (!video && !replayOnly) for (const { file } of batch) {
        if (!file.photo_id && !file.presignPending) {
          file.presignPending = true;
          if (control?.onCheckpoint) dispatched.push(file);
        }
      }
      if (dispatched.length) control?.onCheckpoint?.(dispatched);
      try {
        // Do not abandon a response on cancellation: it may contain reservations to release.
        const items = await uploadTransportService.presign(galleryId, request);
        if (!video) for (const [index, job] of batch.entries()) {
          if (!items[index] || items[index].success) job.replayable = true;
        }
        return items;
      } catch (error) {
        const status = uploadStatus(error);
        if (status === 429 || !isTransientUploadStatus(status)) for (const job of batch) {
          if (!job.replayable && job.file.presignPending) {
            job.file.presignPending = undefined;
            checkpoint(job.file);
          }
        }
        if (status === 507) quotaBlocked = true;
        else if (!video && status !== 429 && isTransientUploadStatus(status)) for (const job of batch) job.replayable = true;
        // An explicit rate-limit refusal did not create a non-idempotent video reservation.
        if (signal?.aborted || (video && status !== 429) || !isTransientUploadStatus(status)) throw error;
        const failure = error instanceof ApiError ? error : undefined;
        if ((lease ? control?.offline?.() : control?.paused()) && status !== 429 && failure?.retryAfterSeconds === undefined) attempt--;
        else {
          if (attempt === 3) throw error;
          await waitForUploadRetry(attempt, failure, signal, observeRateLimit);
        }
      }
    }
  };

  const refresh = (job: Job, apply: Refresh['apply'], refreshSignal?: AbortSignal, lease = false): Promise<void> =>
    new Promise((resolve, reject) => {
      const cancel = () => reject(uploadCancelled());
      if (refreshSignal?.aborted) { cancel(); return; }
      refreshSignal?.addEventListener('abort', cancel, { once: true });
      refreshes.push({
        job, signal: refreshSignal, lease,
        reject: (error) => { refreshSignal?.removeEventListener('abort', cancel); reject(error); },
        apply: (item) => { refreshSignal?.removeEventListener('abort', cancel); apply(item); resolve(); },
      });
      pump();
    });

  const runPresign = async (batch: Job[], video: boolean, renewals: Refresh[]) => {
    signing = true;
    const replayOnly = quotaBlocked;
    const begin = Date.now();
    try {
      const items = await requestPresigns(batch, video, renewals.length > 0 && renewals.every(({ lease }) => lease), replayOnly);
      const latency = Date.now() - begin;
      signMs = signMs ? signMs * 0.75 + latency * 0.25 : latency;
      for (const [index, job] of batch.entries()) {
        const item = items[index];
        const renewal = renewals[index];
        try {
          if (!item) throw new Error('Server returned no upload data');
          if (renewal) {
            renewal.apply(item);
          } else {
            applyPresign(job, item);
            if (!job.result) {
              if (signal?.aborted) cleanup(job);
              else if (confirmationBlocked) {
                cleanup(job);
                finish(job, UNVERIFIED_CONFIRMATION);
              } else if (!job.file.photo_id) unsigned.push(job);
              else ready.push(job);
              if (!signal?.aborted && !job.result) report(job, 'queued');
            }
          }
        } catch (error) {
          if (renewal) renewal.reject(error);
          else {
            if (signal?.aborted || !job.keepReservation) cleanup(job);
            if (!signal?.aborted) failRequest(job, error, 'Failed to get presigned URL');
          }
        }
      }
    } catch (error) {
      if (uploadStatus(error) === 507 && !replayOnly && renewals.length && !signal?.aborted) {
        refreshes.unshift(...renewals);
      } else for (const renewal of renewals) renewal.reject(error);
      if (!renewals.length && !signal?.aborted) {
        if (uploadStatus(error) === 507 && !video && !replayOnly) {
          for (const job of batch) {
            if (job.replayable) unsigned.push(job);
            else finish(job, QUOTA_EXCEEDED);
          }
        } else for (const job of batch) failRequest(job, error, 'Failed to get presigned URL');
      }
    } finally {
      signing = false;
      emit(true);
      pump();
    }
  };

  const processImage = async (job: Job) => {
    const { file } = job;
    for (let attempt = 0; ; attempt++) {
      await waitForUploadResume(control, signal);
      if (!hasFreshUrl(file)) {
        job.keepReservation = true;
        await refresh(job, (item) => {
          applyPresign(job, item);
          if (signal?.aborted) cleanup(job);
          else if (!job.result) report(job, 'uploading');
        }, signal);
        if (job.result) return;
        // Signing could have overlapped a pause; check again before PUT.
        await waitForUploadResume(control, signal);
        if (!hasFreshUrl(file)) continue;
      }
      job.keepReservation = false;
      const attemptController = new AbortController();
      const abort = () => attemptController.abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      let leaseTimer: number | undefined;
      const renewLease = (delay = LEASE_RENEW_MS) => {
        leaseTimer = window.setTimeout(() => {
          void waitForUploadOnline(control, attemptController.signal).then(() => refresh(job, (item) => {
            if (attemptController.signal.aborted) {
              if (item.accepted && item.photo_id === file.photo_id) finish(job);
              else if (item.photo_id && item.photo_id !== file.photo_id && !item.accepted) {
                cleanup({ bytes: 0, file: { file: file.file, filename: file.filename, photo_id: item.photo_id } });
              }
              return;
            }
            const id = file.photo_id;
            applyPresign(job, item);
            // The original row was already gone. The open PUT cannot serve the new row.
            if (file.photo_id !== id || file.accepted) abort();
          }, attemptController.signal, true)).then(() => {
            if (!attemptController.signal.aborted) renewLease();
          }, (error: unknown) => {
            if (!attemptController.signal.aborted) {
              const wait = error instanceof ApiError ? error.retryAfterSeconds ?? 0 : 0;
              // A long server cooldown must not overflow the browser timer or retry early.
              if (wait * 1000 <= 2_147_483_647) renewLease(Math.max(30_000, wait * 1000));
            }
          });
        }, delay);
      };
      renewLease();
      trackNetwork(1);
      try {
        await putImage(file.presigned_data!, file.file, (bytes) => {
          setBytes(job, bytes);
          report(job, 'uploading');
          emit();
        }, attemptController.signal).finally(() => trackNetwork(-1));
        return;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (job.result) return;
        if (attemptController.signal.aborted) continue;
        if (!(error instanceof PutError) || (!error.expired && !isTransientUploadStatus(error.statusCode))) throw error;
        if (error.expired) file.presigned_expires_at = undefined;
        slots = Math.max(1, Math.floor(slots / 2));
        stableTransfers = 0;
        if (control?.paused() && error.statusCode !== 429 && error.retryAfterSeconds === undefined) attempt--;
        else {
          if (attempt === 4) throw error;
          await waitForUploadRetry(attempt, error, signal, observeRateLimit);
        }
      } finally {
        abort();
        signal?.removeEventListener('abort', abort);
        window.clearTimeout(leaseTimer);
      }
    }
  };

  const processFile = async (job: Job) => {
    const { file } = job;
    const begin = Date.now();
    report(job, 'uploading');
    emit();
    try {
      if (file.upload_mode === 'multipart' && file.photo_id && file.upload_id) {
        const photoId = file.photo_id;
        const uploadId = file.upload_id;
        let refreshRequest: Promise<void> | undefined;
        const ensureUrls = async (expiredUrl?: string, index = 0): Promise<void> => {
          if (job.result || (hasFreshUrl(file) && (!expiredUrl || file.presigned_urls?.[index] !== expiredUrl))) return;
          refreshRequest ??= multipartControl(() => resumeMultipartUpload(galleryId, photoId, uploadId, signal, control, observeRateLimit))
            .then((item) => {
              if (item === 'accepted') { transfer(job, true); finish(job); return; }
              if (item.photo_id !== photoId || (!item.accepted && item.upload_id !== uploadId)) throw new Error('Multipart reservation changed during resume');
              applyPresign(job, item);
            })
            .finally(() => { refreshRequest = undefined; });
          await refreshRequest;
        };
        const restored = !!(file.transferred && file.parts_etags?.length);
        if (restored) transfer(job, true);
        else {
          await ensureUrls();
          if (job.result) return;
          const partSize = file.part_size ?? VIDEO_PART_SIZE;
          const parts = file.parts_etags ??= [];
          setBytes(job, parts.reduce((sum, { PartNumber }) => sum + Math.min(partSize, file.file.size - (PartNumber - 1) * partSize), 0), true);
          await uploadMultipartToS3(async (index, expiredUrl) => {
            for (;;) {
              await ensureUrls(expiredUrl, index);
              if (job.result) throw uploadCancelled();
              await waitForUploadResume(control, signal);
              if (hasFreshUrl(file)) return file.presigned_urls![index];
            }
          }, file.file, partSize, parts, (part, bytes) => {
            parts.push(part);
            setBytes(job, bytes);
            if (parts.length < Math.ceil(file.file.size / partSize)) {
              checkpoint(file);
              report(job, 'uploading');
              emit();
            }
          }, signal, control, trackNetwork, observeRateLimit);
          transfer(job);
        }
        // A reload after /complete must be able to reconcile this exact reservation.
        // Wait only for this video's checkpoint, leaving transfer slots available.
        try {
          await multipartControl(async () => {
            checkpointing++;
            try {
              const written = checkpointForCompletion(job);
              emit();
              pump();
              await written;
            } finally {
              checkpointing--;
            }
          });
        } catch {
          if (!signal?.aborted) finish(job, 'Could not save upload checkpoint');
          return;
        }
        const parts = file.parts_etags!.slice().sort((a, b) => a.PartNumber - b.PartNumber);
        await multipartControl(() => completeMultipartUpload(galleryId, photoId, uploadId, parts, signal, control, observeRateLimit, restored));
        finish(job);
      } else {
        await processImage(job);
        if (!job.result) {
          transfer(job);
          checkpoint(file);
          queueConfirm(job, true);
          emit(jobs.length <= 20);
        }
      }
      const duration = Math.max(1, Date.now() - begin);
      transferMs = transferMs ? transferMs * 0.8 + duration * 0.2 : duration;
      if (++stableTransfers >= 4 && slots < MAX_CONCURRENT_FILE_UPLOADS) { slots++; stableTransfers = 0; }
    } catch (error) {
      const status = uploadStatus(error);
      if (job.result) return;
      if (file.upload_mode === 'multipart') {
        if (!(error instanceof PutError) && (status === 404 || status === 410)) {
          const transferred = file.transferred;
          resetUploadIntent(file);
          checkpoint(file);
          if (!transferred && !job.staleRetried && !signal?.aborted) {
            job.staleRetried = true;
            loaded -= job.bytes;
            remainingBytes += job.bytes;
            transferredBytes -= job.networkBytes ?? 0;
            job.bytes = 0;
            job.networkBytes = undefined;
            report(job, 'queued');
            unsigned.push(job);
            return;
          }
        } else if (signal?.aborted) cleanup(job);
      } else if (signal?.aborted || (!job.keepReservation && failureMessage(error, '') !== QUOTA_EXCEEDED)) cleanup(job);
      if (!signal?.aborted) failRequest(job, error, 'Upload failed');
    } finally {
      active--;
      emit(jobs.length <= 20);
      pump();
    }
  };

  function pump() {
    const now = Date.now();
    if (idleSince !== undefined) idleWorkerMs += (now - idleSince) * idleSlots;
    idleSince = undefined;
    while (nextRestored < restoredConfirmations.length && outstandingConfirmations < CONFIRM_BACKLOG_LIMIT) {
      queueConfirm(restoredConfirmations[nextRestored++], true);
    }
    if (signal?.aborted) {
      for (const { reject } of refreshes.splice(0)) reject(uploadCancelled());
      for (const job of ready.splice(0)) cleanup(job);
      for (; nextUnsigned < unsigned.length; nextUnsigned++) cleanup(unsigned[nextUnsigned]);
      checkDone();
      return;
    }
    if (confirmationBlocked) {
      for (const job of ready.splice(0)) {
        cleanup(job);
        finish(job, UNVERIFIED_CONFIRMATION);
      }
      while (nextUnsigned < unsigned.length) {
        const job = unsigned[nextUnsigned++];
        cleanup(job);
        finish(job, UNVERIFIED_CONFIRMATION);
      }
    }
    if (!active && !ready.length && !signing && nextUnsigned === unsigned.length) {
      checkDone();
      return;
    }
    if (control?.paused()) {
      if (!signing && !control.offline?.()) {
        const leases = refreshes.filter(({ lease, signal: requestSignal }) => lease && !requestSignal?.aborted);
        if (leases.length) {
          for (const lease of leases) refreshes.splice(refreshes.indexOf(lease), 1);
          void runPresign(leases.map(({ job }) => job), false, leases);
        }
      }
      if (!waiting && (ready.length || nextUnsigned < unsigned.length || refreshes.some(({ lease }) => !lease))) {
        waiting = true;
        void waitForUploadResume(control, signal).then(() => { waiting = false; pump(); }, () => { waiting = false; checkDone(); });
      }
      return;
    }
    while (active - checkpointing < slots && ready.length && outstandingConfirmations + active < CONFIRM_BACKLOG_LIMIT && !signal?.aborted && !control?.paused()) {
      active++;
      void processFile(ready.shift()!);
    }
    if (!signing) {
      for (let index = refreshes.length - 1; index >= 0; index--) {
        if (refreshes[index].signal?.aborted) refreshes.splice(index, 1)[0].reject(uploadCancelled());
      }
      const interval = transferMs || DEFAULT_TRANSFER_MS;
      const target = Math.min(BUFFER_LIMIT, Math.max(1, Math.floor(slots * (URL_TTL_MS - URL_SAFETY_MS) / interval)));
      const floor = Math.min(Math.floor(target * 0.75), Math.max(REFILL_FLOOR, Math.ceil(1.25 * slots * signMs / interval)));
      if (refreshes.length) {
        const renewals = refreshes.splice(0, BUFFER_LIMIT);
        void runPresign(renewals.map(({ job }) => job), false, renewals);
      } else if (outstandingConfirmations < CONFIRM_BACKLOG_LIMIT && ready.length <= floor && ready.length < target && nextUnsigned < unsigned.length) {
        if (quotaBlocked) {
          while (nextUnsigned < unsigned.length && (!unsigned[nextUnsigned].replayable || isVideoUploadFile(unsigned[nextUnsigned].file.file))) {
            finish(unsigned[nextUnsigned++], QUOTA_EXCEEDED);
          }
          if (nextUnsigned === unsigned.length) { checkDone(); return; }
        }
        const video = isVideoUploadFile(unsigned[nextUnsigned].file.file);
        const capacity = Math.min(target - ready.length, video ? MAX_CONCURRENT_FILE_UPLOADS : BUFFER_LIMIT);
        const batch: Job[] = [];
        while (batch.length < capacity && nextUnsigned < unsigned.length && isVideoUploadFile(unsigned[nextUnsigned].file.file) === video && (!quotaBlocked || unsigned[nextUnsigned].replayable)) {
          batch.push(unsigned[nextUnsigned++]);
        }
        void runPresign(batch, video, []);
      }
    }
    if (!ready.length && signing && active < slots) {
      idleSince = now;
      idleSlots = slots - active;
    }
    checkDone();
  }

  const cancel = () => pump();
  for (const job of jobs) {
    const { file } = job;
    // A checkpointed accepted file needs neither a local read nor new transport.
    if (file.accepted) {
      transfer(job, true);
      finish(job);
    } else if (file.transferred && file.photo_id && !isVideoUploadFile(file.file)) {
      transfer(job, true);
      restoredConfirmations.push(job);
    } else {
      const error = validate(file.file);
      if (error) finish(job, error, false);
      else if (hasFreshUrl(file) || (file.upload_mode === 'multipart' && file.photo_id && file.upload_id)) ready.push(job);
      else unsigned.push(job);
    }
  }
  signal?.addEventListener('abort', cancel, { once: true });
  emit(true);
  pump();
  await done;
  // Detached requests report late acceptance through onAccepted, not this response.
  signal?.removeEventListener('abort', cancel);
  emit(true);
  stopped = true;
  const results = jobs.flatMap(({ result }) => result ? [result] : []);
  return { results, total_files: results.length, successful_uploads: results.filter(({ success }) => success).length, failed_uploads: results.filter(({ success }) => !success).length };
};
