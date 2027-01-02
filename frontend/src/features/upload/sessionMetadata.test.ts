import { describe, expect, it, vi } from 'vitest';
import { matchPartialSessionFiles, metadataFor, rememberResizedSource } from './sessionMetadata';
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
    expect(await matchPartialSessionFiles([entry], [wrong])).toEqual({ files: [], prepared: null });
    expect(await matchPartialSessionFiles([entry], [original, original])).toEqual({ files: [], prepared: null });
    expect((await matchPartialSessionFiles([entry], [wrong, original])).prepared).toMatchObject([{ file: original, filename: 'photo (1).jpg', client_upload_id: 'upload-1', photo_id: 'p1', transferred: true }]);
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

    const foreign = image();
    setUploadSourcePath(foreign, '/other/photo.jpg');
    const partial = await matchPartialSessionFiles(entries, [foreign, individual, folder]);
    expect(partial).toEqual({ files: [individual, folder], prepared: null });
    const { prepared } = await matchPartialSessionFiles(entries, [image(), lastPick, foreign], partial.files);
    expect(prepared?.map(({ file, filename }) => [file, filename])).toEqual([
      [individual, 'photo.jpg'], [folder, 'photo (1).jpg'], [lastPick, 'second.jpg'],
    ]);
  });

  it('matches a saved pathless file to a unique drag after reserving exact paths', async () => {
    const photo = () => new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const dragged = photo();
    const exact = photo();
    setUploadSourcePath(dragged, '/photo.jpg');
    setUploadSourcePath(exact, '/shoot/photo.jpg');
    const entries = [metadataFor({ file: photo(), filename: 'plain.jpg' }), metadataFor({ file: exact, filename: 'exact.jpg' })];

    const { prepared } = await matchPartialSessionFiles(entries, [exact, dragged]);
    expect(prepared?.[0].file).toBe(dragged);
    expect(prepared?.[1].file).toBe(exact);
  });

  it('retains a verified fallback through a later ambiguous pick without accepting initial ambiguity', async () => {
    const photo = (content: string) => new File([content], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const first = photo('aaa');
    const other = photo('bbb');
    setUploadSourcePath(first, '/A/photo.jpg');
    setUploadSourcePath(other, '/B/photo.jpg');
    const companion = new File(['keep'], 'keep.jpg');
    const entries = [metadataFor({ file: photo('aaa'), filename: 'photo.jpg' }), metadataFor({ file: companion, filename: 'keep.jpg' })];

    expect(await matchPartialSessionFiles(entries, [first, other])).toEqual({ files: [], prepared: null });
    const initial = await matchPartialSessionFiles(entries, [first]);
    const ambiguous = await matchPartialSessionFiles(entries, [other], initial.files);
    expect(ambiguous.files).toHaveLength(1);
    expect(ambiguous.files[0]).toBe(first);
    expect(ambiguous.prepared).toBeNull();

    const { prepared } = await matchPartialSessionFiles(entries, [companion], ambiguous.files);
    expect(prepared?.[0].file).toBe(first);
    expect(prepared?.[1].file).toBe(companion);

    const exact = photo('aaa');
    const withExact = await matchPartialSessionFiles(entries, [exact, companion], ambiguous.files);
    expect(withExact.prepared?.[0].file).toBe(exact);
  });

  it('does not resize a verified partial pick again when the remaining file arrives', async () => {
    const original = new File(['original'], 'photo.jpg');
    const savedDerivative = new File(['resized'], 'photo.jpg', { lastModified: 10 });
    await rememberResizedSource(original, savedDerivative);
    const companion = new File(['keep'], 'keep.jpg');
    const entries = [metadataFor({ file: savedDerivative, filename: 'photo.jpg' }), metadataFor({ file: companion, filename: 'keep.jpg' })];
    const verified = new File(['resized'], 'photo.jpg', { lastModified: 10 });
    const resize = vi.spyOn(imageResize, 'resizeImageForUpload').mockResolvedValueOnce(verified);
    try {
      const partial = await matchPartialSessionFiles(entries, [original]);
      expect(partial).toEqual({ files: [original], prepared: null });
      const { prepared } = await matchPartialSessionFiles(entries, [companion], partial.files);
      expect(prepared?.[0].file).toBe(verified);
      expect(resize).toHaveBeenCalledTimes(1);
    } finally { resize.mockRestore(); }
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
      const { prepared } = await matchPartialSessionFiles([entry], [image('original')]);
      expect(prepared?.[0].file).toBe(derivative);
      expect(metadataFor(prepared![0]).sourcePath).toBe('photo.jpg');
      const genuine = new File(['keep'], 'keep.jpg');
      const other = metadataFor({ file: genuine, filename: 'keep.jpg' });
      expect(await matchPartialSessionFiles([entry, other], [image('original'), genuine])).toEqual({ files: [genuine], prepared: null });
    } finally { resize.mockRestore(); }
  });

  it('rejects fallback when multiple original or selected files have indistinguishable identities', async () => {
    const image = () => new File(['abc'], 'photo.jpg', { type: 'image/jpeg', lastModified: 10 });
    const first = image();
    const second = image();
    setUploadSourcePath(first, '/first/photo.jpg');
    setUploadSourcePath(second, '/second/photo.jpg');
    const entries = [metadataFor({ file: first, filename: 'photo.jpg' }), metadataFor({ file: second, filename: 'photo (1).jpg' })];

    const genuine = new File(['keep'], 'keep.jpg');
    const other = metadataFor({ file: genuine, filename: 'keep.jpg' });
    expect(await matchPartialSessionFiles([...entries, other], [image(), genuine])).toEqual({ files: [genuine], prepared: null });
    expect(await matchPartialSessionFiles([entries[0], other], [image(), image(), genuine])).toEqual({ files: [genuine], prepared: null });
    const pathless = metadataFor({ file: image(), filename: 'photo.jpg' });
    expect(await matchPartialSessionFiles([pathless, other], [first, second, genuine])).toEqual({ files: [genuine], prepared: null });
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
    expect((await matchPartialSessionFiles([entry], [file])).prepared?.[0]).toMatchObject({
      upload_mode: 'multipart', client_upload_id: 'request', photo_id: 'photo', upload_id: 'multipart',
      transferred: true, accepted: false,
      parts_etags: [{ PartNumber: 1, ETag: 'part-one' }],
    });

    const uncertain = metadataFor({ file, filename: 'take.mp4', client_upload_id: 'pending-request', presignPending: true });
    expect((await matchPartialSessionFiles([uncertain], [file])).prepared?.[0]).toMatchObject({ client_upload_id: 'pending-request', presignPending: true });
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
