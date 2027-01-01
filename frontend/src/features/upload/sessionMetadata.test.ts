import { describe, expect, it, vi } from 'vitest';
import { matchSessionFiles, metadataFor } from './sessionMetadata';
import { setUploadSourcePath } from './intake';
import { createUploadPauseGate } from './pauseGate';

describe('upload recovery', () => {
  it('matches the original path and identity, preserves server checkpoints, and never stores URLs', async () => {
    const original = new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    setUploadSourcePath(original, '/shoot/photo.jpg');
    const entry = metadataFor({ file: original, filename: 'photo (1).jpg', client_upload_id: 'upload-1', photo_id: 'p1', transferred: true, presigned_data: { url: 'private', headers: {} } });
    const wrong = new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    setUploadSourcePath(wrong, '/other/photo.jpg');
    expect(await matchSessionFiles([entry], [wrong])).toBeNull();
    expect(await matchSessionFiles([entry], [original, original])).toBeNull();
    expect(await matchSessionFiles([entry], [wrong, original])).toEqual([{ file: original, filename: 'photo (1).jpg', client_upload_id: 'upload-1', photo_id: 'p1', transferred: true, accepted: undefined }]);
    expect(JSON.stringify(entry)).not.toContain('private');
  });
});

describe('upload pause gate', () => {
  it('waits offline indefinitely and does not resume a manual pause when connection returns', async () => {
    vi.useFakeTimers();
    try {
      const gate = createUploadPauseGate();
      gate.setOffline(true);
      let resumed = false;
      const waiting = gate.control.waitUntilResumed().then(() => { resumed = true; });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(resumed).toBe(false);
      gate.setManual(true);
      gate.setOffline(false);
      await Promise.resolve();
      expect(resumed).toBe(false);
      gate.setManual(false);
      await waiting;
      expect(resumed).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('cancels a paused waiter without unlocking the remaining queue', async () => {
    const gate = createUploadPauseGate();
    gate.setManual(true);
    const controller = new AbortController();
    const pending = gate.control.waitUntilResumed(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(gate.control.paused()).toBe(true);
    gate.setManual(false);
    await gate.control.waitUntilResumed();
  });
});
