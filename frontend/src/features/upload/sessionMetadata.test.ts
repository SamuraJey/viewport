import { describe, expect, it, vi } from 'vitest';
import { matchSessionFiles, metadataFor, rememberResizedSource } from './sessionMetadata';
import { setUploadSourcePath } from './intake';
import { createUploadPauseGate } from './pauseGate';
import * as imageResize from '../../lib/imageResize';

describe('upload recovery', () => {
  it('matches the original path and identity, preserves server checkpoints, and never stores URLs', async () => {
    const original = new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    setUploadSourcePath(original, '/shoot/photo.jpg');
    const entry = metadataFor({ file: original, filename: 'photo (1).jpg', client_upload_id: 'upload-1', photo_id: 'p1', transferred: true, presigned_data: { url: 'private', headers: {} } });
    const wrong = new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    setUploadSourcePath(wrong, '/other/photo.jpg');
    expect(await matchSessionFiles([entry], [wrong])).toBeNull();
    expect(await matchSessionFiles([entry], [original, original])).toBeNull();
    expect(await matchSessionFiles([entry], [wrong, original])).toMatchObject([{ file: original, filename: 'photo (1).jpg', client_upload_id: 'upload-1', photo_id: 'p1', transferred: true }]);
    expect(JSON.stringify(entry)).not.toContain('private');
  });

  it('matches individual picks with no path alongside exact folder matches', async () => {
    const image = () => new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const dragged = image();
    setUploadSourcePath(dragged, '/photo.jpg');
    const folder = image();
    setUploadSourcePath(folder, '/shoot/photo.jpg');
    const individual = image();
    const lastPick = new File(['def'], 'second.jpg', { type: 'image/jpeg', lastModified: 20 });
    const entries = [
      metadataFor({ file: dragged, filename: 'photo.jpg' }),
      metadataFor({ file: folder, filename: 'photo (1).jpg' }),
      metadataFor({ file: lastPick, filename: 'second.jpg' }),
    ];

    expect(await matchSessionFiles(entries, [individual, folder])).toBeNull();
    const matched = await matchSessionFiles(entries, [individual, folder, lastPick]);
    expect(matched?.map(({ file, filename }) => [file, filename])).toEqual([
      [individual, 'photo.jpg'], [folder, 'photo (1).jpg'], [lastPick, 'second.jpg'],
    ]);
  });

  it('restores a resized drag from an individual pick only if the derivative still matches', async () => {
    const image = (contents: string) => new File([contents], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const original = image('original');
    setUploadSourcePath(original, '/photo.jpg');
    const savedDerivative = image('resized');
    setUploadSourcePath(savedDerivative, '/photo.jpg');
    await rememberResizedSource(original, savedDerivative);
    const entry = metadataFor({ file: savedDerivative, filename: 'photo.jpg', transferred: true });

    const derivative = image('resized');
    const resize = vi.spyOn(imageResize, 'resizeImageForUpload').mockResolvedValueOnce(derivative).mockResolvedValueOnce(image('changed'));
    try {
      const matched = await matchSessionFiles([entry], [image('original')]);
      expect(matched?.[0].file).toBe(derivative);
      expect(metadataFor(matched![0]).sourcePath).toBe('photo.jpg');
      expect(await matchSessionFiles([entry], [image('original')])).toBeNull();
    } finally { resize.mockRestore(); }
  });

  it('rejects fallback when multiple original or selected files have indistinguishable identities', async () => {
    const image = () => new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const first = image();
    const second = image();
    setUploadSourcePath(first, '/first/photo.jpg');
    setUploadSourcePath(second, '/second/photo.jpg');
    const entries = [metadataFor({ file: first, filename: 'photo.jpg' }), metadataFor({ file: second, filename: 'photo (1).jpg' })];

    expect(await matchSessionFiles(entries, [image(), image()])).toBeNull();
    expect(await matchSessionFiles(entries.slice(0, 1), [image(), image()])).toBeNull();
  });

  it('retains the reservation and uploaded parts for an unsettled video without storing credentials', async () => {
    const file = new File(['video'], 'take.mp4', { type: 'video/mp4', lastModified: 10 });
    const entry = metadataFor({
      file, filename: 'take.mp4', upload_mode: 'multipart', client_upload_id: 'request',
      transferred: true, accepted: false,
      photo_id: 'photo', upload_id: 'multipart', parts_etags: [{ PartNumber: 1, ETag: 'part-one' }],
      presigned_data: { url: 'private', headers: { Authorization: 'token' } },
    });

    expect(JSON.stringify(entry)).not.toMatch(/private|Authorization|token|presigned_data|"file"/);
    expect((await matchSessionFiles([entry], [file]))?.[0]).toMatchObject({
      upload_mode: 'multipart', client_upload_id: 'request', photo_id: 'photo', upload_id: 'multipart',
      transferred: true, accepted: false,
      parts_etags: [{ PartNumber: 1, ETag: 'part-one' }],
    });

    const uncertain = metadataFor({ file, filename: 'take.mp4', client_upload_id: 'pending-request', presignPending: true });
    expect((await matchSessionFiles([uncertain], [file]))?.[0]).toMatchObject({ client_upload_id: 'pending-request', presignPending: true });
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
