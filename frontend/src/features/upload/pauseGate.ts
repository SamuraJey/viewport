import type { UploadControl } from '../../types';

/** Manual and connectivity pauses are independent; confirmation only waits for connectivity. */
export function createUploadPauseGate() {
  let manual = false;
  let offline = typeof navigator !== 'undefined' && !navigator.onLine;
  const waiters = new Set<() => void>();
  const paused = () => manual || offline;
  const release = () => {
    for (const wake of waiters) wake();
  };
  const wait = (blocked: () => boolean, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      waiters.delete(wake);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const wake = () => {
      if (blocked()) return;
      cleanup();
      resolve();
    };
    if (signal?.aborted) abort();
    else if (!blocked()) wake();
    else {
      waiters.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
    }
  });
  const isOffline = () => offline;
  const control: UploadControl = {
    paused,
    offline: isOffline,
    waitUntilResumed: (signal) => wait(paused, signal),
    waitUntilOnline: (signal) => wait(isOffline, signal),
  };
  return {
    control,
    setManual(value: boolean) { manual = value; release(); },
    setOffline(value: boolean) { offline = value; release(); },
  };
}
