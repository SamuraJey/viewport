import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAppearancePreview } from '../../features/appearance/useAppearancePreview';
import { appearanceService } from '../../services/appearanceService';
import type { AppearancePreview } from '../../types/appearance';

vi.mock('../../services/appearanceService', () => ({ appearanceService: { getPreview: vi.fn() } }));

const page = (id: string): AppearancePreview => ({
  title: id, date: '', photographer: '', cover: null, automatic_cover: null,
  galleries: [], active_gallery_id: id, total_photos: 101,
  photos: [{ photo_id: id, full_url: id, thumbnail_url: id }],
});

it('rejects late pages after switching tabs and keeps the current page on retry', async () => {
  const late = Promise.withResolvers<AppearancePreview>();
  const fetch = vi.mocked(appearanceService.getPreview)
    .mockResolvedValueOnce(page('first')).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(page('second')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page('last'));
  const { result } = renderHook(() => useAppearancePreview('project', 'book'));
  await waitFor(() => expect(result.current.preview?.title).toBe('first'));
  act(() => { void result.current.load(); });
  act(() => result.current.setGalleryId('second'));
  await waitFor(() => expect(result.current.preview?.title).toBe('second'));
  await act(async () => late.resolve(page('stale')));
  await act(result.current.load);
  expect(result.current.failed).toBe(true);
  expect(result.current.preview?.photos).toEqual(page('second').photos);
  await act(result.current.load);
  expect(fetch).toHaveBeenLastCalledWith('project', 'book', {gallery_id: 'second', offset: 100});
  expect(result.current.preview?.photos.map(p => p.photo_id)).toEqual(['second','last']);
  expect(result.current.hasMore).toBe(false);
});
