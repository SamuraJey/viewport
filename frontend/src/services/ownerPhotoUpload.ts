import { MAX_CONCURRENT_FILE_UPLOADS, VIDEO_PART_SIZE, getUploadContentType, isVideoUploadFile } from '../constants/upload';
import { api } from '../lib/api';
import type {
  BatchPresignedUploadsRequest, BatchPresignedUploadsResponse,
  PhotoUploadProgress, PhotoUploadResponse, PhotoUploadResult, UploadControl, UploadFileProgress, UploadPreparedFile,
} from '../types';
import { abortMultipartUpload, completeMultipartUpload, uploadMultipartToS3 } from './uploadMultipart';
import {
  isTransientUploadStatus, PutError, putImage, retryDelay, uploadCancelled, uploadStatus,
  waitForUploadDelay, waitForUploadOnline, waitForUploadResume,
} from './uploadRequests';
import { confirmUploadDecisions, MAX_CONFIRM_ITEMS, UNVERIFIED_CONFIRMATION } from './uploadConfirmation';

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

type Item = BatchPresignedUploadsResponse['items'][number];
type Job = { file: UploadPreparedFile; bytes: number; result?: PhotoUploadResult; staleRetried?: boolean };
type Confirmation = { job: Job; id: string; success: boolean };
const DEFAULT_TRANSFER_MS = 500;
type Refresh = { job: Job; apply: (item: Item) => void; reject: (error: unknown) => void; signal?: AbortSignal; lease: boolean };

export const resetUploadIntent = (file: UploadPreparedFile) => {
  file.client_upload_id = undefined;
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

const message = (error: unknown, fallback: string) => {
  if (uploadStatus(error) === 507) return QUOTA_EXCEEDED;
  const detail = (error as { response?: { data?: { detail?: unknown } } } | null)?.response?.data?.detail;
  return typeof detail === 'string' ? detail : error instanceof Error ? error.message : fallback;
};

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
  const root = `/galleries/${galleryId}/photos`;
  const jobs: Job[] = files.map((file) => ({ file, bytes: 0 }));
  const total = files.reduce((sum, file) => sum + file.file.size, 0);
  let transferredBytes = 0;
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

  const emit = (force = false) => {
    if (!onProgress || stopped || !changes.size || (!force && Date.now() - lastEmit < 100)) return;
    lastEmit = Date.now();
    const transferTime = networkMs + (networkTransfers ? lastEmit - networkStarted : 0);
    const bytesPerSecond = transferTime > 0 ? transferredBytes * 1000 / transferTime : 0;
    snapshot = { ...snapshot, ...Object.fromEntries(changes) };
    const changedFilenames = [...changes.keys()];
    changes.clear();
    onProgress({
      loaded, total, percentage: total ? Math.round(100 * loaded / total) : 0,
      currentFile, successCount: confirmedFiles, failedCount: failedFiles,
      files: snapshot, changedFilenames, transferredFiles, confirmedFiles,
      bytesPerSecond, etaSeconds: bytesPerSecond ? Math.ceil((total - loaded) / bytesPerSecond) : 0,
      idleWorkerMs: idleWorkerMs + (idleSince === undefined ? 0 : (lastEmit - idleSince) * idleSlots),
    });
  };
  const report = (job: Job, status: UploadFileProgress['status'], error?: string) => {
    if (!onProgress || stopped) return;
    currentFile = job.file.filename;
    changes.set(currentFile, { status, percentage: job.file.file.size ? Math.round(100 * job.bytes / job.file.file.size) : 0, ...(error ? { error } : {}) });
  };
  const setBytes = (job: Job, bytes: number, restored = false) => {
    // Count useful bytes once, even when the same body is retried.
    if (bytes <= job.bytes) return;
    loaded += bytes - job.bytes;
    if (!restored) transferredBytes += bytes - job.bytes;
    job.bytes = bytes;
  };
  const transfer = (job: Job, restored = false) => {
    setBytes(job, job.file.file.size, restored);
    job.file.transferred = true;
    transferredFiles++;
    report(job, 'confirming');
  };
  const finish = (job: Job, error?: string, retryable?: boolean) => {
    if (job.result) return;
    const filename = job.file.filename;
    job.result = { filename, original_filename: filename, success: error === undefined, ...(error !== undefined ? { error } : {}), ...(retryable === undefined ? {} : { retryable }) };
    if (error === undefined) {
      job.file.accepted = true;
      confirmedFiles++;
    } else {
      failedFiles++;
    }
    report(job, error === undefined ? 'success' : 'failed', error);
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
      const unresolved = await confirmUploadDecisions(galleryId, pending, ({ job, id, success }, reply) => {
        if (job.file.photo_id === id && !reply.success) resetUploadIntent(job.file);
        if (!success && job.result) report(job, 'failed', job.result.error);
        if (success) finish(job, reply.success ? undefined : reply.error || 'Upload confirmation rejected');
        else if (reply.success && !job.result && job.file.photo_id === id) {
          transfer(job, true);
          finish(job);
        }
        return true;
      }, control, signal);
      for (const { job, success } of unresolved) {
        if (success && !signal?.aborted) {
          confirmationBlocked = true;
          finish(job, UNVERIFIED_CONFIRMATION);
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
  const cleanup = (job: Job) => {
    const file = job.file;
    const id = file.photo_id;
    if (!id || file.accepted || file.transferred || releasing.has(id)) return;
    releasing.add(id);
    if (file.upload_mode === 'multipart' && file.upload_id) {
      return abortMultipartUpload(galleryId, id, file.upload_id).then(() => {
        if (file.photo_id === id) resetUploadIntent(file);
      }, () => undefined);
    }
    queueConfirm(job, false);
  };
  const applyPresign = (job: Job, item: Item) => {
    const { file } = job;
    if (!item.success) {
      if (item.error === STALE_INTENT && !job.staleRetried && !signal?.aborted) {
        job.staleRetried = true;
        resetUploadIntent(file);
        return;
      }
      // A per-file refusal is definitive, unlike a missing/lost response.
      if (!file.photo_id) resetUploadIntent(file);
      throw new Error(item.error || 'File rejected by server');
    }
    if (!item.photo_id) throw new Error('Server returned no upload data');
    file.photo_id = item.photo_id;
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
    file.presigned_expires_at = Date.now() + (item.expires_in ? item.expires_in * 1000 : URL_TTL_MS);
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
  let slots = MAX_CONCURRENT_FILE_UPLOADS;
  let stableTransfers = 0;
  let signMs = 0;
  let transferMs = 0;
  let waiting = false;
  let resolveDone!: () => void;
  // Keep the ES2022 browser target (Promise.withResolvers is ES2024).
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const checkDone = () => {
    if (active || (!signal?.aborted && (signing || ready.length || nextUnsigned < unsigned.length || nextRestored < restoredConfirmations.length))) return;
    draining = true;
    scheduleConfirm();
    // Cancelling must not wait on blocked API calls; their cleanup continues.
    if (signal?.aborted || (!confirming && !confirmations.length)) resolveDone();
  };

  const requestPresigns = async (batch: Job[], video: boolean, lease: boolean) => {
    const request: BatchPresignedUploadsRequest = { files: batch.map((job) => {
      const { file } = job;
      if (!video && !file.client_upload_id) {
        file.client_upload_id = crypto.randomUUID();
        report(job, 'queued');
      }
      return { filename: file.filename, file_size: file.file.size, content_type: getUploadContentType(file.file),
        ...(video ? {} : { client_upload_id: file.client_upload_id }) };
    }) };
    emit(true);
    for (let attempt = 0; ; attempt++) {
      if (lease) await waitForUploadOnline(control, signal);
      else await waitForUploadResume(control, signal);
      try {
        // Do not abandon a response on cancellation: it may contain reservations to release.
        const { data } = await api.post<BatchPresignedUploadsResponse>(`${root}/batch-presigned`, request, { signal: undefined });
        return data.items;
      } catch (error) {
        const status = uploadStatus(error);
        if (status === 507) quotaBlocked = true;
        // Videos have no idempotency key and must not be blindly re-presigned.
        if (signal?.aborted || video || !isTransientUploadStatus(status)) throw error;
        if (lease ? control?.offline?.() : control?.paused()) attempt--;
        else {
          if (attempt === 3) throw error;
          await waitForUploadDelay(retryDelay(attempt), signal);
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
    const begin = Date.now();
    try {
      const items = await requestPresigns(batch, video, renewals.length > 0 && renewals.every(({ lease }) => lease));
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
            cleanup(job);
            if (!signal?.aborted) finish(job, message(error, 'Failed to get presigned URL'));
          }
        }
      }
    } catch (error) {
      for (const renewal of renewals) renewal.reject(error);
      if (!renewals.length && !signal?.aborted) {
        for (const job of batch) finish(job, message(error, 'Failed to get presigned URL'));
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
      const attemptController = new AbortController();
      const abort = () => attemptController.abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      let leaseTimer: number | undefined;
      const renewLease = (delay = LEASE_RENEW_MS) => {
        leaseTimer = window.setTimeout(() => {
          void waitForUploadOnline(control, attemptController.signal).then(() => refresh(job, (item) => {
            if (attemptController.signal.aborted) {
              if (item.photo_id && item.photo_id !== file.photo_id && !item.accepted) {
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
          }, () => {
            if (!attemptController.signal.aborted && !quotaBlocked) renewLease(30_000);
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
        if (!(error instanceof PutError) || (!error.expired && !isTransientUploadStatus(error.status))) throw error;
        if (error.expired) file.presigned_expires_at = undefined;
        slots = Math.max(1, Math.floor(slots / 2));
        stableTransfers = 0;
        if (control?.paused()) attempt--;
        else {
          if (attempt === 4) throw error;
          await waitForUploadDelay(retryDelay(attempt), signal);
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
      if (file.upload_mode === 'multipart') {
        if (file.transferred) transfer(job, true);
        else {
          await waitForUploadResume(control, signal);
          if (!hasFreshUrl(file)) {
            // Multipart signing is not idempotent. Only sign again after the
            // previous part upload and its reservation have been released.
            await cleanup(job);
            if (signal?.aborted) return;
            if (file.photo_id) throw new Error('Multipart upload URL expired');
            unsigned.push(job);
            report(job, 'queued');
            return;
          }
          file.parts_etags = await uploadMultipartToS3(file.presigned_urls!, file.file, file.part_size ?? VIDEO_PART_SIZE, (bytes) => {
            setBytes(job, bytes);
            report(job, 'uploading');
            emit();
          }, signal, control, trackNetwork);
          transfer(job);
          emit(true);
        }
        await completeMultipartUpload(galleryId, file.photo_id!, file.upload_id!, file.parts_etags!, signal, control);
        finish(job);
      } else {
        await processImage(job);
        if (!job.result) {
          transfer(job);
          queueConfirm(job, true);
          emit(jobs.length <= 20);
        }
      }
      const duration = Math.max(1, Date.now() - begin);
      transferMs = transferMs ? transferMs * 0.8 + duration * 0.2 : duration;
      if (++stableTransfers >= 4 && slots < MAX_CONCURRENT_FILE_UPLOADS) { slots++; stableTransfers = 0; }
    } catch (error) {
      const status = uploadStatus(error);
      if (signal?.aborted && file.upload_mode === 'multipart' && file.transferred) {
        // Cancellation may interrupt completion even after the server commits it.
        // Abort is safe server-side only while the row is still pending.
        file.transferred = undefined;
      }
      if (file.upload_mode === 'multipart' && (status === 404 || status === 409)) resetUploadIntent(file);
      const release = cleanup(job);
      if (!signal?.aborted && release) await release;
      if (!signal?.aborted) finish(job, message(error, 'Upload failed'));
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
    if (signal?.aborted) {
      for (const { reject } of refreshes.splice(0)) reject(uploadCancelled());
      for (const job of ready.splice(0)) cleanup(job);
      for (; nextUnsigned < unsigned.length; nextUnsigned++) cleanup(unsigned[nextUnsigned]);
      checkDone();
      return;
    }
    while (nextRestored < restoredConfirmations.length && outstandingConfirmations < CONFIRM_BACKLOG_LIMIT) {
      queueConfirm(restoredConfirmations[nextRestored++], true);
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
      if (!signing && !control.offline?.() && !quotaBlocked) {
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
    while (active < slots && ready.length && outstandingConfirmations + active < CONFIRM_BACKLOG_LIMIT && !signal?.aborted && !control?.paused()) {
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
      if (quotaBlocked) {
        for (const { reject } of refreshes.splice(0)) reject(new Error(QUOTA_EXCEEDED));
        while (nextUnsigned < unsigned.length) finish(unsigned[nextUnsigned++], QUOTA_EXCEEDED);
      } else if (refreshes.length) {
        const renewals = refreshes.splice(0, BUFFER_LIMIT);
        void runPresign(renewals.map(({ job }) => job), false, renewals);
      } else if (outstandingConfirmations < CONFIRM_BACKLOG_LIMIT && ready.length <= floor && ready.length < target && nextUnsigned < unsigned.length) {
        const video = isVideoUploadFile(unsigned[nextUnsigned].file.file);
        const capacity = Math.min(target - ready.length, video ? MAX_CONCURRENT_FILE_UPLOADS : BUFFER_LIMIT);
        const batch: Job[] = [];
        while (batch.length < capacity && nextUnsigned < unsigned.length && isVideoUploadFile(unsigned[nextUnsigned].file.file) === video) {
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
  signal?.addEventListener('abort', cancel, { once: true });
  if (!signal?.aborted) {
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
        else if (hasFreshUrl(file) || (file.transferred && file.upload_mode === 'multipart' && file.parts_etags?.length)) ready.push(job);
        else unsigned.push(job);
      }
    }
    emit(true);
  }
  pump();
  await done;
  // Collect immediately acknowledged cancellation flushes without waiting for
  // an outstanding control request or claiming that an unknown ID was accepted.
  if (signal?.aborted) await Promise.resolve();
  signal?.removeEventListener('abort', cancel);
  emit(true);
  stopped = true;
  const results = jobs.flatMap(({ result }) => result ? [result] : []);
  return { results, total_files: results.length, successful_uploads: results.filter(({ success }) => success).length, failed_uploads: results.filter(({ success }) => !success).length };
};
