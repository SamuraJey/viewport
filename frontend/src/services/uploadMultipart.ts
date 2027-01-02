import { uploadTransportService } from './uploadTransportService';
import type { UploadPart } from './uploadTransportService';
import { ApiError } from '../lib/errorHandling';
import type { UploadControl } from '../types';
import {
  isTransientUploadStatus, PutError, uploadCancelled, uploadStatus,
  waitForUploadDelay, waitForUploadOnline, waitForUploadResume, waitForUploadRetry,
} from './uploadRequests';
import type { ObserveUploadRateLimit } from './uploadRequests';

const PART_CONCURRENCY = 4;
const PART_TIMEOUT_MS = 120_000;

// The backend operation lease is 60 s. Leave time to observe its expiry.
const OPERATION_WAIT_MS = 65_000;
const STATUS_POLL_MS = 2_000;

const readMultipartState = async (galleryId: string, photoId: string, signal?: AbortSignal) => {
  try {
    return await uploadTransportService.multipartStatus(galleryId, photoId, signal);
  } catch (error) {
    const status = uploadStatus(error);
    if (status === 404 || status === 410) return 'failed';
    throw error;
  }
};

const multipartOperation = async <T>(
  galleryId: string, photoId: string, perform: () => Promise<T>,
  options: { signal?: AbortSignal; gate: () => Promise<void>; inspectFirst?: boolean; observeRateLimit?: ObserveUploadRateLimit },
): Promise<T | 'accepted' | 'failed'> => {
  const { signal, gate, observeRateLimit } = options;
  let inspect = options.inspectFirst;
  let deadline: number | undefined;
  let transientAttempts = 0;
  const waitForLease = () => {
    deadline ??= Date.now() + OPERATION_WAIT_MS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ApiError(409, 'Multipart operation still in progress');
    return waitForUploadDelay(Math.min(STATUS_POLL_MS, remaining), signal);
  };
  for (;;) {
    await gate();
    if (deadline !== undefined && Date.now() > deadline) throw new ApiError(409, 'Multipart operation still in progress');
    try {
      if (inspect) {
        const state = await readMultipartState(galleryId, photoId, signal);
        if (state === 'accepted' || state === 'failed') return state;
        if (state === 'completing' || state === 'aborting') {
          await waitForLease();
          continue;
        }
        inspect = false;
      }
      return await perform();
    } catch (error) {
      const status = uploadStatus(error);
      if (signal?.aborted || status === 404 || status === 410) throw error;
      if (status === 409) {
        // Inspect instead of repeatedly issuing mutating requests while busy.
        inspect = true;
        if (deadline === undefined) deadline = Date.now() + OPERATION_WAIT_MS;
        else await waitForLease();
        continue;
      }
      if (!isTransientUploadStatus(status) || transientAttempts === 3) throw error;
      if (deadline !== undefined && error instanceof ApiError && Date.now() + (error.retryAfterSeconds ?? 0) * 1000 > deadline) throw error;
      await waitForUploadRetry(transientAttempts++, error instanceof ApiError ? error : undefined, signal, observeRateLimit);
    }
  }
};

function unavailableMultipart(): ApiError {
  return new ApiError(410, 'Multipart upload is no longer available');
}

export const completeMultipartUpload = async (
  galleryId: string, photoId: string, uploadId: string, parts: UploadPart[], signal?: AbortSignal,
  control?: UploadControl, observeRateLimit?: ObserveUploadRateLimit, inspectFirst = false,
): Promise<void> => {
  const result = await multipartOperation(galleryId, photoId, () =>
    uploadTransportService.completeMultipart(galleryId, photoId, uploadId, parts, signal), {
    signal, gate: () => waitForUploadOnline(control, signal), inspectFirst, observeRateLimit,
  });
  if (result === 'failed') throw unavailableMultipart();
};

export const settleMultipartDiscard = async (
  galleryId: string, photoId: string, uploadId: string, parts?: UploadPart[] | null,
  signal?: AbortSignal, inspectFirst = true,
): Promise<'accepted' | 'released'> => {
  const ordered = parts?.slice().sort((a, b) => a.PartNumber - b.PartNumber);
  try {
    const result = await multipartOperation(galleryId, photoId, async () => {
      if (parts === null) throw new ApiError(400, 'Missing transferred multipart ETags');
      if (ordered?.length) {
        await uploadTransportService.completeMultipart(galleryId, photoId, uploadId, ordered, signal);
        return 'accepted' as const;
      }
      await uploadTransportService.abortMultipart(galleryId, photoId, uploadId, signal);
      return 'released' as const;
    }, { signal, gate: () => waitForUploadOnline(undefined, signal), inspectFirst });
    return result === 'accepted' ? 'accepted' : 'released';
  } catch (error) {
    const status = uploadStatus(error);
    if (!signal?.aborted && (status === 404 || status === 410)) return 'released';
    throw error;
  }
};

export const abortMultipartUpload = uploadTransportService.abortMultipart;

export const resumeMultipartUpload = async (
  galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal,
  control?: UploadControl, observeRateLimit?: ObserveUploadRateLimit,
) => {
  const result = await multipartOperation(galleryId, photoId, () =>
    uploadTransportService.resumeMultipart(galleryId, photoId, uploadId, signal), {
    signal, gate: () => waitForUploadResume(control, signal), observeRateLimit,
  });
  if (result === 'failed') throw unavailableMultipart();
  return result;
};

const putPart = (url: string, blob: Blob, signal?: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const finish = (error?: Error, etag?: string) => {
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(etag!);
    };
    const cancel = () => {
      finish(uploadCancelled());
      xhr.abort();
    };
    if (signal?.aborted) {
      finish(uploadCancelled());
      return;
    }
    xhr.addEventListener('load', () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        const expired = /ExpiredToken|RequestExpired|Request has expired/i.test(xhr.responseText ?? '');
        finish(new PutError(`Part upload failed: ${xhr.status}`, xhr.status, expired, xhr.getResponseHeader('Retry-After')));
        return;
      }
      const etag = xhr.getResponseHeader('ETag');
      if (etag) finish(undefined, etag);
      else finish(new PutError('Part upload succeeded but ETag header was missing (check S3 CORS ExposeHeaders)', 200));
    });
    xhr.addEventListener('error', () => finish(new PutError('Part upload network error')));
    xhr.addEventListener('timeout', () => {
      finish(new PutError('Part upload timed out'));
      xhr.abort();
    });
    xhr.addEventListener('abort', () => finish(uploadCancelled()));
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      xhr.open('PUT', url);
      xhr.timeout = PART_TIMEOUT_MS;
      xhr.send(blob);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });

export const uploadMultipartToS3 = async (
  getUrl: (index: number, expiredUrl?: string) => Promise<string>, file: File, partSize: number,
  saved: UploadPart[], onPart: (part: UploadPart, cumulativeBytes: number) => void,
  signal?: AbortSignal, control?: UploadControl, trackNetwork?: (delta: 1 | -1) => void, observeRateLimit?: ObserveUploadRateLimit,
): Promise<void> => {
  const total = Math.ceil(file.size / partSize);
  const previous = new Set(saved.map(({ PartNumber }) => PartNumber));
  let uploadedBytes = saved.reduce((sum, { PartNumber }) => sum + Math.min(partSize, file.size - (PartNumber - 1) * partSize), 0);
  const uploadPart = async (index: number) => {
    const start = index * partSize;
    const blob = file.slice(start, Math.min(start + partSize, file.size));
    let expiredUrl: string | undefined;
    for (let attempt = 0; ; attempt++) {
      await waitForUploadResume(control, signal);
      const url = await getUrl(index, expiredUrl);
      try {
        trackNetwork?.(1);
        const ETag = await putPart(url, blob, signal).finally(() => trackNetwork?.(-1));
        uploadedBytes += blob.size;
        onPart({ ETag, PartNumber: index + 1 }, uploadedBytes);
        return;
      } catch (error) {
        if (signal?.aborted || !(error instanceof PutError)) throw error;
        if ((error.statusCode === 400 || error.statusCode === 403) && error.expired) expiredUrl = url;
        else if (!isTransientUploadStatus(error.statusCode)) throw error;
        if (control?.paused() && error.retryAfterSeconds === undefined && error.statusCode !== 429) attempt--;
        else {
          if (attempt === 4) throw error;
          await waitForUploadRetry(attempt, error, signal, observeRateLimit);
        }
      }
    }
  };
  for (let offset = 0; offset < total; offset += PART_CONCURRENCY) {
    const batch = await Promise.allSettled(
      Array.from({ length: Math.min(PART_CONCURRENCY, total - offset) }, (_, index) => offset + index)
        .filter((index) => !previous.has(index + 1)).map(uploadPart),
    );
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
};
