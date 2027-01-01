import { AxiosError } from 'axios';
import { ApiError, handleApiError } from '../lib/errorHandling';
import type { ZipWait } from '../types/download';

const WAIT_LIMIT_MS = 90_000;

type Preflight = (id: string, cancel: boolean, signal?: AbortSignal) => Promise<boolean>;

// This only delays metadata requests; the browser handles the actual attachment.
const waitForRetry = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });

// Axios can be waiting on shared authentication even after its request signal aborts.
const awaitPreflight = async (request: Promise<boolean>, signal: AbortSignal): Promise<boolean> => {
  let rejectOnAbort!: (reason: unknown) => void;
  // The app targets ES2022, so Promise.withResolvers is not available here.
  const aborted = new Promise<never>((_, reject) => { rejectOnAbort = reject; });
  const abort = () => rejectOnAbort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([request, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
};

export const withZipAdmission = async (
  wait: ZipWait,
  preflight: Preflight,
  start: (id?: string) => void,
): Promise<void> => {
  wait.signal.throwIfAborted();
  const id = crypto.randomUUID();
  const controller = new AbortController();
  const { signal } = controller;
  const timeoutError = new ApiError(408, 'The ZIP wait timed out. Try downloading again.');
  const deadline = performance.now() + WAIT_LIMIT_MS;
  const timeout = setTimeout(() => controller.abort(timeoutError), WAIT_LIMIT_MS);
  const cancel = () => controller.abort(wait.signal.reason);
  wait.signal.addEventListener('abort', cancel, { once: true });
  let started = false;
  let reservedOrQueued = false;
  let outcomeUnknown = false;
  try {
    for (;;) {
      if (performance.now() >= deadline) controller.abort(timeoutError);
      signal.throwIfAborted();
      let local: boolean;
      try {
        outcomeUnknown = true;
        local = await awaitPreflight(preflight(id, false, signal), signal);
        outcomeUnknown = false;
      } catch (error) {
        signal.throwIfAborted();
        const response = error instanceof AxiosError ? error.response : undefined;
        // An unmarked 503 may follow an ambiguous reservation write.
        outcomeUnknown = !response || (response.status === 503 && response.headers['x-zip-queue'] !== 'waiting');
        if (!response || (response.status !== 429 && response.status !== 503)) throw error;
        const seconds = Number(response.headers['retry-after']);
        const queued = response.headers['x-zip-queue'] === 'waiting';
        if (queued) reservedOrQueued = true;
        if (!queued || !Number.isSafeInteger(seconds) || seconds <= 0) {
          if (response.status === 503) throw handleApiError(error);
          throw error;
        }
        wait.onWaiting();
        signal.throwIfAborted();
        await waitForRetry(Math.min(seconds * 1000, Math.max(0, deadline - performance.now())), signal);
        continue;
      }
      if (local && reservedOrQueued) {
        throw new ApiError(503, 'Your ZIP could not start. Try downloading again.');
      }
      reservedOrQueued = !local;
      if (performance.now() >= deadline) controller.abort(timeoutError);
      signal.throwIfAborted();
      start(local ? undefined : id);
      started = true;
      return;
    }
  } finally {
    clearTimeout(timeout);
    wait.signal.removeEventListener('abort', cancel);
    if (!started && (reservedOrQueued || outcomeUnknown)) {
      void preflight(id, true).catch(() => { /* Backend expiry handles lost cancels. */ });
    }
  }
};
