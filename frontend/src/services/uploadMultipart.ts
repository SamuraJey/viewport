import { api } from '../lib/api';
import type { UploadControl } from '../types';
import {
  isTransientUploadStatus, PutError, retryDelay, uploadCancelled, uploadStatus,
  waitForUploadDelay, waitForUploadOnline, waitForUploadResume,
} from './uploadRequests';

type Part = { ETag: string; PartNumber: number };
const PART_CONCURRENCY = 4;
const PART_TIMEOUT_MS = 120_000;

export const completeMultipartUpload = async (
  galleryId: string,
  photoId: string,
  uploadId: string,
  parts: Part[],
  signal?: AbortSignal,
  control?: UploadControl,
): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    await waitForUploadOnline(control, signal);
    try {
      await api.post(
        `/galleries/${galleryId}/photos/${photoId}/multipart/complete`,
        { upload_id: uploadId, parts }, { signal },
      );
      return;
    } catch (error) {
      if (signal?.aborted || !isTransientUploadStatus(uploadStatus(error))) throw error;
      if (control?.offline?.()) {
        attempt--;
      } else {
        if (attempt === 2) throw error;
        await waitForUploadDelay(retryDelay(attempt), signal);
      }
    }
  }
};

export const abortMultipartUpload = async (
  galleryId: string,
  photoId: string,
  uploadId: string,
  signal?: AbortSignal,
): Promise<void> => {
  await api.post(`/galleries/${galleryId}/photos/${photoId}/multipart/abort`, { upload_id: uploadId }, { signal });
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
        finish(new PutError(`Part upload failed: ${xhr.status}`, xhr.status));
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
  urls: string[], file: File, partSize: number, progress: (bytes: number) => void,
  signal?: AbortSignal, control?: UploadControl, trackNetwork?: (delta: 1 | -1) => void,
): Promise<Part[]> => {
  const total = Math.ceil(file.size / partSize);
  const parts: Part[] = [];
  let uploadedBytes = 0;
  const uploadPart = async (index: number) => {
    const start = index * partSize;
    const blob = file.slice(start, Math.min(start + partSize, file.size));
    const url = urls[index];
    if (!url) throw new Error(`Missing presigned URL for part ${index + 1}`);
    for (let attempt = 0; ; attempt++) {
      await waitForUploadResume(control, signal);
      try {
        trackNetwork?.(1);
        const ETag = await putPart(url, blob, signal).finally(() => trackNetwork?.(-1));
        uploadedBytes += blob.size;
        progress(uploadedBytes);
        return { ETag, PartNumber: index + 1 };
      } catch (error) {
        if (signal?.aborted || !(error instanceof PutError) || !isTransientUploadStatus(error.status)) throw error;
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
      Array.from({ length: Math.min(PART_CONCURRENCY, total - offset) }, (_, index) => uploadPart(offset + index)),
    );
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      parts.push(result.value);
    }
  }
  return parts;
};
