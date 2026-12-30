import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { photoService } from '../../services/photoService';
import { getDemoService } from '../../services/demoService';
import { api } from '../../lib/api';
import { isDemoModeEnabled } from '../../lib/demoMode';
import { useAuthStore } from '../../stores/authStore';
import { MAX_UPLOAD_FILE_SIZE_BYTES, MAX_UPLOAD_FILE_SIZE_MB } from '../../constants/upload';
import type { UploadPreparedFile } from '../../types';
import type { DownloadEstimate, DownloadOptions } from '../../types/download';
import { AxiosError, AxiosHeaders } from 'axios';

const originalOptions: DownloadOptions = { quality: 'original', includeVideos: true };
const readyEstimate: DownloadEstimate = {
  image_count: 2, video_count: 1, available_video_count: 1,
  original_size_bytes: 30_000_000, publication_size_bytes: 20_700_000,
  publication_pending_count: 0,
};
const wait = { signal: new AbortController().signal, onWaiting: () => {} };

vi.mock('../../lib/demoMode', () => ({
  isDemoModeEnabled: vi.fn(() => false),
}));

vi.mock('../../lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
    patch: vi.fn(),
  },
}));

type XhrBehavior =
  | { type: 'load'; status?: number; statusText?: string; progress?: number }
  | { type: 'error' }
  | { type: 'timeout' }
  | { type: 'manual'; status?: number };

class MockXMLHttpRequest {
  static sendQueue: XhrBehavior[] = [];
  static instances: MockXMLHttpRequest[] = [];

  status = 200;
  statusText = 'OK';
  method = '';
  url = '';
  headers: Array<[string, string]> = [];
  uploadProgress?: (event: ProgressEvent) => void;
  listeners: Record<string, Array<() => void>> = {};
  sentFile?: File;
  timeout = 0;
  aborted = false;
  pendingBehavior?: Extract<XhrBehavior, { type: 'manual' }>;

  upload = {
    addEventListener: (event: string, cb: (event: ProgressEvent) => void) => {
      if (event === 'progress') {
        this.uploadProgress = cb;
      }
    },
  };

  constructor() {
    MockXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers.push([name, value]);
  }

  addEventListener(type: string, cb: () => void) {
    if (!this.listeners[type]) {
      this.listeners[type] = [];
    }
    this.listeners[type].push(cb);
  }

  removeEventListener(type: string, cb: () => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== cb);
  }

  getResponseHeader(name: string) {
    return name.toLowerCase() === 'etag'
      ? `"etag-${MockXMLHttpRequest.instances.indexOf(this) + 1}"`
      : null;
  }

  respond() {
    if (!this.pendingBehavior) return;
    this.status = this.pendingBehavior.status ?? 200;
    this.pendingBehavior = undefined;
    (this.listeners.load ?? []).forEach((cb) => cb());
  }

  send(file: File) {
    this.sentFile = file;
    const behavior = MockXMLHttpRequest.sendQueue.shift() ?? { type: 'load', status: 200 };

    if (this.uploadProgress && behavior.type === 'load' && behavior.progress !== undefined) {
      this.uploadProgress({
        lengthComputable: true,
        loaded: behavior.progress,
        total: file.size,
      } as ProgressEvent);
    }

    if (behavior.type === 'load') {
      this.status = behavior.status ?? 200;
      this.statusText = behavior.statusText ?? 'OK';
      (this.listeners.load ?? []).forEach((cb) => cb());
      return;
    }

    if (behavior.type === 'timeout') {
      (this.listeners.timeout ?? []).forEach((cb) => cb());
      return;
    }

    if (behavior.type === 'manual') {
      this.pendingBehavior = behavior;
      return;
    }

    (this.listeners.error ?? []).forEach((cb) => cb());
  }

  abort() {
    this.aborted = true;
    (this.listeners.abort ?? []).forEach((cb) => cb());
  }
}

const createFile = (name: string, size: number, type = 'image/jpeg'): UploadPreparedFile => {
  const data = new Uint8Array(size);
  const file = new File([data], name, { type });
  return { file, filename: name };
};

const mockMultipartUploadApi = (filename: string, partCount: number, partSize = 1) => {
  vi.mocked(api.post).mockImplementation((url) => {
    if (url === '/galleries/gallery-1/photos/batch-presigned') {
      return Promise.resolve({
        data: {
          items: [
            {
              filename,
              success: true,
              photo_id: 'video-photo',
              upload_mode: 'multipart',
              upload_id: 'video-upload',
              part_size: partSize,
              presigned_urls: Array.from(
                { length: partCount },
                (_, index) => `https://s3/upload-part-${index + 1}`,
              ),
            },
          ],
        },
      } as any);
    }

    if (url.includes('/multipart/complete') || url.includes('/multipart/abort')) {
      return Promise.resolve({ data: {} } as any);
    }

    return Promise.reject(new Error(`Unexpected url: ${url}`));
  });
};

describe('photoService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isDemoModeEnabled).mockReturnValue(false);
    vi.mocked(api.get).mockResolvedValue({ data: readyEstimate, headers: {} });
    vi.mocked(api.post).mockResolvedValue({ data: readyEstimate, headers: {} });
    useAuthStore.setState({
      user: null,
      tokens: {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      },
      isAuthenticated: true,
    });
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest as unknown as typeof XMLHttpRequest);
    MockXMLHttpRequest.sendQueue = [];
    MockXMLHttpRequest.instances = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    useAuthStore.setState({
      user: null,
      tokens: null,
      isAuthenticated: false,
    });
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('deletes photo by gallery and photo id using batch endpoint', async () => {
    vi.mocked(api.delete).mockResolvedValue({
      data: {
        requested_count: 1,
        deleted_ids: ['photo-1'],
        not_found_ids: [],
        failed_ids: [],
      },
    } as any);

    await photoService.deletePhoto('gallery-1', 'photo-1');

    expect(api.delete).toHaveBeenCalledWith('/galleries/gallery-1/photos', {
      data: {
        photo_ids: ['photo-1'],
      },
    });
  });

  it('deletes multiple photos in one request', async () => {
    vi.mocked(api.delete).mockResolvedValue({
      data: {
        requested_count: 2,
        deleted_ids: ['photo-1', 'photo-2'],
        not_found_ids: [],
        failed_ids: [],
      },
    } as any);

    const result = await photoService.deletePhotos('gallery-1', ['photo-1', 'photo-2']);

    expect(api.delete).toHaveBeenCalledWith('/galleries/gallery-1/photos', {
      data: {
        photo_ids: ['photo-1', 'photo-2'],
      },
    });
    expect(result.deleted_ids).toEqual(['photo-1', 'photo-2']);
  });

  it('renames photo with provided filename', async () => {
    const response = {
      data: {
        id: 'photo-1',
        gallery_id: 'gallery-1',
        url: '/photo',
        thumbnail_url: '/thumb',
        filename: 'new.jpg',
        file_size: 123,
        uploaded_at: '2025-01-01T00:00:00Z',
      },
    };

    vi.mocked(api.patch).mockResolvedValue(response as any);

    const result = await photoService.renamePhoto('gallery-1', 'photo-1', 'new.jpg');

    expect(api.patch).toHaveBeenCalledWith('/galleries/gallery-1/photos/photo-1/rename', {
      filename: 'new.jpg',
    });
    expect(result).toEqual(response.data);
  });

  it('hands a quality-aware POST to the browser without exposing the refreshed token in its URL', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.mocked(api.get).mockImplementationOnce(async () => {
      useAuthStore.setState({ tokens: { access_token: 'refreshed', refresh_token: 'refresh' } });
      return { data: readyEstimate, headers: {} };
    });
    await photoService.downloadGalleryZip('gallery-1', {
      quality: 'publication', includeVideos: false,
    }, wait);
    expect(submit).toHaveBeenCalledTimes(1);
    const form = document.querySelector('form')!;
    const url = new URL(form.action, document.baseURI);
    expect(url.searchParams.get('quality')).toBe('publication');
    expect(url.searchParams.get('include_videos')).toBe('false');
    expect(url.searchParams.has('access_token')).toBe(false);
    expect((form.querySelector('[name="access_token"]') as HTMLInputElement).value).toBe('refreshed');
    expect(document.getElementById('viewport-browser-download-frame')).not.toBeNull();
  });

  it('preserves selected IDs in repeated form fields after JSON estimate preflight', async () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.mocked(api.post).mockResolvedValueOnce({ data: readyEstimate, headers: {} });
    await photoService.downloadSelectedPhotosZip('gallery-1', ['photo-2', 'photo-1'], originalOptions, {
      signal: new AbortController().signal, onWaiting: vi.fn(),
    });
    const [estimatePath, estimateBody, estimateConfig] = vi.mocked(api.post).mock.calls[0];
    const fields = document.querySelectorAll<HTMLInputElement>('form [name="photo_ids"]');
    expect(Array.from(fields, (field) => field.value)).toEqual(['photo-2', 'photo-1']);
    expect(estimatePath).toBe('/galleries/gallery-1/download/selected/estimate');
    expect(estimateBody).toEqual({ photo_ids: ['photo-2', 'photo-1'] });
    const params = estimateConfig?.params as URLSearchParams;
    const formUrl = new URL(document.querySelector('form')!.action);
    expect(params.get('include_videos')).toBe('true');
    expect(params.get('zip_wait_id')).toBeTruthy();
    expect(formUrl.searchParams.get('zip_wait_id')).toBe(params.get('zip_wait_id'));
  });

  it('cancels the same selected ZIP wait without submitting a form or polling again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const waiting = new AxiosError('Busy', undefined, undefined, undefined, {
      status: 429, headers: AxiosHeaders.from({ 'x-zip-queue': 'waiting', 'retry-after': '3' }),
    } as never);
    vi.mocked(api.post).mockRejectedValueOnce(waiting).mockResolvedValueOnce({ status: 204, headers: {} });
    const controller = new AbortController();
    const onWaiting = vi.fn();
    try {
      const download = photoService.downloadSelectedPhotosZip('gallery-1', ['photo-2'], originalOptions, {
        signal: controller.signal, onWaiting,
      });
      const stopped = download.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(onWaiting).toHaveBeenCalledOnce();
      controller.abort();
      expect(await stopped).toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.post).toHaveBeenCalledTimes(2);
      const [[path, body, poll], [cancelPath, cancelBody, cancel]] = vi.mocked(api.post).mock.calls;
      expect(cancelPath).toBe(path);
      expect(cancelBody).toEqual(body);
      expect(cancel?.params.get('zip_wait_id')).toBe(poll?.params.get('zip_wait_id'));
      expect(cancel?.params.get('zip_cancel')).toBe('true');
      expect(submit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits a single photo with quality but without an archive-only video flag', async () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    await photoService.downloadPhoto('gallery-1', 'photo-1', {
      quality: 'publication', includeVideos: false,
    });
    const url = new URL(document.querySelector('form')!.action, document.baseURI);
    expect(url.pathname).toBe('/galleries/gallery-1/photos/photo-1/download');
    expect(url.searchParams.get('quality')).toBe('publication');
    expect(url.searchParams.has('include_videos')).toBe(false);
  });

  it('requests publication files for a gallery from the owner endpoint', async () => {
    vi.mocked(api.post).mockResolvedValue({
      data: { requested_count: 4, skipped_count: 2 },
    });
    const result = await photoService.requestPublicationPhotos('gallery-1');
    expect(api.post).toHaveBeenCalledWith('/galleries/gallery-1/publication');
    expect(result).toEqual({ requested_count: 4, skipped_count: 2 });
  });

  it('requires authentication after a successful estimate', async () => {
    useAuthStore.setState({ user: null, tokens: null, isAuthenticated: false });
    await expect(photoService.downloadGalleryZip('gallery-1', originalOptions, wait)).rejects.toThrow('Not authenticated');
  });

  it('never submits a browser form when estimate preflight rejects pending rotations', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Photo rotations are still saving'));
    await expect(photoService.downloadGalleryZip('gallery-1', originalOptions, wait)).rejects.toThrow('still saving');
    expect(submit).not.toHaveBeenCalled();
  });

  it('blocks missing publishing assets but keeps full-size downloads available', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.mocked(api.post).mockResolvedValue({ data: {
      ...readyEstimate, publication_size_bytes: null, publication_pending_count: 1,
    }, headers: {} });
    await expect(photoService.downloadSelectedPhotosZip('gallery-1', ['photo-1'], {
      quality: 'publication', includeVideos: false,
    }, wait)).rejects.toThrow('Publication files are not ready');
    expect(submit).not.toHaveBeenCalled();
    await photoService.downloadSelectedPhotosZip('gallery-1', ['photo-1'], originalOptions, wait);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('does not send a video-excluded empty scope to the browser', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.mocked(api.get).mockResolvedValue({ data: {
      ...readyEstimate, image_count: 0, video_count: 0, original_size_bytes: 0,
    }, headers: {} });
    await expect(photoService.downloadGalleryZip('gallery-1', {
      quality: 'original', includeVideos: false,
    }, wait)).rejects.toThrow('No photos found');
    expect(submit).not.toHaveBeenCalled();
  });

  it('returns empty response when no files provided', async () => {
    const result = await photoService.uploadPhotosPresigned('gallery-1', []);

    expect(result).toEqual({
      results: [],
      total_files: 0,
      successful_uploads: 0,
      failed_uploads: 0,
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('flags oversized files without calling presign', async () => {
    const oversized = createFile('big.jpg', MAX_UPLOAD_FILE_SIZE_BYTES + 1);

    const result = await photoService.uploadPhotosPresigned('gallery-1', [oversized]);

    expect(result.failed_uploads).toBe(1);
    expect(result.successful_uploads).toBe(0);
    expect(result.results[0]).toEqual({
      filename: 'big.jpg',
      original_filename: 'big.jpg',
      success: false,
      error: `File exceeds maximum size of ${MAX_UPLOAD_FILE_SIZE_MB}MB`,
      retryable: false,
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('normalizes an empty-MIME video by extension and applies the video size limit', async () => {
    const video = createFile('clip.mov', MAX_UPLOAD_FILE_SIZE_BYTES + 1, '');
    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        items: [{ filename: 'clip.mov', success: false, error: 'Test stop after presign' }],
      },
    } as any);

    const result = await photoService.uploadPhotosPresigned('gallery-1', [video]);

    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/batch-presigned',
      {
        files: [
          {
            filename: 'clip.mov',
            file_size: MAX_UPLOAD_FILE_SIZE_BYTES + 1,
            content_type: 'video/quicktime',
          },
        ],
      },
      { signal: undefined },
    );
    expect(result.results[0]?.error).toBe('Test stop after presign');
  });

  it('handles presigned batch failures', async () => {
    const file = createFile('photo.jpg', 1024);

    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        items: [{ filename: 'photo.jpg', success: false, error: 'File rejected' }],
      },
    } as any);

    const result = await photoService.uploadPhotosPresigned('gallery-1', [file]);

    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/batch-presigned',
      {
        files: [
          {
            filename: 'photo.jpg',
            file_size: 1024,
            content_type: 'image/jpeg',
          },
        ],
      },
      { signal: undefined },
    );
    expect(result.failed_uploads).toBe(1);
    expect(result.results[0]).toEqual({
      filename: 'photo.jpg',
      original_filename: 'photo.jpg',
      success: false,
      error: 'File rejected',
    });
  });

  it('uploads files, tracks progress, and confirms batch', async () => {
    const fileA = createFile('a.jpg', 2000);
    const fileB = createFile('b.jpg', 3000);

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: 'a.jpg',
                success: true,
                photo_id: 'photo-a',
                presigned_data: {
                  url: 'https://s3/upload-a',
                  headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '2000' },
                },
              },
              {
                filename: 'b.jpg',
                success: true,
                photo_id: 'photo-b',
                presigned_data: {
                  url: 'https://s3/upload-b',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
            ],
          },
        } as any);
      }

      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }

      return Promise.reject(new Error('Unexpected url'));
    });

    MockXMLHttpRequest.sendQueue = [
      { type: 'load', status: 200, progress: fileA.file.size },
      { type: 'load', status: 200, progress: fileB.file.size },
    ];

    const progressSpy = vi.fn();

    const result = await photoService.uploadPhotosPresigned(
      'gallery-1',
      [fileA, fileB],
      progressSpy,
    );

    expect(result.successful_uploads).toBe(2);
    expect(result.failed_uploads).toBe(0);
    expect(result.total_files).toBe(2);

    const lastProgress = progressSpy.mock.calls.at(-1)?.[0];
    expect(lastProgress).toMatchObject({
      percentage: 100,
      successCount: 2,
      failedCount: 0,
    });
    const snapshots = progressSpy.mock.calls.map(([progress]) => progress);
    expect(snapshots[0].files['a.jpg'].status).toBe('uploading');
    expect(snapshots[0].files['b.jpg'].status).toBe('queued');
    expect(lastProgress.files['a.jpg'].status).toBe('success');
    expect(lastProgress.files['b.jpg'].status).toBe('success');
    const unchangedIndex = snapshots.findIndex(
      (snapshot) =>
        snapshot.changedFilenames.length === 1 && snapshot.changedFilenames[0] === 'b.jpg',
    );
    expect(unchangedIndex).toBeGreaterThan(0);
    expect(snapshots[unchangedIndex].files['a.jpg']).toBe(
      snapshots[unchangedIndex - 1].files['a.jpg'],
    );

    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/batch-confirm',
      {
        items: [
          { photo_id: 'photo-a', success: true },
          { photo_id: 'photo-b', success: true },
        ],
      },
      { signal: undefined },
    );

    const firstHeaders = MockXMLHttpRequest.instances[0]?.headers ?? [];
    expect(firstHeaders.find(([key]) => key.toLowerCase() === 'content-length')).toBeUndefined();
  });

  it('uploads up to four files concurrently and starts the next file when a slot opens', async () => {
    const files = Array.from({ length: 5 }, (_, index) =>
      createFile(`photo-${index + 1}.jpg`, 1024),
    );

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: files.map((file, index) => ({
              filename: file.filename,
              success: true,
              photo_id: `photo-${index + 1}`,
              presigned_data: {
                url: `https://s3/upload-${index + 1}`,
                headers: { 'Content-Type': 'image/jpeg' },
              },
            })),
          },
        } as any);
      }

      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }

      return Promise.reject(new Error('Unexpected url'));
    });

    MockXMLHttpRequest.sendQueue = Array.from({ length: files.length }, () => ({
      type: 'manual' as const,
      status: 200,
    }));

    const uploadPromise = photoService.uploadPhotosPresigned('gallery-1', files);

    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(4));
    expect(MockXMLHttpRequest.instances.map((xhr) => xhr.url)).toEqual([
      'https://s3/upload-1',
      'https://s3/upload-2',
      'https://s3/upload-3',
      'https://s3/upload-4',
    ]);

    MockXMLHttpRequest.instances[0]?.respond();
    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(5));
    expect(MockXMLHttpRequest.instances[4]?.url).toBe('https://s3/upload-5');

    MockXMLHttpRequest.instances.slice(1).forEach((xhr) => xhr.respond());

    const result = await uploadPromise;
    expect(result).toMatchObject({
      total_files: 5,
      successful_uploads: 5,
      failed_uploads: 0,
    });
    expect(result.results.map((item) => item.filename)).toEqual(files.map((file) => file.filename));
  });

  it('finalizes completed images through a fresh request when a later upload is cancelled', async () => {
    const fileA = createFile('a.jpg', 2000);
    const fileB = createFile('b.jpg', 3000);
    const controller = new AbortController();

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: 'a.jpg',
                success: true,
                photo_id: 'photo-a',
                presigned_data: {
                  url: 'https://s3/upload-a',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
              {
                filename: 'b.jpg',
                success: true,
                photo_id: 'photo-b',
                presigned_data: {
                  url: 'https://s3/upload-b',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
            ],
          },
        } as any);
      }

      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }

      return Promise.reject(new Error('Unexpected url'));
    });

    MockXMLHttpRequest.sendQueue = [
      { type: 'load', status: 200 },
      { type: 'manual', status: 200 },
    ];

    const uploadPromise = photoService.uploadPhotosPresigned(
      'gallery-1',
      [fileA, fileB],
      undefined,
      controller.signal,
    );

    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(2));
    controller.abort();

    const result = await uploadPromise;

    expect(result).toMatchObject({
      total_files: 1,
      successful_uploads: 1,
      failed_uploads: 0,
    });
    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/batch-confirm',
      {
        items: [
          { photo_id: 'photo-a', success: true },
          { photo_id: 'photo-b', success: false },
        ],
      },
      { signal: undefined },
    );
  });

  it.each(['image', 'video'] as const)(
    'interrupts %s retry backoff immediately on cancellation',
    async (media) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const file = createFile(
        media === 'video' ? 'clip.mp4' : 'photo.jpg',
        100,
        media === 'video' ? 'video/mp4' : 'image/jpeg',
      );
      if (media === 'video') {
        mockMultipartUploadApi(file.filename, 1, 100);
      } else {
        vi.mocked(api.post).mockResolvedValue({
          data: {
            items: [
              {
                filename: file.filename,
                success: true,
                photo_id: 'photo-1',
                presigned_data: { url: 'https://s3/upload', headers: {} },
              },
            ],
          },
        } as any);
      }
      MockXMLHttpRequest.sendQueue = [{ type: 'error' }];
      const upload = photoService.uploadPhotosPresigned(
        'gallery-1',
        [file],
        undefined,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(MockXMLHttpRequest.instances).toHaveLength(1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      controller.abort();
      // No timer advance: the backoff must release immediately.
      await expect(upload).resolves.toMatchObject({
        total_files: 0,
        successful_uploads: 0,
        failed_uploads: 0,
      });
      expect(MockXMLHttpRequest.instances).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([false, true])(
    'does not wait for confirmation after cancellation (already aborted: %s)',
    async (abortBeforeConfirmation) => {
      const controller = new AbortController();
      let finishConfirmation!: () => void;
      const confirmation = new Promise<void>((resolve) => {
        finishConfirmation = resolve;
      });
      vi.mocked(api.post).mockImplementation((url) => {
        if (String(url).endsWith('/batch-presigned')) {
          return Promise.resolve({
            data: {
              items: [
                {
                  filename: 'photo.jpg',
                  success: true,
                  photo_id: 'photo-1',
                  presigned_data: { url: 'https://s3/upload', headers: {} },
                },
              ],
            },
          } as any);
        }
        if (abortBeforeConfirmation) controller.abort();
        return confirmation.then(() => ({ data: {} }) as any);
      });
      const upload = photoService.uploadPhotosPresigned(
        'gallery-1',
        [createFile('photo.jpg', 100)],
        undefined,
        controller.signal,
      );
      await vi.waitFor(() =>
        expect(api.post).toHaveBeenCalledWith(
          '/galleries/gallery-1/photos/batch-confirm',
          { items: [{ photo_id: 'photo-1', success: true }] },
          { signal: undefined },
        ),
      );
      controller.abort();
      await expect(upload).resolves.toMatchObject({ successful_uploads: 1, total_files: 1 });
      // Cleanup remains live even though the upload promise has settled.
      finishConfirmation();
      await confirmation;
    },
  );

  it('marks empty files as failed and confirms failed ids', async () => {
    const emptyFile = createFile('empty.jpg', 0);

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: 'empty.jpg',
                success: true,
                photo_id: 'photo-empty',
                presigned_data: {
                  url: 'https://s3/upload-empty',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
            ],
          },
        } as any);
      }

      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }

      return Promise.reject(new Error('Unexpected url'));
    });

    const result = await photoService.uploadPhotosPresigned('gallery-1', [emptyFile]);

    expect(result.failed_uploads).toBe(1);
    expect(result.successful_uploads).toBe(0);
    expect(result.results[0]).toEqual({
      filename: 'empty.jpg',
      original_filename: 'empty.jpg',
      success: false,
      error: 'Cannot upload empty file',
      retryable: false,
    });

    // Empty files are rejected client-side before any S3 upload or backend confirm.
    const confirmCalls = vi
      .mocked(api.post)
      .mock.calls.filter((call) => call[0] === '/galleries/gallery-1/photos/batch-confirm');
    expect(confirmCalls).toHaveLength(0);
  });

  it('retries transient network errors before succeeding', async () => {
    vi.useFakeTimers();

    const file = createFile('retry.jpg', 1024);

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: 'retry.jpg',
                success: true,
                photo_id: 'photo-retry',
                presigned_data: {
                  url: 'https://s3/upload-retry',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
            ],
          },
        } as any);
      }

      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }

      return Promise.reject(new Error('Unexpected url'));
    });

    MockXMLHttpRequest.sendQueue = [{ type: 'error' }, { type: 'load', status: 200 }];

    const promise = photoService.uploadPhotosPresigned('gallery-1', [file]);

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.successful_uploads).toBe(1);
    expect(MockXMLHttpRequest.instances.length).toBe(2);

    vi.useRealTimers();
  });

  it('uploads multipart parts in bounded concurrent batches', async () => {
    const file = createFile('clip.mp4', 5, 'video/mp4');
    mockMultipartUploadApi(file.filename, 5);
    MockXMLHttpRequest.sendQueue = Array.from({ length: 5 }, () => ({ type: 'manual' }));

    const uploadPromise = photoService.uploadPhotosPresigned('gallery-1', [file]);

    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(4));
    MockXMLHttpRequest.instances.slice(0, 4).forEach((xhr) => xhr.respond());
    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(5));
    MockXMLHttpRequest.instances[4].respond();

    const result = await uploadPromise;

    expect(result.successful_uploads).toBe(1);
    const completeCall = vi
      .mocked(api.post)
      .mock.calls.find(([url]) => String(url).includes('/multipart/complete'));
    expect(completeCall?.[1]).toEqual({
      upload_id: 'video-upload',
      parts: [1, 2, 3, 4, 5].map((partNumber) => ({
        ETag: `"etag-${partNumber}"`,
        PartNumber: partNumber,
      })),
    });
  });

  it('retries transient multipart completion failures without re-uploading parts', async () => {
    vi.useFakeTimers();
    vi.mocked(api.post)
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockResolvedValueOnce({ data: {} } as any);

    const completion = photoService.completeMultipartUpload(
      'gallery-1',
      'video-photo',
      'video-upload',
      [{ ETag: '"etag-1"', PartNumber: 1 }],
    );

    await vi.runAllTimersAsync();
    await completion;

    expect(api.post).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('times out and retries a stalled multipart part', async () => {
    vi.useFakeTimers();
    const file = createFile('retry-clip.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(file.filename, 1);
    MockXMLHttpRequest.sendQueue = [{ type: 'timeout' }, { type: 'load', status: 200 }];

    const uploadPromise = photoService.uploadPhotosPresigned('gallery-1', [file]);

    await vi.runAllTimersAsync();
    const result = await uploadPromise;

    expect(result.successful_uploads).toBe(1);
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    expect(MockXMLHttpRequest.instances[0].timeout).toBe(120_000);
    expect(MockXMLHttpRequest.instances[0].aborted).toBe(true);

    vi.useRealTimers();
  });

  it('returns empty results when retryFailedUploads gets no files', async () => {
    const result = await photoService.retryFailedUploads('gallery-1', []);

    expect(result).toEqual({
      results: [],
      total_files: 0,
      successful_uploads: 0,
      failed_uploads: 0,
    });
  });

  it('retries an image with a fresh upload intent', async () => {
    const failedFile: UploadPreparedFile = {
      ...createFile('retry-fresh.jpg', 1024),
      photo_id: 'stale-photo',
      presigned_data: {
        url: 'https://s3/stale-image',
        headers: { 'Content-Type': 'image/jpeg' },
      },
      presigned_expires_at: Date.now() + 3_600_000,
    };

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: failedFile.filename,
                success: true,
                photo_id: 'fresh-photo',
                presigned_data: {
                  url: 'https://s3/fresh-image',
                  headers: { 'Content-Type': 'image/jpeg' },
                },
              },
            ],
          },
        } as any);
      }
      if (url === '/galleries/gallery-1/photos/batch-confirm') {
        return Promise.resolve({ data: {} } as any);
      }
      return Promise.reject(new Error(`Unexpected url: ${url}`));
    });
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 200 }];

    const result = await photoService.retryFailedUploads('gallery-1', [failedFile]);

    expect(result.successful_uploads).toBe(1);
    expect(MockXMLHttpRequest.instances[0]?.url).toBe('https://s3/fresh-image');
    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/batch-confirm',
      { items: [{ photo_id: 'fresh-photo', success: true }] },
      { signal: undefined },
    );
  });

  it('retries a video with a fresh multipart upload intent', async () => {
    const failedFile: UploadPreparedFile = {
      ...createFile('retry-fresh.mp4', 5, 'video/mp4'),
      photo_id: 'stale-video-photo',
      upload_mode: 'multipart',
      upload_id: 'stale-upload',
      part_size: 5,
      presigned_urls: ['https://s3/stale-part'],
    };

    vi.mocked(api.post).mockImplementation((url) => {
      if (url === '/galleries/gallery-1/photos/batch-presigned') {
        return Promise.resolve({
          data: {
            items: [
              {
                filename: failedFile.filename,
                success: true,
                photo_id: 'fresh-video-photo',
                upload_mode: 'multipart',
                upload_id: 'fresh-upload',
                part_size: 5,
                presigned_urls: ['https://s3/fresh-part'],
              },
            ],
          },
        } as any);
      }
      if (url.includes('/multipart/complete')) {
        return Promise.resolve({ data: {} } as any);
      }
      return Promise.reject(new Error(`Unexpected url: ${url}`));
    });
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 200 }];

    const result = await photoService.retryFailedUploads('gallery-1', [failedFile]);

    expect(result.successful_uploads).toBe(1);
    expect(MockXMLHttpRequest.instances[0]?.url).toBe('https://s3/fresh-part');
    expect(api.post).toHaveBeenCalledWith(
      '/galleries/gallery-1/photos/fresh-video-photo/multipart/complete',
      {
        upload_id: 'fresh-upload',
        parts: [{ ETag: '"etag-1"', PartNumber: 1 }],
      },
      { signal: undefined },
    );
  });

  it('uses demo upload flow and skips API requests when demo mode is enabled', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);

    const file = createFile('demo-upload.jpg', 2048);
    const result = await photoService.uploadPhotosPresigned('demo-gallery-fashion', [file]);

    expect(result).toMatchObject({
      total_files: 1,
      successful_uploads: 1,
      failed_uploads: 0,
    });
    expect(result.results[0]).toMatchObject({
      filename: 'demo-upload.jpg',
      success: true,
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('cancels demo uploads before they mutate the gallery', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);
    const store = getDemoService();
    const before = await store.getGallery('demo-gallery-fashion', { limit: 1, offset: 0 });
    const controller = new AbortController();
    const upload = photoService.uploadPhotosPresigned(
      'demo-gallery-fashion',
      [createFile('cancelled-demo.jpg', 1024)],
      undefined,
      controller.signal,
    );

    controller.abort();

    await expect(upload).rejects.toThrow('Upload cancelled');
    const after = await store.getGallery('demo-gallery-fashion', { limit: 1, offset: 0 });
    expect(after.total_photos).toBe(before.total_photos);
  });

  it('returns completed demo uploads when cancellation happens mid-run', async () => {
    vi.useFakeTimers();
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);
    const store = getDemoService();
    const before = await store.getGallery('demo-gallery-fashion', { limit: 100, offset: 0 });
    const controller = new AbortController();
    const completedFile = createFile('completed-demo.jpg', 1024);
    const pendingFile = createFile('pending-demo.jpg', 1024);

    const upload = photoService.uploadPhotosPresigned(
      'demo-gallery-fashion',
      [completedFile, pendingFile],
      (progress) => {
        if (progress.successCount === 1) controller.abort();
      },
      controller.signal,
    );

    await vi.runAllTimersAsync();
    const result = await upload;

    expect(result).toMatchObject({
      total_files: 1,
      successful_uploads: 1,
      failed_uploads: 0,
      results: [{ filename: 'completed-demo.jpg', success: true }],
    });

    const after = await store.getGallery('demo-gallery-fashion', { limit: 100, offset: 0 });
    expect(after.total_photos).toBe(before.total_photos + 1);
    expect(after.photos.some((photo) => photo.filename === 'completed-demo.jpg')).toBe(true);
    expect(after.photos.some((photo) => photo.filename === 'pending-demo.jpg')).toBe(false);
  });

  it('uses demo rename/delete flow and skips API calls when demo mode is enabled', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);

    const store = getDemoService();
    const seeded = await store.getGallery('demo-gallery-fashion', { limit: 1, offset: 0 });
    const targetPhotoId = seeded.photos[0]?.id;

    expect(targetPhotoId).toBeTruthy();

    const renamed = await photoService.renamePhoto(
      'demo-gallery-fashion',
      targetPhotoId as string,
      'renamed-demo.jpg',
    );
    await photoService.deletePhoto('demo-gallery-fashion', targetPhotoId as string);

    expect(renamed.filename).toBe('renamed-demo.jpg');
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('uses demo batch delete flow and skips API calls when demo mode is enabled', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);

    const store = getDemoService();
    const seeded = await store.getGallery('demo-gallery-fashion', { limit: 2, offset: 0 });
    const targetPhotoIds = seeded.photos.slice(0, 2).map((photo) => photo.id);

    const result = await photoService.deletePhotos('demo-gallery-fashion', targetPhotoIds);

    expect(result.deleted_ids).toEqual(targetPhotoIds);
    expect(result.not_found_ids).toEqual([]);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('uses demo download flow and does not submit browser form when demo mode is enabled', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);
    const submitSpy = vi
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => undefined);

    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:demo-download-url');
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    await photoService.downloadGalleryZip('demo-gallery-fashion', originalOptions, wait);

    expect(submitSpy).not.toHaveBeenCalled();
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:demo-download-url');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('uses demo single-photo download flow and skips the protected browser form', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);
    const submitSpy = vi
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => undefined);
    let clickedHref = '';
    let clickedDownload = '';
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedHref = this.href;
      clickedDownload = this.download;
    });

    const store = getDemoService();
    const seeded = await store.getGallery('demo-gallery-fashion', { limit: 1, offset: 0 });
    const targetPhoto = seeded.photos[0];

    expect(targetPhoto).toBeTruthy();

    await photoService.downloadPhoto('demo-gallery-fashion', targetPhoto.id, originalOptions);

    expect(submitSpy).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const expectedLink = document.createElement('a');
    expectedLink.href = targetPhoto.url;
    expect(clickedHref).toBe(expectedLink.href);
    expect(clickedDownload).toBe(targetPhoto.filename);
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });
});
