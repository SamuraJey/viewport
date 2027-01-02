import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { useContext, useEffect } from 'react';
import { UploadWorkspace, UploadWorkspaceContext } from '../../../components/upload/UploadWorkspace';
import { readUploadRecovery, createUploadCheckpointWriter } from '../../../features/upload/sessionMetadata';
import { photoService } from '../../../services/photoService';
import { galleryService } from '../../../services/galleryService';
import { projectService } from '../../../services/projectService';
import { api } from '../../../lib/api';
import { ApiError } from '../../../lib/errorHandling';
import { useAuthStore } from '../../../stores/authStore';
import type { GalleryDetail, UploadControl } from '../../../types';

vi.mock('../../../features/upload/sessionMetadata', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../features/upload/sessionMetadata')>(),
  readUploadRecovery: vi.fn(),
  createUploadCheckpointWriter: vi.fn(),
}));
vi.mock('../../../services/photoService', () => ({ photoService: { discardUploadSession: vi.fn(), uploadPhotosPresigned: vi.fn() } }));
vi.mock('../../../lib/api', () => ({ api: { get: vi.fn(), delete: vi.fn() } }));
vi.mock('../../../lib/demoMode', () => ({ isDemoModeEnabled: () => false }));
vi.mock('../../../services/demoService', () => ({ getDemoService: vi.fn() }));

const files = [{ name: 'photo.jpg', filename: 'photo.jpg', type: 'image/jpeg', size: 3, lastModified: 0, sourcePath: '', photo_id: 'photo-1' }];
const saved = { owner: 'owner:test', sessionId: 'saved', galleryId: 'gallery-1', projectId: 'project-1', galleryName: 'Session gallery', files };
const begin = vi.fn().mockResolvedValue(true);
const clear = vi.fn().mockResolvedValue('cleared');
const update = vi.fn().mockResolvedValue(undefined);
const flush = vi.fn().mockResolvedValue('checkpoint-2');
const refresh = vi.fn();
const recoveryPanel = () => screen.queryByRole('region', { name: 'Recover upload' });
const original = (name = 'photo.jpg') => new File(['abc'], name, { type: 'image/jpeg', lastModified: 0 });
const missing = () => new AxiosError('Not found', 'ERR_BAD_REQUEST', undefined, undefined, {
  status: 404, statusText: 'Not Found', headers: {}, config: { headers: new AxiosHeaders() }, data: { detail: 'Gallery not found' },
});

function Gallery() {
  const workspace = useContext(UploadWorkspaceContext)!;
  const subscribe = workspace.subscribe;
  useEffect(() => subscribe('gallery-1', () => {}, refresh), [subscribe]);
  return <button disabled={!workspace.canStage} onClick={() => workspace.stage('gallery-1', 'Session gallery', [], [original()], 'project-1')}>Stage</button>;
}
const mount = () => render(<UploadWorkspace ownerId="test"><Gallery /></UploadWorkspace>);
const select = (file: File) => fireEvent.change(recoveryPanel()!.querySelector('input[type="file"]')!, { target: { files: [file] } });

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'test' } as never });
  vi.mocked(readUploadRecovery).mockResolvedValue({ session: saved, revision: saved.sessionId });
  vi.mocked(createUploadCheckpointWriter).mockReturnValue({ begin, clear, update, flush });
  vi.mocked(api.get).mockResolvedValue({ data: { id: 'gallery-1', project_id: 'project-1' } as GalleryDetail });
  vi.mocked(api.delete).mockResolvedValue(undefined);
});

describe('UploadWorkspace recovery', () => {
  it('retains recovery if discarding reservations fails, then clears it after retry', async () => {
    vi.mocked(photoService.discardUploadSession).mockRejectedValueOnce(new ApiError(429, 'Limited', undefined, 3)).mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: 'Discard upload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Wait at least 3 seconds before trying again.');
    expect(clear).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Discard upload' }));
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(photoService.discardUploadSession).toHaveBeenCalledWith('gallery-1', files, expect.any(AbortSignal));
    expect(clear).toHaveBeenCalledOnce();
  });

  it('aborts a pending discard when its gallery is deleted', async () => {
    vi.mocked(photoService.discardUploadSession).mockImplementationOnce(async (_id, _files, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
    });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Discard upload' }));
    await waitFor(() => expect(photoService.discardUploadSession).toHaveBeenCalledOnce());
    await act(async () => { await galleryService.deleteGallery('gallery-1'); });
    expect(vi.mocked(photoService.discardUploadSession).mock.calls[0][2]?.aborted).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(recoveryPanel()).not.toBeInTheDocument();
  });

  it('retains recovery on a network failure but clears a real Axios 404 on resume', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK')).mockRejectedValueOnce(missing());
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    select(original());
    expect(await screen.findByRole('alert')).toHaveTextContent('Network Error');
    expect(clear).not.toHaveBeenCalled();
    select(original());
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(clear).toHaveBeenCalledOnce();
  });

  it.each(['gallery', 'project'] as const)('clears matching recovery only after a successful %s delete', async (kind) => {
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    const remove = kind === 'gallery' ? galleryService.deleteGallery : projectService.deleteProject;
    await act(async () => { await remove('other'); });
    expect(recoveryPanel()).toBeVisible();
    expect(clear).not.toHaveBeenCalled();
    vi.mocked(api.delete).mockRejectedValueOnce(new ApiError(500, 'failed'));
    await expect(remove(`${kind}-1`)).rejects.toMatchObject({ statusCode: 500 });
    expect(recoveryPanel()).toBeVisible();
    expect(clear).not.toHaveBeenCalled();
    if (kind === 'project') vi.mocked(api.get).mockRejectedValueOnce(missing());
    await act(async () => { await remove(`${kind}-1`); });
    expect(recoveryPanel()).not.toBeInTheDocument();
    expect(clear).toHaveBeenCalledOnce();
  });

  it.each(['project-1', undefined])('checks the actual gallery after a project move, even with saved project %s', async (projectId) => {
    vi.mocked(readUploadRecovery).mockResolvedValue({ session: { ...saved, projectId }, revision: saved.sessionId });
    vi.mocked(api.get).mockResolvedValueOnce({ data: { id: 'gallery-1', project_id: 'project-2' } });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    await act(async () => { await projectService.deleteProject('project-1'); });
    expect(recoveryPanel()).toBeVisible();
    vi.mocked(api.get).mockRejectedValueOnce(missing());
    await act(async () => { await projectService.deleteProject('project-2'); });
    expect(recoveryPanel()).not.toBeInTheDocument();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('discards recovery when the destination is already unavailable', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(missing());
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Discard upload' }));
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(photoService.discardUploadSession).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('does not settle another tab’s reservations after losing the claim', async () => {
    begin.mockResolvedValueOnce(false);
    vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: saved, revision: saved.sessionId })
      .mockResolvedValueOnce({ session: { ...saved, galleryName: 'Other tab', sessionId: 'newer' }, revision: 'newer' });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Discard upload' }));
    expect(await screen.findByText(/Other tab/)).toBeVisible();
    expect(photoService.discardUploadSession).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it('does not start a recovered upload after another tab wins the claim', async () => {
    begin.mockResolvedValueOnce(false);
    vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: saved, revision: saved.sessionId })
      .mockResolvedValueOnce({ session: { ...saved, galleryName: 'Other tab', sessionId: 'newer' }, revision: 'newer' });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    select(original());
    await userEvent.click(await screen.findByRole('button', { name: 'Resume upload' }));
    expect(await screen.findByText(/Other tab/)).toBeVisible();
    expect(photoService.uploadPhotosPresigned).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it('rejects ambiguous picks and allows a clean reselection', async () => {
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    fireEvent.change(recoveryPanel()!.querySelector('input[type="file"]')!, { target: { files: [original(), original()] } });
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Resume upload' })).not.toBeInTheDocument();
    select(original());
    expect(await screen.findByRole('button', { name: 'Resume upload' })).toBeEnabled();
  });

  it('accumulates separate selections and retains recovery when closing before starting', async () => {
    const second = { ...files[0], name: 'second.jpg', filename: 'second.jpg', photo_id: 'photo-2' };
    vi.mocked(readUploadRecovery).mockResolvedValue({ session: { ...saved, files: [...files, second] }, revision: saved.sessionId });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    fireEvent.change(recoveryPanel()!.querySelector('input[type="file"]')!, { target: { files: [original(), original('foreign.jpg')] } });
    expect(await screen.findByText(/1 of 2 files selected/)).toBeVisible();
    select(original('wrong.jpg'));
    await screen.findByRole('alert');
    expect(screen.getByText(/1 of 2 files selected/)).toBeVisible();
    select(original('second.jpg'));
    await userEvent.click(await screen.findByRole('button', { name: 'Close upload dialog' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Close' }));
    expect(await screen.findByRole('region', { name: 'Recover upload' })).toBeVisible();
    expect(begin).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it('does not open storage again when the original IndexedDB request is blocked', async () => {
    vi.mocked(readUploadRecovery).mockRejectedValueOnce(new Error('blocked'));
    vi.mocked(photoService.uploadPhotosPresigned).mockImplementationOnce(async (_gallery, [item], _progress, _signal, control) => {
      control?.onSettled?.();
      return { total_files: 1, successful_uploads: 1, failed_uploads: 0, results: [{ filename: item.filename, success: true }] };
    });
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stage' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Stage' }));
    expect(await screen.findByText(/Upload recovery is unavailable/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByRole('button', { name: 'Done' })).toBeEnabled();
    expect(createUploadCheckpointWriter).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed transferred ID after Done', async () => {
    vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: saved, revision: 'checkpoint-1' })
      .mockResolvedValueOnce({ session: { ...saved, files: [{ ...files[0], transferred: true }] }, revision: 'checkpoint-2' });
    vi.mocked(photoService.uploadPhotosPresigned).mockImplementationOnce(async (_gallery, [item], _progress, _signal, control) => {
      item.transferred = true;
      control?.onCheckpoint?.([item]);
      control?.onSettled?.();
      return { total_files: 1, successful_uploads: 0, failed_uploads: 1, results: [{ filename: item.filename, success: false, error: 'unknown' }] };
    });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    select(original());
    await userEvent.click(await screen.findByRole('button', { name: 'Resume upload' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('region', { name: 'Recover upload' })).toBeVisible();
    expect(clear).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].get(0)).toMatchObject({ photo_id: 'photo-1', transferred: true });
    await userEvent.click(screen.getByRole('button', { name: 'Discard upload' }));
    expect(begin.mock.calls[0][1]).toBe('checkpoint-1');
    expect(begin).toHaveBeenLastCalledWith(expect.anything(), 'checkpoint-2');
  });

  it('clears an observed recovery with the checkpoint revision, not the session ID', async () => {
    vi.mocked(readUploadRecovery).mockResolvedValue({ session: saved, revision: 'checkpoint-1' });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    await act(async () => { await galleryService.deleteGallery('gallery-1'); });
    expect(clear).toHaveBeenCalledWith('checkpoint-1');
  });

  it('shows the competing snapshot instead of local reservations when another tab takes over before close', async () => {
    const newer = { ...saved, sessionId: 'newer', galleryName: 'Other tab' };
    vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: saved, revision: 'first' })
      .mockResolvedValueOnce({ session: newer, revision: 'second' });
    vi.mocked(photoService.uploadPhotosPresigned).mockImplementationOnce(async (_gallery, [item], _progress, _signal, callbacks) => {
      item.transferred = true;
      callbacks?.onCheckpoint?.([item]);
      callbacks?.onSettled?.();
      return { total_files: 1, successful_uploads: 0, failed_uploads: 1, results: [{ filename: item.filename, success: false }] };
    });
    mount();
    await screen.findByRole('region', { name: 'Recover upload' });
    select(original());
    await userEvent.click(await screen.findByRole('button', { name: 'Resume upload' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByText(/Other tab/)).toBeVisible();
    expect(clear).not.toHaveBeenCalled();
  });

  it.each(['gallery', 'project', 'project during reload'])('does not revive recovery when the %s is deleted during cancellation settlement', async (kind) => {
    vi.mocked(readUploadRecovery).mockResolvedValue({ session: undefined, revision: undefined });
    if (kind === 'project') vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: undefined, revision: undefined })
      .mockResolvedValueOnce({ session: saved, revision: 'checkpoint-2' });
    let resolveSnapshot!: (snapshot: { session: typeof saved; revision: string }) => void;
    if (kind === 'project during reload') vi.mocked(readUploadRecovery).mockResolvedValueOnce({ session: undefined, revision: undefined })
      .mockReturnValueOnce(new Promise((resolve) => { resolveSnapshot = resolve; }));
    let control!: UploadControl;
    vi.mocked(photoService.uploadPhotosPresigned).mockImplementationOnce(async (_gallery, [item], _progress, signal, callbacks) => {
      control = callbacks!;
      item.photo_id = 'pending';
      control.onCheckpoint?.([item]);
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      return { total_files: 1, successful_uploads: 0, failed_uploads: 0, results: [] };
    });
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stage' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Stage' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Close upload dialog' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Cancel' }));
    let rejectLookup!: (error: Error) => void;
    if (kind !== 'gallery') vi.mocked(api.get).mockReturnValueOnce(new Promise((_resolve, reject) => { rejectLookup = reject; }));
    await act(async () => { await (kind !== 'gallery' ? projectService.deleteProject('project-1') : galleryService.deleteGallery('gallery-1')); });
    await act(async () => { control.onSettled?.(); });
    if (kind !== 'gallery') await act(async () => { rejectLookup(missing()); });
    if (kind === 'project during reload') await act(async () => { resolveSnapshot({ session: saved, revision: 'checkpoint-2' }); });
    expect(clear).toHaveBeenCalledOnce();
    expect(recoveryPanel()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stage' })).toBeEnabled();
  });

  it('refreshes a minimized gallery on acceptance and after cancellation, then clears on settlement', async () => {
    vi.mocked(readUploadRecovery).mockResolvedValue({ session: undefined, revision: undefined });
    let control!: UploadControl;
    vi.mocked(photoService.uploadPhotosPresigned).mockImplementationOnce(async (_gallery, [item], _progress, signal, callbacks) => {
      control = callbacks!;
      item.photo_id = 'p';
      control.onCheckpoint?.([item]);
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      return { total_files: 1, successful_uploads: 0, failed_uploads: 0, results: [] };
    });
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stage' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Stage' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Minimize upload' }));
    await waitFor(() => expect(photoService.uploadPhotosPresigned).toHaveBeenCalledOnce());
    const item = vi.mocked(photoService.uploadPhotosPresigned).mock.calls[0][1][0];
    control.onAccepted?.(item);
    expect(refresh).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Restore upload' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close upload dialog' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, Cancel' }));
    expect(clear).not.toHaveBeenCalled();
    await act(async () => {
      item.accepted = true;
      control.onCheckpoint?.([item]);
      control.onAccepted?.(item);
      control.onSettled?.();
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(clear).toHaveBeenCalledOnce();
  });
});
