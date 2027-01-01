import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadWorkspace } from '../../../components/upload/UploadWorkspace';
import { readUploadSession, createUploadCheckpointWriter } from '../../../features/upload/sessionMetadata';
import { photoService } from '../../../services/photoService';
import { galleryService } from '../../../services/galleryService';
import { projectService } from '../../../services/projectService';
import { api } from '../../../lib/api';
import { ApiError } from '../../../lib/errorHandling';
import { useAuthStore } from '../../../stores/authStore';
import type { GalleryDetail } from '../../../types';

vi.mock('../../../features/upload/sessionMetadata', () => ({
  readUploadSession: vi.fn(),
  createUploadCheckpointWriter: vi.fn(),
  matchSessionFiles: vi.fn(),
}));
vi.mock('../../../services/photoService', () => ({ photoService: { discardUploadSession: vi.fn() } }));
vi.mock('../../../lib/api', () => ({ api: { get: vi.fn(), delete: vi.fn() } }));
vi.mock('../../../lib/demoMode', () => ({ isDemoModeEnabled: () => false }));
vi.mock('../../../services/demoService', () => ({ getDemoService: vi.fn() }));

const files = [{ name: 'photo.jpg', filename: 'photo.jpg', type: 'image/jpeg', size: 3, lastModified: 0, sourcePath: '', photo_id: 'photo-1' }];
const saved = { owner: 'owner:test', galleryId: 'gallery-1', projectId: 'project-1', galleryName: 'Session gallery', files };
const replace = vi.fn().mockResolvedValue(undefined);
const recoveryPanel = () => screen.queryByRole('region', { name: 'Recover upload' });

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'test' } as never });
  vi.mocked(readUploadSession).mockResolvedValue(saved);
  vi.mocked(createUploadCheckpointWriter).mockReturnValue({ replace, update: vi.fn().mockResolvedValue(undefined) });
  vi.mocked(api.get).mockResolvedValue({ data: { id: 'gallery-1', project_id: 'project-1' } as GalleryDetail });
  vi.mocked(api.delete).mockResolvedValue(undefined);
});

describe('UploadWorkspace recovery', () => {
  it('retains recovery if discarding reservations fails, then clears it after retry', async () => {
    vi.mocked(photoService.discardUploadSession).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    render(<UploadWorkspace ownerId="test"><div>Gallery</div></UploadWorkspace>);
    await user.click(await screen.findByRole('button', { name: 'Discard upload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not discard this upload');
    expect(replace).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Discard upload' }));
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(photoService.discardUploadSession).toHaveBeenCalledWith('gallery-1', files);
    expect(replace).toHaveBeenCalledWith(null);
  });
  it('retains recovery on a failed destination check but clears a missing gallery on resume', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new ApiError(404, 'missing'));
    render(<UploadWorkspace ownerId="test"><div>Gallery</div></UploadWorkspace>);
    const panel = await screen.findByRole('region', { name: 'Recover upload' });
    const input = panel.querySelector('input[type="file"]')!;
    const selection = { target: { files: [new File(['abc'], 'photo.jpg', { type: 'image/jpeg' })] } };
    fireEvent.change(input, selection);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the upload destination');
    expect(replace).not.toHaveBeenCalled();
    fireEvent.change(input, selection);
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(replace).toHaveBeenCalledWith(null);
  });


  it.each(['gallery', 'project'] as const)('clears matching recovery only after a successful %s delete', async (kind) => {
    render(<UploadWorkspace ownerId="test"><div>Gallery</div></UploadWorkspace>);
    await screen.findByRole('region', { name: 'Recover upload' });
    const remove = kind === 'gallery' ? galleryService.deleteGallery : projectService.deleteProject;
    await act(async () => { await remove('other'); });
    expect(recoveryPanel()).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
    vi.mocked(api.delete).mockRejectedValueOnce(new ApiError(500, 'failed'));
    await expect(remove(`${kind}-1`)).rejects.toMatchObject({ statusCode: 500 });
    expect(recoveryPanel()).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
    await act(async () => { await remove(`${kind}-1`); });
    expect(recoveryPanel()).not.toBeInTheDocument();
    expect(replace).toHaveBeenCalledWith(null);
  });

  it('clears legacy recovery when a deleted project made its gallery unavailable', async () => {
    vi.mocked(readUploadSession).mockResolvedValue({ ...saved, projectId: undefined });
    render(<UploadWorkspace ownerId="test"><div>Gallery</div></UploadWorkspace>);
    await screen.findByRole('region', { name: 'Recover upload' });
    await act(async () => { await projectService.deleteProject('other'); });
    expect(recoveryPanel()).toBeVisible();
    vi.mocked(api.get).mockRejectedValueOnce(new ApiError(404, 'Gallery not found'));
    await act(async () => { await projectService.deleteProject('project-1'); });
    expect(recoveryPanel()).not.toBeInTheDocument();
    expect(replace).toHaveBeenCalledWith(null);
  });

  it('discards recovery when the destination is already unavailable', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new ApiError(404, 'Gallery not found'));
    render(<UploadWorkspace ownerId="test"><div>Gallery</div></UploadWorkspace>);
    await userEvent.click(await screen.findByRole('button', { name: 'Discard upload' }));
    await waitFor(() => expect(recoveryPanel()).not.toBeInTheDocument());
    expect(photoService.discardUploadSession).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith(null);
  });
});
