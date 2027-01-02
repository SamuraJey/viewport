import { uploadTransportService } from './uploadTransportService';
import type { UploadPart } from './uploadTransportService';
import type { UploadControl } from '../types';
import {
  isTransientUploadStatus, PutError, retryDelay, uploadCancelled, uploadStatus,
  waitForUploadDelay, waitForUploadOnline, waitForUploadResume,
} from './uploadRequests';

const PART_CONCURRENCY = 4;
const PART_TIMEOUT_MS = 120_000;

export const completeMultipartUpload = async (
  galleryId: string,
  photoId: string,
  uploadId: string,
  parts: UploadPart[],
  signal?: AbortSignal,
  control?: UploadControl,
): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    await waitForUploadOnline(control, signal);
    try {
      await uploadTransportService.completeMultipart(galleryId, photoId, uploadId, parts, signal);
      return;
    } catch (error) {
      const status = uploadStatus(error);
      if (signal?.aborted || (status !== 409 && !isTransientUploadStatus(status))) throw error;
      if (status === 409) {
        try {
          if (await multipartState(galleryId, photoId, signal) === 'accepted') return;
        } catch (statusError) {
          if (signal?.aborted || !isTransientUploadStatus(uploadStatus(statusError))) throw statusError;
        }
      }
      if (control?.offline?.()) {
        attempt--;
      } else {
        if (attempt === 2) throw error;
        await waitForUploadDelay(retryDelay(attempt), signal);
      }
    }
  }
};

export const multipartState = async (galleryId: string, photoId: string, signal?: AbortSignal) => {
  try {
    return await uploadTransportService.multipartStatus(galleryId, photoId, signal);
  } catch (error) {
    if (uploadStatus(error) === 404 || uploadStatus(error) === 410) return 'failed';
    throw error;
  }
};

export const settleMultipartDiscard = async (
  galleryId: string, photoId: string, uploadId: string, parts?: UploadPart[] | null,
): Promise<'accepted' | 'released'> => {
  for (let attempt = 0; ; attempt++) {
    try {
      const status = await multipartState(galleryId, photoId);
      if (status === 'accepted') return 'accepted';
      if (status === 'failed') return 'released';
      if (status === 'pending') {
        if (parts === null) throw new Error('Missing transferred multipart ETags');
        if (parts?.length) {
          await completeMultipartUpload(galleryId, photoId, uploadId, parts.slice().sort((a, b) => a.PartNumber - b.PartNumber));
          return 'accepted';
        }
        await uploadTransportService.abortMultipart(galleryId, photoId, uploadId);
        return 'released';
      }
    } catch (error) {
      const status = uploadStatus(error);
      if (status === 404 || status === 410) return 'released';
      if (status !== 409 && !isTransientUploadStatus(status)) throw error;
    }
    if (attempt === 3) throw new Error('Multipart upload could not be settled');
    await waitForUploadDelay(retryDelay(attempt));
  }
};

export const abortMultipartUpload = uploadTransportService.abortMultipart;

export const resumeMultipartUpload = async (
  galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal, control?: UploadControl,
) => {
  for (let attempt = 0; ; attempt++) {
    await waitForUploadResume(control, signal);
    try {
      return await uploadTransportService.resumeMultipart(galleryId, photoId, uploadId, signal);
    } catch (error) {
      const status = uploadStatus(error);
      if (signal?.aborted || attempt === 3 || (status !== 409 && !isTransientUploadStatus(status))) throw error;
      await waitForUploadDelay(retryDelay(attempt), signal);
    }
  }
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
        finish(new PutError(`Part upload failed: ${xhr.status}`, xhr.status, expired));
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
  signal?: AbortSignal, control?: UploadControl, trackNetwork?: (delta: 1 | -1) => void,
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
        if ((error.status === 400 || error.status === 403) && error.expired) expiredUrl = url;
        else if (!isTransientUploadStatus(error.status)) throw error;
        if (control?.paused()) {
          attempt--;
        } else {
          if (attempt === 4) throw error;
          await waitForUploadDelay(retryDelay(attempt), signal);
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
