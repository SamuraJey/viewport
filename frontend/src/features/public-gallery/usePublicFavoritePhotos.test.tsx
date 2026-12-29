import { StrictMode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/errorHandling';
import { shareLinkService } from '../../services/shareLinkService';
import type { PublicPhoto } from '../../types';
import { usePublicFavoritePhotos, type FavoritePhotosOptions } from './usePublicFavoritePhotos';

vi.mock('../../services/shareLinkService', () => ({
  shareLinkService: { getPublicPhotosByIds: vi.fn() },
}));

const lookup = vi.mocked(shareLinkService.getPublicPhotosByIds);
const photo = (photo_id: string, path = 'remote'): PublicPhoto => ({
  photo_id,
  thumbnail_url: `/${path}/${photo_id}/thumb`,
  full_url: `/${path}/${photo_id}/full`,
});

function controlLookups() {
  const requests: {
    shareId: string;
    ids: string[];
    signal: AbortSignal | undefined;
    resolve: (photos: PublicPhoto[]) => void;
    reject: (error: unknown) => void;
  }[] = [];
  lookup.mockImplementation((shareId, ids, signal) => {
    const { promise, resolve, reject } = Promise.withResolvers<PublicPhoto[]>();
    requests.push({ shareId, ids, signal, resolve, reject });
    return promise;
  });
  return requests;
}

function renderFavorites(overrides: Partial<FavoritePhotosOptions> = {}) {
  let props: FavoritePhotosOptions = {
    enabled: true,
    shareId: 'share',
    sessionId: 'session',
    selectedPhotoIds: ['a', 'b'],
    loadedPhotos: [],
    accessVersion: 0,
    ...overrides,
  };
  const hook = renderHook(usePublicFavoritePhotos, { initialProps: props, wrapper: StrictMode });
  return {
    result: hook.result,
    unmount: hook.unmount,
    update(changes: Partial<FavoritePhotosOptions>) {
      props = { ...props, ...changes };
      hook.rerender(props);
    },
  };
}

const flush = (work?: () => void) => act(async () => { work?.(); });
const idsOf = (photos: PublicPhoto[]) => photos.map(({ photo_id }) => photo_id);

beforeEach(() => {
  lookup.mockReset();
});

describe('usePublicFavoritePhotos', () => {
  it.each([0, 15, 100, 101, 250, 500, 501, 1000])('loads %i selected IDs in batches no larger than 100', async (count) => {
    const ids = Array.from({ length: count }, (_, index) => `photo-${index}`);
    lookup.mockImplementation(async (_share, batch) => [...batch].reverse().map((id) => photo(id)));
    const { result } = renderFavorites({ selectedPhotoIds: ids });
    await flush();

    const batches = lookup.mock.calls.map(([, batch]) => batch);
    expect(batches).toHaveLength(Math.ceil(count / 100));
    expect(batches.every((batch) => batch.length <= 100)).toBe(true);
    expect(batches.flat()).toEqual(ids);
    expect(idsOf(result.current.photos)).toEqual(ids);
    expect(result.current).toMatchObject({ error: null, isLoading: false });
  });

  it('does not fetch or retain favorites while closed and reuses loaded cards only while selected', async () => {
    const requests = controlLookups();
    const a = photo('a', 'gallery');
    const b = photo('b', 'gallery');
    const hook = renderFavorites({ enabled: false, loadedPhotos: [a, b] });
    await flush();
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: false });
    expect(requests).toHaveLength(0);

    await flush(() => hook.update({ enabled: true, selectedPhotoIds: ['a'] }));
    expect(hook.result.current.photos[0]).toBe(a);
    await flush(() => hook.update({ selectedPhotoIds: ['b'], loadedPhotos: [] }));
    expect(requests[0].ids).toEqual(['b']);
    await flush(() => requests[0].resolve([b]));

    await flush(() => hook.update({ selectedPhotoIds: ['b', 'a'] }));
    expect(idsOf(hook.result.current.photos)).toEqual(['b']);
    expect(requests[1].ids).toEqual(['a']);
    await flush(() => hook.update({ enabled: false }));
    expect(requests[1].signal?.aborted).toBe(true);
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: false });
    await flush(() => hook.update({ enabled: true }));
    expect(requests[2].ids).toEqual(['b', 'a']);
    await flush(() => hook.unmount());
    expect(requests[2].signal?.aborted).toBe(true);
  });

  it('shares overlapping requests through comment, order and membership updates', async () => {
    const requests = controlLookups();
    const a = photo('a', 'gallery');
    const b = photo('b', 'gallery');
    const hook = renderFavorites({ loadedPhotos: [a] });
    await flush();
    expect(requests[0].ids).toEqual(['b']);

    await flush(() => hook.update({ selectedPhotoIds: ['a', 'b'], loadedPhotos: [a] }));
    await flush(() => hook.update({ selectedPhotoIds: ['b', 'a'] }));
    expect(requests).toHaveLength(1);
    await flush(() => hook.update({ selectedPhotoIds: ['b', 'c', 'a'], loadedPhotos: [a, b] }));
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests[1].ids).toEqual(['c']);
    expect(hook.result.current.photos).toEqual([b, a]);

    await flush(() => hook.update({ selectedPhotoIds: ['c', 'b'] }));
    await flush(() => requests[0].resolve([photo('b'), photo('a')]));
    await flush(() => requests[1].resolve([photo('c')]));
    expect(hook.result.current.photos).toEqual([photo('c'), b]);
    expect(requests).toHaveLength(2);
  });

  it('does not keep responses for removed favorites or show a spinner for removed work', async () => {
    const requests = controlLookups();
    const hook = renderFavorites({ selectedPhotoIds: ['a'] });
    await flush();
    await flush(() => hook.update({ selectedPhotoIds: [] }));
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: false });

    await flush(() => requests[0].resolve([photo('a')]));
    await flush(() => hook.update({ selectedPhotoIds: ['a'] }));
    expect(requests[1].ids).toEqual(['a']);
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: true });
  });

  it('frees both obsolete slots and ignores a canceled lookup for a re-added favorite', async () => {
    const requests = controlLookups();
    const ids = Array.from({ length: 101 }, (_, index) => `photo-${index}`);
    const hook = renderFavorites({ selectedPhotoIds: ids });
    await flush();

    await flush(() => hook.update({ selectedPhotoIds: ['new'] }));
    expect(requests.slice(0, 2).every(({ signal }) => signal?.aborted)).toBe(true);
    expect(requests[2].ids).toEqual(['new']);
    await flush(() => hook.update({ selectedPhotoIds: ['new', 'photo-0'] }));
    expect(requests[3].ids).toEqual(['photo-0']);

    await flush(() => {
      requests[0].reject(new ApiError(401, 'obsolete access error'));
      requests[1].resolve([photo('photo-100')]);
    });
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: true });
    await flush(() => {
      requests[2].resolve([photo('new')]);
      requests[3].resolve([photo('photo-0')]);
    });
    expect(idsOf(hook.result.current.photos)).toEqual(['new', 'photo-0']);
    expect(hook.result.current).toMatchObject({ error: null, isLoading: false });
  });

  it('invalidates removed IDs within a still-needed batch', async () => {
    const requests = controlLookups();
    const hook = renderFavorites();
    await flush();
    await flush(() => hook.update({ selectedPhotoIds: ['b'] }));
    await flush(() => hook.update({ selectedPhotoIds: ['a', 'b'] }));
    expect(requests[0].signal?.aborted).toBe(false);
    expect(requests[1].ids).toEqual(['a']);

    const b = photo('b');
    await flush(() => requests[0].resolve([photo('a', 'stale'), b]));
    expect(hook.result.current).toMatchObject({ photos: [b], error: null, isLoading: true });
    await flush(() => requests[1].resolve([photo('a')]));
    expect(hook.result.current).toMatchObject({ photos: [photo('a'), b], error: null, isLoading: false });
  });

  it('holds concurrency at two, keeps partial progress and retries only failed IDs', async () => {
    const requests = controlLookups();
    const ids = Array.from({ length: 250 }, (_, index) => `photo-${index}`);
    const { result } = renderFavorites({ selectedPhotoIds: ids });
    await flush();
    expect(requests.map(({ ids }) => ids.length)).toEqual([100, 100]);

    await flush(() => requests[1].resolve(ids.slice(100, 200).map((id) => photo(id))));
    expect(requests[2].ids).toEqual(ids.slice(200));
    expect(result.current.isLoading).toBe(true);
    expect(idsOf(result.current.photos)).toEqual(ids.slice(100, 200));
    await flush(() => requests[0].reject(new Error('failed batch')));
    await flush(() => requests[2].resolve(ids.slice(200).map((id) => photo(id))));
    expect(result.current).toMatchObject({ isLoading: false, error: { statusCode: 500, message: 'failed batch' } });
    expect(idsOf(result.current.photos)).toEqual(ids.slice(100));
    expect(requests).toHaveLength(3);

    await flush(() => result.current.retry());
    expect(result.current).toMatchObject({ isLoading: true, error: null });
    expect(requests[3].ids).toEqual(ids.slice(0, 100));
    await flush(() => requests[3].resolve(ids.slice(0, 100).map((id) => photo(id))));
    expect(idsOf(result.current.photos)).toEqual(ids);
  });

  it.each([401, 404, 410])('prefers access error %i over a non-access batch failure', async (status) => {
    const requests = controlLookups();
    const ids = Array.from({ length: 101 }, (_, index) => `photo-${index}`);
    const { result } = renderFavorites({ selectedPhotoIds: ids });
    await flush();
    const access = new ApiError(status, 'share access');
    await flush(() => requests[1].reject(access));
    await flush(() => requests[0].reject(new Error('failed batch')));
    expect(result.current.error).toBe(access);
    expect(result.current.isLoading).toBe(false);
  });

  it('reports a short response without looping and retries only the unavailable IDs', async () => {
    const requests = controlLookups();
    const hook = renderFavorites({ selectedPhotoIds: ['a', 'b', 'c'] });
    await flush();
    await flush(() => requests[0].resolve([photo('c'), photo('a')]));
    expect(idsOf(hook.result.current.photos)).toEqual(['a', 'c']);
    expect(hook.result.current).toMatchObject({ isLoading: false, error: { message: 'Failed to load selected photos' } });
    await flush(() => hook.update({ selectedPhotoIds: ['c', 'b', 'a'], loadedPhotos: [] }));
    expect(requests).toHaveLength(1);

    await flush(() => hook.result.current.retry());
    expect(requests[1].ids).toEqual(['b']);
    await flush(() => requests[1].resolve([]));
    expect(requests).toHaveLength(2);
    expect(hook.result.current).toMatchObject({ isLoading: false, error: { message: 'Failed to load selected photos' } });
    await flush(() => hook.update({ selectedPhotoIds: ['c', 'a'] }));
    expect(hook.result.current.error).toBeNull();
  });

  it.each<Partial<FavoritePhotosOptions>>([
    { shareId: 'other-share' },
    { sessionId: 'other-session' },
    { accessVersion: 1 },
  ])('isolates stale successes and failures after changing %o', async (change) => {
    const requests = controlLookups();
    const ids = Array.from({ length: 101 }, (_, index) => `photo-${index}`);
    const hook = renderFavorites({ selectedPhotoIds: ids });
    await flush();
    await flush(() => hook.update({ ...change, selectedPhotoIds: ['photo-0'] }));
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests[1].signal?.aborted).toBe(true);
    expect(requests[2]).toMatchObject({ shareId: change.shareId ?? 'share', ids: ['photo-0'] });

    await flush(() => {
      requests[0].resolve([photo('photo-0', 'stale')]);
      requests[1].reject(new ApiError(401, 'stale password challenge'));
    });
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: true });
    const current = photo('photo-0', 'current');
    await flush(() => requests[2].resolve([current]));
    expect(hook.result.current).toMatchObject({ photos: [current], error: null, isLoading: false });
  });

  it('drops settled cards and access errors on a new access version', async () => {
    const requests = controlLookups();
    const hook = renderFavorites({ loadedPhotos: [photo('a', 'old')] });
    await flush();
    await flush(() => requests[0].reject(new ApiError(401, 'password required')));
    expect(hook.result.current.error?.statusCode).toBe(401);
    await flush(() => hook.update({ accessVersion: 1, loadedPhotos: [] }));
    expect(requests[1].ids).toEqual(['a', 'b']);
    expect(hook.result.current).toMatchObject({ photos: [], error: null, isLoading: true });
  });
});
