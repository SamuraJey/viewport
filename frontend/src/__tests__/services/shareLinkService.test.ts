import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shareLinkService } from '../../services/shareLinkService';
import { api, publicApi } from '../../lib/api';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('../../lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  publicApi: {
    get: vi.fn(),
    head: vi.fn(),
    getUri: vi.fn(({ url }: { url: string }) => `/api${url}`),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

describe('shareLinkService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(publicApi.head).mockReset();
  });

  it('fetches share links', async () => {
    const galleryId = 'g1';
    const mockLinks = [{ id: 's1' }];
    vi.mocked(api.get).mockResolvedValue({ data: mockLinks } as any);

    const result = await shareLinkService.getShareLinks(galleryId);

    expect(api.get).toHaveBeenCalledWith(`/galleries/${galleryId}/share-links`);
    expect(result).toEqual(mockLinks);
  });

  it('creates and deletes a share link', async () => {
    const galleryId = 'g1';
    const createdLink = { id: 's2' };
    vi.mocked(api.post).mockResolvedValue({ data: createdLink } as any);
    vi.mocked(api.delete).mockResolvedValue({} as any);

    const created = await shareLinkService.createShareLink(galleryId);
    await shareLinkService.deleteShareLink(galleryId, created.id);

    expect(api.post).toHaveBeenCalledWith(`/galleries/${galleryId}/share-links`, {
      expires_at: null,
    });
    expect(api.delete).toHaveBeenCalledWith(`/galleries/${galleryId}/share-links/${created.id}`);
    expect(created).toEqual(createdLink);
  });

  it('creates a share link with payload in a single POST', async () => {
    const galleryId = 'g1';
    const createdLink = { id: 's3' };
    vi.mocked(api.post).mockResolvedValue({ data: createdLink } as any);

    const created = await shareLinkService.createShareLink(galleryId, {
      label: 'Client preview',
      is_active: false,
      expires_at: '2026-04-01T10:00:00Z',
    });

    expect(api.post).toHaveBeenCalledWith(`/galleries/${galleryId}/share-links`, {
      label: 'Client preview',
      is_active: false,
      expires_at: '2026-04-01T10:00:00Z',
    });
    expect(created).toEqual(createdLink);
  });

  it('fetches shared gallery with pagination params', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({ data: { photos: [], total_photos: 0 } } as any);

    const result = await shareLinkService.getSharedGallery('share123', {
      limit: 10,
      offset: 20,
    });

    expect(publicApi.get).toHaveBeenCalledWith('/s/share123?limit=10&offset=20');
    expect(result).toEqual({ photos: [], total_photos: 0 });
  });

  it('fetches a nested project gallery', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({ data: { photos: [], total_photos: 0 } } as any);

    await shareLinkService.getSharedGallery('share123', {
      galleryId: 'gallery-1',
    });

    expect(publicApi.get).toHaveBeenCalledWith('/s/share123/galleries/gallery-1');
  });

  it('forwards an AbortSignal when loading a shared gallery', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({ data: { photos: [], total_photos: 0 } } as any);
    const controller = new AbortController();

    await shareLinkService.getSharedGallery('share123', undefined, controller.signal);

    expect(publicApi.get).toHaveBeenCalledWith('/s/share123', {
      signal: controller.signal,
    });
  });

  it('fetches owner share links with a backend status filter', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { share_links: [], total: 0 } } as any);

    await shareLinkService.getOwnerShareLinks(2, 25, 'ivan', 'inactive');

    expect(api.get).toHaveBeenCalledWith('/share-links?page=2&size=25&search=ivan&status=inactive');
  });

  it('fetches public photo cards by ids preserving query order', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({
      data: [{ photo_id: 'p2' }, { photo_id: 'p1' }],
    } as any);

    const result = await shareLinkService.getPublicPhotosByIds('share123', ['p2', 'p1']);

    expect(publicApi.get).toHaveBeenCalledWith(
      '/s/share123/photos/by-ids?photo_ids=p2&photo_ids=p1',
    );
    expect(result).toEqual([{ photo_id: 'p2' }, { photo_id: 'p1' }]);
  });

  it('passes cancellation to the public photo lookup without using the owner client', async () => {
    const { signal } = new AbortController();
    vi.mocked(publicApi.get).mockResolvedValue({ data: [] });

    await shareLinkService.getPublicPhotosByIds('share123', ['p2'], signal);

    expect(publicApi.get).toHaveBeenCalledWith('/s/share123/photos/by-ids?photo_ids=p2', { signal });
    expect(api.get).not.toHaveBeenCalled();
  });

  it('does not start a public photo lookup with an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(shareLinkService.getPublicPhotosByIds('share123', ['p2'], controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(publicApi.get).not.toHaveBeenCalled();
  });

  it('unlocks protected shares without writing passwords to Web Storage', async () => {
    vi.mocked(publicApi.post).mockResolvedValue({} as any);

    await shareLinkService.unlockSharedGallery('share123', 'client-pass');

    expect(window.sessionStorage.setItem).not.toHaveBeenCalled();
    expect(window.localStorage.setItem).not.toHaveBeenCalled();
    expect(publicApi.post).toHaveBeenCalledWith('/s/share123/unlock', {
      password: 'client-pass',
    });
  });

  it('does not attach plaintext passwords to public share calls after unlock', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({ data: { photos: [], total_photos: 0 } } as any);

    await shareLinkService.getSharedGallery('share123');

    expect(window.sessionStorage.setItem).not.toHaveBeenCalled();
    expect(window.localStorage.setItem).not.toHaveBeenCalled();
    expect(publicApi.get).toHaveBeenCalledWith('/s/share123');
  });

  it('fetches public selection session with resume token query', async () => {
    vi.mocked(publicApi.get).mockResolvedValue({ data: { id: 'session-1' } } as any);

    const result = await shareLinkService.getPublicSelectionSession('share123', 'resume-token');

    expect(publicApi.get).toHaveBeenCalledWith(
      '/s/share123/selection/session/me?resume_token=resume-token',
      { headers: {} },
    );
    expect(result).toEqual({ id: 'session-1' });
  });

  it('toggles public selection item with resume token query', async () => {
    vi.mocked(publicApi.put).mockResolvedValue({
      data: { selected: true, selected_count: 1 },
    } as any);

    const result = await shareLinkService.togglePublicSelectionItem(
      'share123',
      'photo-1',
      'resume-token',
    );

    expect(publicApi.put).toHaveBeenCalledWith(
      '/s/share123/selection/session/items/photo-1?resume_token=resume-token',
      undefined,
      { headers: {} },
    );
    expect(result).toEqual({ selected: true, selected_count: 1 });
  });

  it('waits for public ZIP capacity before navigating with the reserved ID', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let browserUrl = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      browserUrl = this.href;
    });
    const waiting = new AxiosError('Busy', undefined, undefined, undefined, {
      status: 503, headers: AxiosHeaders.from({ 'x-zip-queue': 'waiting', 'retry-after': '3' }),
    } as never);
    vi.mocked(publicApi.head).mockRejectedValueOnce(waiting).mockResolvedValueOnce({ status: 204, headers: {} } as never);
    const wait = { signal: new AbortController().signal, onWaiting: vi.fn() };
    try {
      const download = shareLinkService.downloadSharedGalleryZip('share123', {
        quality: 'publication', includeVideos: false,
      }, wait);
      await vi.advanceTimersByTimeAsync(2999);
      expect(wait.onWaiting).toHaveBeenCalledOnce();
      expect(publicApi.head).toHaveBeenCalledTimes(1);
      expect(click).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await download;
      const [[headPath], [retryPath]] = vi.mocked(publicApi.head).mock.calls;
      const headUrl = new URL(`/api${headPath}`, document.baseURI);
      expect(retryPath).toBe(headPath);
      expect(click).toHaveBeenCalledOnce();
      expect(browserUrl).toBe(headUrl.href);
      expect(headUrl.searchParams.get('zip_wait_id')).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
      expect(headUrl.searchParams.get('quality')).toBe('publication');
      expect(headUrl.searchParams.get('include_videos')).toBe('false');
      expect(api.get).not.toHaveBeenCalled();
      expect(publicApi.get).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.useRealTimers();
    }
  });

  it('uses the project gallery scope without a UUID for confirmed local admission', async () => {
    let browserUrl = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      browserUrl = this.href;
    });
    vi.mocked(publicApi.head).mockResolvedValueOnce({ status: 204, headers: { 'x-zip-queue': 'local' } } as never);
    try {
      await shareLinkService.downloadSharedProjectGalleryZip('share123', 'gallery2', {
        quality: 'original', includeVideos: true,
      }, { signal: new AbortController().signal, onWaiting: vi.fn() });
      const headPath = vi.mocked(publicApi.head).mock.calls[0][0];
      const url = new URL(browserUrl);
      expect(headPath).toContain('/s/share123/galleries/gallery2/download/all?quality=original&include_videos=true&zip_wait_id=');
      expect(url.pathname).toBe('/api/s/share123/galleries/gallery2/download/all');
      expect(url.searchParams.has('zip_wait_id')).toBe(false);
    } finally {
      click.mockRestore();
    }
  });

  it('does not downgrade a queued public ZIP to local-only admission', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const waiting = new AxiosError('Busy', undefined, undefined, undefined, {
      status: 503, headers: AxiosHeaders.from({ 'x-zip-queue': 'waiting', 'retry-after': '3' }),
    } as never);
    const head = vi.mocked(publicApi.head);
    head.mockRejectedValueOnce(waiting)
      .mockResolvedValueOnce({ status: 204, headers: { 'x-zip-queue': 'local' } } as never)
      .mockResolvedValueOnce({ status: 204, headers: {} } as never);
    try {
      const wait = { signal: new AbortController().signal, onWaiting: vi.fn() };
      const result = shareLinkService.downloadSharedGalleryZip('share123', {
        quality: 'original', includeVideos: true,
      }, wait).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await result).toMatchObject({ message: 'Your ZIP could not start. Try downloading again.' });
      expect(wait.onWaiting).toHaveBeenCalledOnce();
      expect(head).toHaveBeenCalledTimes(3);
      const [[path], [retry], [cancel]] = head.mock.calls;
      expect(retry).toBe(path);
      expect(cancel).toBe(`${path}&zip_cancel=true`);
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not retry an unmarked 429 even when it includes Retry-After', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const limited = new AxiosError('Too many requests', undefined, undefined, undefined, {
      status: 429, headers: AxiosHeaders.from({ 'retry-after': '3' }),
    } as never);
    vi.mocked(publicApi.head).mockRejectedValueOnce(limited);
    try {
      await expect(shareLinkService.downloadSharedGalleryZip('share123', {
        quality: 'original', includeVideos: true,
      }, { signal: new AbortController().signal, onWaiting: vi.fn() })).rejects.toBe(limited);
      expect(publicApi.head).toHaveBeenCalledOnce();
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });

  it('cancels an unmarked 503 with the same ZIP ID and preserves the server error if cleanup fails', async () => {
    const data = { detail: [{ msg: 'Archive capacity is reserved for pending jobs.' }] };
    const head = vi.mocked(publicApi.head);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    head.mockRejectedValueOnce(new AxiosError('Request failed with status code 503', undefined, undefined, undefined, {
      status: 503, data, headers: AxiosHeaders.from({ 'retry-after': '7' }),
    } as never)).mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
    const wait = { signal: new AbortController().signal, onWaiting: vi.fn() };
    try {
      await expect(shareLinkService.downloadSharedGalleryZip('share123', {
        quality: 'original', includeVideos: true,
      }, wait)).rejects.toMatchObject({
        statusCode: 503, message: 'Archive capacity is reserved for pending jobs.', data, retryAfterSeconds: 7,
      });
      expect(head).toHaveBeenCalledTimes(2);
      const [[preflight], [cancel]] = head.mock.calls;
      expect(cancel).toBe(`${preflight}&zip_cancel=true`);
      expect(wait.onWaiting).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });

  it('cancels the first ZIP preflight when a transport failure leaves its outcome unknown', async () => {
    const lostResponse = new AxiosError('Network Error', 'ERR_NETWORK');
    const head = vi.mocked(publicApi.head);
    head.mockRejectedValueOnce(lostResponse).mockResolvedValueOnce({ status: 204, headers: {} } as never);
    await expect(shareLinkService.downloadSharedGalleryZip('share123', {
      quality: 'original', includeVideos: true,
    }, { signal: new AbortController().signal, onWaiting: vi.fn() })).rejects.toBe(lostResponse);
    expect(head).toHaveBeenCalledTimes(2);
    const [[preflight], [cancel]] = head.mock.calls;
    expect(cancel).toBe(`${preflight}&zip_cancel=true`);
  });

  it('does not navigate when public access preflight fails', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.mocked(publicApi.head).mockRejectedValueOnce(new Error('ShareLink password required'));
    await expect(shareLinkService.downloadSharedPhoto('share123', 'photo-1', {
      quality: 'publication', includeVideos: true,
    })).rejects.toThrow('password required');
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('does not send the ZIP video checkbox to a single-photo request', async () => {
    let browserUrl = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      browserUrl = this.href;
    });
    vi.mocked(publicApi.head).mockResolvedValue({ status: 204 });
    await shareLinkService.downloadSharedPhoto('share123', 'photo-1', {
      quality: 'publication', includeVideos: false,
    });
    const url = new URL(browserUrl);
    expect(url.searchParams.get('quality')).toBe('publication');
    expect(url.searchParams.has('include_videos')).toBe(false);
    click.mockRestore();
  });

  it('fetches owner selection detail', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { sharelink_id: 's1', sessions: [] } } as any);

    const result = await shareLinkService.getOwnerSelectionDetail('s1');

    expect(api.get).toHaveBeenCalledWith('/share-links/s1/selection');
    expect(result).toEqual({ sharelink_id: 's1', sessions: [] });
  });

  it('fetches and mutates owner selection session endpoints', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { id: 'session-1' } } as any);
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { id: 'session-1', status: 'closed' } } as any)
      .mockResolvedValueOnce({ data: { id: 'session-1', status: 'in_progress' } } as any)
      .mockResolvedValueOnce({ data: { affected_count: 2 } } as any)
      .mockResolvedValueOnce({ data: { affected_count: 1 } } as any);

    const detail = await shareLinkService.getOwnerSelectionSessionDetail('s1', 'session-1');
    const closed = await shareLinkService.closeOwnerSelectionSession('s1', 'session-1');
    const reopened = await shareLinkService.reopenOwnerSelectionSession('s1', 'session-1');
    const closedAll = await shareLinkService.closeAllShareLinkSelections('s1');
    const reopenedAll = await shareLinkService.openAllShareLinkSelections('s1');

    expect(api.get).toHaveBeenCalledWith('/share-links/s1/selection/sessions/session-1');
    expect(api.post).toHaveBeenNthCalledWith(
      1,
      '/share-links/s1/selection/sessions/session-1/close',
    );
    expect(api.post).toHaveBeenNthCalledWith(
      2,
      '/share-links/s1/selection/sessions/session-1/reopen',
    );
    expect(api.post).toHaveBeenNthCalledWith(3, '/share-links/s1/selection/actions/close-all');
    expect(api.post).toHaveBeenNthCalledWith(4, '/share-links/s1/selection/actions/open-all');
    expect(detail).toEqual({ id: 'session-1' });
    expect(closed).toEqual({ id: 'session-1', status: 'closed' });
    expect(reopened).toEqual({ id: 'session-1', status: 'in_progress' });
    expect(closedAll).toEqual({ affected_count: 2 });
    expect(reopenedAll).toEqual({ affected_count: 1 });
  });
});
