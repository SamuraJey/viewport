import { ApiError, parseRetryAfter } from '../lib/errorHandling';
import type { UploadControl, UploadPreparedFile } from '../types';

export const uploadCancelled = () => new Error('Upload cancelled');

export const waitForUploadResume = async (control?: UploadControl, signal?: AbortSignal) => {
  if (signal?.aborted) throw uploadCancelled();
  while (control?.paused()) {
    await control.waitUntilResumed(signal);
    if (signal?.aborted) throw uploadCancelled();
  }
};

export const waitForUploadOnline = async (control?: UploadControl, signal?: AbortSignal) => {
  if (signal?.aborted) throw uploadCancelled();
  while (control?.offline?.() && control.waitUntilOnline) {
    await control.waitUntilOnline(signal);
    if (signal?.aborted) throw uploadCancelled();
  }
};

const retryDelay = (attempt: number) => 200 * 2 ** attempt * (0.5 + Math.random());

export const waitForUploadDelay = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return Promise.reject(uploadCancelled());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(uploadCancelled());
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
};

export type ObserveUploadRateLimit = (error: ApiError) => () => void;

export const waitForUploadRetry = async (
  attempt: number, error?: ApiError, signal?: AbortSignal, observeRateLimit?: ObserveUploadRateLimit,
) => {
  const clear = error?.statusCode === 429 ? observeRateLimit?.(error) : undefined;
  try {
    let delay = Math.max(retryDelay(attempt), (error?.retryAfterSeconds ?? 0) * 1000);
    // Browser timers truncate larger delays; preserve the server's minimum.
    while (delay > 2_147_483_647) {
      await waitForUploadDelay(2_147_483_647, signal);
      delay -= 2_147_483_647;
    }
    await waitForUploadDelay(delay, signal);
  } finally {
    clear?.();
  }
};

export class PutError extends ApiError {
  readonly expired: boolean;

  constructor(message: string, status = 0, expired = false, retryAfter?: string | null) {
    super(status, message, undefined, parseRetryAfter(retryAfter));
    this.expired = expired;
  }
}

export const uploadStatus = (error: unknown): number | undefined =>
  error instanceof ApiError ? error.statusCode : undefined;

export const isTransientUploadStatus = (status?: number): boolean =>
  status === undefined || status === 0 || status === 408 || status === 429 ||
  status === 500 || status === 502 || status === 503 || status === 504;

const IMAGE_STALL_MS = 30_000;

export const putImage = (
  signed: NonNullable<UploadPreparedFile['presigned_data']>,
  file: File,
  progress: (bytes: number) => void,
  signal: AbortSignal,
): Promise<void> => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  let timer: ReturnType<typeof setTimeout>;
  let highWater = 0;
  let settled = false;
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    if (error) reject(error);
    else resolve();
  };
  const cancel = () => {
    finish(uploadCancelled());
    xhr.abort();
  };
  const armWatchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      finish(new PutError('S3 upload timed out'));
      xhr.abort();
    }, IMAGE_STALL_MS);
  };
  if (signal.aborted) {
    finish(uploadCancelled());
    return;
  }
  signal.addEventListener('abort', cancel, { once: true });
  xhr.upload.addEventListener('progress', ({ loaded }) => {
    if (!settled && loaded > highWater) {
      highWater = loaded;
      armWatchdog();
      progress(loaded);
    }
  });
  xhr.addEventListener('load', () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      finish();
      return;
    }
    const expired = (xhr.status === 400 || xhr.status === 403) &&
      /ExpiredToken|RequestExpired|Request has expired/i.test(xhr.responseText ?? '');
    finish(new PutError(`S3 upload failed: ${xhr.status}`, xhr.status, expired, xhr.getResponseHeader('Retry-After')));
  });
  xhr.addEventListener('error', () => finish(new PutError('S3 upload network error')));
  xhr.addEventListener('abort', () => finish(new PutError('S3 upload aborted')));
  try {
    xhr.open('PUT', signed.url);
    for (const [header, value] of Object.entries(signed.headers)) {
      if (header.toLowerCase() !== 'content-length') xhr.setRequestHeader(header, value);
    }
    armWatchdog();
    xhr.send(file);
  } catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
  }
});
