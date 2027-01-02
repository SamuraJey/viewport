import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { photoService } from '../../services/photoService';
import { getDemoService } from '../../services/demoService';
import { api } from '../../lib/api';
import { isDemoModeEnabled } from '../../lib/demoMode';
import { useAuthStore } from '../../stores/authStore';
import { MAX_UPLOAD_FILE_SIZE_BYTES, MAX_UPLOAD_FILE_SIZE_MB } from '../../constants/upload';
import type { ConfirmPhotoUploadItem, PhotoUploadProgress, UploadPreparedFile } from '../../types';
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
  | { type: 'load'; status?: number; statusText?: string; progress?: number; body?: string; retryAfter?: string }
  | { type: 'error' }
  | { type: 'timeout' }
  | { type: 'manual'; status?: number };

class MockXMLHttpRequest {
  static sendQueue: XhrBehavior[] = [];
  static instances: MockXMLHttpRequest[] = [];

  status = 200;
  responseText = '';
  retryAfter?: string;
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
    if (name.toLowerCase() === 'retry-after') return this.retryAfter ?? null;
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
      this.responseText = behavior.body ?? '';
      this.retryAfter = behavior.retryAfter;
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

const confirmReply = ({ items }: { items: ConfirmPhotoUploadItem[] }) => ({
  headers: {}, data: { items: items.map(({ photo_id, success }) => ({ photo_id, success, ...(success ? {} : { error: 'upload_failed' }) })) },
});

const httpUploadError = (status: number, detail?: unknown, retryAfter?: string) => {
  const headers = new AxiosHeaders(retryAfter ? { 'Retry-After': retryAfter } : {});
  return new AxiosError(`HTTP ${status}`, undefined, undefined, undefined, {
    status, statusText: '', data: { detail }, headers, config: { headers },
  });
};

const signedImage = (filename: string, url = filename) => ({
  filename, photo_id: `id:${filename}`, file_size: 100, success: true,
  presigned_data: { url: `https://s3/${url}`, headers: {} }, expires_in: 900,
});

const imageQueue = (length: number) => Array.from({ length }, (_, index) => createFile(`${index + 1}.jpg`, 100));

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
            client_upload_id: expect.any(String),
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

    vi.mocked(api.post).mockImplementation((url, body) => {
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
        return Promise.resolve(confirmReply(body));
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
    expect(snapshots[0].files['b.jpg'].status).toBe('queued');
    expect(snapshots.some((snapshot) => snapshot.files['a.jpg'].status === 'confirming' && snapshot.successCount === 0)).toBe(true);
    expect(lastProgress.files['a.jpg'].status).toBe('success');
    expect(lastProgress.files['b.jpg'].status).toBe('success');
    const unchangedIndex = snapshots.findIndex(
      (snapshot) =>
        snapshot.files['b.jpg'].status === 'confirming' && snapshot.changedFilenames.length === 1,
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

    vi.mocked(api.post).mockImplementation((url, body) => {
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
        return Promise.resolve(confirmReply(body));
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
    const onAccepted = vi.fn();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });

    vi.mocked(api.post).mockImplementation((url, body) => {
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
        return Promise.resolve(confirmReply(body));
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
      { paused: () => false, waitUntilResumed: async () => {}, onAccepted, onSettled: settle },
    );

    await vi.waitFor(() => expect(MockXMLHttpRequest.instances).toHaveLength(2));
    controller.abort();

    await uploadPromise;
    await settled;
    expect(onAccepted).toHaveBeenCalledOnce();
    expect(onAccepted).toHaveBeenCalledWith(fileA);
    expect(vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/batch-confirm'))
      .flatMap(([, body]) => body.items)).toEqual([
      { photo_id: 'photo-a', success: true }, { photo_id: 'photo-b', success: false },
    ]);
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
        vi.mocked(api.post).mockImplementation(async (url, body) => {
          if (url.endsWith('/batch-confirm')) return confirmReply(body);
          return { headers: {}, data: { items: [{
            filename: file.filename, success: true, photo_id: 'photo-1',
            presigned_data: { url: 'https://s3/upload', headers: {} },
          }] } };
        });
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
      vi.mocked(api.post).mockImplementation((url, body) => {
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
        return confirmation.then(() => confirmReply(body));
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
      await expect(upload).resolves.toMatchObject({ successful_uploads: 0, total_files: 0 });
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

    vi.mocked(api.post).mockImplementation((url, body) => {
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
        return Promise.resolve(confirmReply(body));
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
      .mockRejectedValueOnce(httpUploadError(503))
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

    vi.mocked(api.post).mockImplementation((url, body) => {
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
        return Promise.resolve(confirmReply(body));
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

  it('signs a new multipart upload only after the previous reservation is definitively gone', async () => {
    const failedFile: UploadPreparedFile = {
      ...createFile('retry-fresh.mp4', 5, 'video/mp4'),
      photo_id: 'stale-video-photo',
      upload_mode: 'multipart',
      upload_id: 'stale-upload',
      part_size: 5,
      presigned_urls: ['https://s3/stale-part'],
    };

    vi.mocked(api.post).mockImplementation((url) => {
      if (url.endsWith('/stale-video-photo/multipart/resume')) return Promise.reject(httpUploadError(410));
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

  it('keeps a 1000-photo queue fed despite 2s signing latency and counts only accepted IDs', async () => {
    vi.useFakeTimers();
    const files = imageQueue(1000);
    const accepted = new Set<string>();
    let signing = 0;
    let maxSigning = 0;
    let maxConfirmBatch = 0;
    let maxPresignBatch = 0;
    let latest: PhotoUploadProgress | undefined;
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) {
        maxConfirmBatch = Math.max(maxConfirmBatch, body.items.length);
        return { headers: {}, data: { items: body.items.map(({ photo_id }: ConfirmPhotoUploadItem) => {
          const success = photo_id !== 'id:99.jpg';
          if (success) accepted.add(photo_id);
          return { photo_id, success, error: success ? undefined : 'Photo not found' };
        }) } };
      }
      maxPresignBatch = Math.max(maxPresignBatch, body.files.length);
      maxSigning = Math.max(maxSigning, ++signing);
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      signing--;
      return { headers: {}, data: { items: body.files.map(({ filename }: UploadPreparedFile) => signedImage(filename)) } };
    });
    const send = MockXMLHttpRequest.prototype.send;
    vi.spyOn(MockXMLHttpRequest.prototype, 'send').mockImplementation(function (this: MockXMLHttpRequest, file) {
      MockXMLHttpRequest.sendQueue.push({ type: 'manual' });
      send.call(this, file);
      setTimeout(() => this.respond(), 300);
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', files, (progress) => { latest = progress; });
    await vi.runAllTimersAsync();
    const result = await upload;
    expect(maxSigning).toBe(1);
    expect(maxConfirmBatch).toBeLessThanOrEqual(100);
    expect(maxPresignBatch).toBeLessThanOrEqual(50);
    expect(result.successful_uploads).toBe(999);
    expect(result.failed_uploads).toBe(1);
    expect(result.successful_uploads).toBe(accepted.size);
    expect(latest).toMatchObject({ transferredFiles: 1000, confirmedFiles: 999, percentage: 100, etaSeconds: 0 });
    // Four slots wait for the first 2s response; subsequent refills should
    // overlap transfers rather than costing ~8s of worker time each.
    expect(latest?.idleWorkerMs).toBeLessThan(18_000);
  });

  it('starts photo 51 while photo 50 is still stuck and confirms before queue completion', async () => {
    vi.useFakeTimers();
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      const items = body.files.map(({ filename }: UploadPreparedFile) => signedImage(filename));
      return { headers: {}, data: { items } };
    });
    const send = MockXMLHttpRequest.prototype.send;
    vi.spyOn(MockXMLHttpRequest.prototype, 'send').mockImplementation(function (this: MockXMLHttpRequest, file) {
      if (file.name === '50.jpg') MockXMLHttpRequest.sendQueue.push({ type: 'manual' });
      send.call(this, file);
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', imageQueue(51));
    await vi.advanceTimersByTimeAsync(2000);
    const stuck = MockXMLHttpRequest.instances.find(({ url }) => url.endsWith('/50.jpg'));
    expect(stuck?.pendingBehavior).toBeDefined();
    expect(MockXMLHttpRequest.instances.some(({ url }) => url.endsWith('/51.jpg'))).toBe(true);
    expect(vi.mocked(api.post).mock.calls.some(([url, body]) =>
      url.endsWith('/batch-confirm') && body.items.some(({ photo_id }: ConfirmPhotoUploadItem) => photo_id === 'id:51.jpg'))).toBe(true);
    stuck?.respond();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 51 });
  });

  it('does not exhaust attempts across a 30s offline stall and resumes the same image', async () => {
    vi.useFakeTimers();
    let paused = false;
    let resume!: () => void;
    vi.mocked(api.post).mockImplementation(async (url, body) => url.endsWith('/batch-confirm')
      ? confirmReply(body) : { headers: {}, data: { items: [signedImage('offline.jpg')] } });
    MockXMLHttpRequest.sendQueue = [{ type: 'manual' }];
    const file = createFile('offline.jpg', 100);
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file], undefined, undefined, {
      paused: () => paused,
      waitUntilResumed: () => new Promise((resolve) => { resume = resolve; }),
    });
    await vi.advanceTimersByTimeAsync(0);
    paused = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(MockXMLHttpRequest.instances[0].aborted).toBe(true);
    expect(file.transferred).toBeUndefined();
    paused = false;
    resume();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(MockXMLHttpRequest.instances.map(({ url }) => url)).toEqual(['https://s3/offline.jpg', 'https://s3/offline.jpg']);
  });

  it('replays lost image presign and confirmation responses but transfers only once', async () => {
    vi.useFakeTimers();
    const file = createFile('lost.jpg', 100);
    const clientIds: string[] = [];
    const confirmations: ConfirmPhotoUploadItem[][] = [];
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) {
        confirmations.push(body.items);
        if (confirmations.length === 1) throw new Error('response lost after acceptance');
        return confirmReply(body);
      }
      clientIds.push(body.files[0].client_upload_id);
      if (clientIds.length === 1) throw new Error('response lost after reservation');
      return { headers: {}, data: { items: [signedImage(file.filename)] } };
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(clientIds).toEqual([file.client_upload_id, file.client_upload_id]);
    expect(confirmations).toEqual(Array.from({ length: 2 }, () => [{ photo_id: 'id:lost.jpg', success: true }]));
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  it('keeps uncertain transfers for confirm-only manual retries but clears a definitively lost photo', async () => {
    vi.useFakeTimers();
    const file = createFile('checkpoint.jpg', 100);
    let mode: 'missing-response-item' | 'missing-photo' | 'accepted' = 'missing-response-item';
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (!url.endsWith('/batch-confirm')) return { headers: {}, data: { items: [signedImage(file.filename)] } };
      if (mode === 'accepted') return confirmReply(body);
      return { headers: {}, data: { items: mode === 'missing-photo'
        ? [{ photo_id: 'id:checkpoint.jpg', success: false, error: 'Photo not found' }] : [] } };
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ failed_uploads: 1 });
    expect(file).toMatchObject({ transferred: true, photo_id: 'id:checkpoint.jpg' });
    mode = 'missing-photo';
    await expect(photoService.retryFailedUploads('gallery-1', [file])).resolves.toMatchObject({ failed_uploads: 1 });
    expect(file.transferred).toBeUndefined();
    expect(file.client_upload_id).toBeUndefined();
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    mode = 'accepted';
    await expect(photoService.retryFailedUploads('gallery-1', [file])).resolves.toMatchObject({ successful_uploads: 1 });
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    expect(file.accepted).toBe(true);
  });

  it('refreshes an explicitly expired URL just in time under the same client ID', async () => {
    vi.useFakeTimers();
    const file = createFile('expiry.jpg', 100);
    const clientIds: string[] = [];
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      clientIds.push(body.files[0].client_upload_id);
      return { headers: {}, data: { items: [signedImage(file.filename, `url-${clientIds.length}`)] } };
    });
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 403, body: '<Code>RequestExpired</Code>' }];
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(clientIds).toEqual([file.client_upload_id, file.client_upload_id]);
    expect(MockXMLHttpRequest.instances.map(({ url }) => url)).toEqual(['https://s3/url-1', 'https://s3/url-2']);
  });

  it('creates a new client ID once a restored reservation is definitively gone', async () => {
    const staleId = crypto.randomUUID();
    const file = { ...createFile('stale.jpg', 100), client_upload_id: staleId, photo_id: 'stale' };
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      return { headers: {}, data: { items: [body.files[0].client_upload_id === staleId
        ? { filename: file.filename, success: false, error: 'Upload intent is no longer available' }
        : signedImage(file.filename)] } };
    });
    await expect(photoService.uploadPhotosPresigned('gallery-1', [file])).resolves.toMatchObject({ successful_uploads: 1 });
    expect(file.client_upload_id).not.toBe(staleId);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  it('renews a slow active PUT and confirms it during manual pause without resending the file', async () => {
    vi.useFakeTimers();
    const file = createFile('slow.jpg', 1000);
    let paused = false;
    let resume!: () => void;
    const clientIds: string[] = [];
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      clientIds.push(body.files[0].client_upload_id);
      return { headers: {}, data: { items: [signedImage(file.filename)] } };
    });
    MockXMLHttpRequest.sendQueue = [{ type: 'manual' }];
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file], undefined, undefined, {
      paused: () => paused, offline: () => false,
      waitUntilResumed: () => new Promise((resolve) => { resume = resolve; }),
    });
    await vi.advanceTimersByTimeAsync(0);
    paused = true;
    const xhr = MockXMLHttpRequest.instances[0];
    for (let index = 1; index <= 25; index++) {
      await vi.advanceTimersByTimeAsync(25_000);
      xhr.uploadProgress?.({ loaded: index } as ProgressEvent);
    }
    expect(clientIds).toEqual([file.client_upload_id, file.client_upload_id]);
    xhr.respond();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(resume).toBeUndefined();
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds transferred files awaiting replies while the confirmation connection stalls', async () => {
    vi.useFakeTimers();
    const files = imageQueue(220);
    let reply: (() => void) | undefined;
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) {
        if (!reply) await new Promise<void>((resolve) => { reply = resolve; });
        return confirmReply(body);
      }
      return { headers: {}, data: { items: body.files.map(({ filename }: UploadPreparedFile) => signedImage(filename)) } };
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', files);
    await vi.advanceTimersByTimeAsync(0);
    expect(files.filter(({ transferred }) => transferred).length).toBeLessThanOrEqual(100);
    expect(files.filter(({ transferred }) => transferred).length).toBeGreaterThan(10);
    expect(reply).toBeDefined();
    reply?.();
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 220 });
  });

  it('checkpoints successful PUTs immediately even while large-queue progress and confirmation are stalled', async () => {
    vi.useFakeTimers();
    const files = imageQueue(25);
    const transferred = new Set<string>();
    let reply!: () => void;
    vi.mocked(api.post).mockImplementation(async (url, body) => url.endsWith('/batch-confirm')
      ? new Promise((resolve) => { reply = () => resolve(confirmReply(body)); })
      : { headers: {}, data: { items: body.files.map(({ filename }: UploadPreparedFile) => signedImage(filename)) } });
    const onProgress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', files, onProgress, undefined, {
      paused: () => false, waitUntilResumed: async () => {},
      onCheckpoint: (changes) => { for (const file of changes) if (file.transferred && !file.accepted) transferred.add(file.filename); },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(transferred).toEqual(new Set(files.map(({ filename }) => filename)));
    expect(files.every(({ accepted }) => !accepted)).toBe(true);
    while (reply) {
      const respond = reply;
      reply = undefined!;
      respond();
      await vi.runAllTimersAsync();
    }
    await expect(upload).resolves.toMatchObject({ successful_uploads: files.length });
    expect(onProgress.mock.lastCall?.[0].remainingBytes).toBe(0);
  });

  it('drains every restored transfer after cancel without waiting for the first stalled confirmation', async () => {
    vi.useFakeTimers();
    const files = imageQueue(147).map((file) => ({ ...file, transferred: true, photo_id: `id:${file.filename}` }));
    const controller = new AbortController();
    const events: string[] = [];
    const submitted: ConfirmPhotoUploadItem[][] = [];
    let reply!: () => void;
    vi.mocked(api.post).mockImplementation(async (_url, body) => {
      submitted.push(body.items);
      if (submitted.length === 1) return new Promise((resolve) => { reply = () => resolve(confirmReply(body)); });
      return confirmReply(body);
    });
    controller.abort();
    await photoService.uploadPhotosPresigned('gallery-1', files, undefined, controller.signal, {
      paused: () => false, waitUntilResumed: async () => {},
      onAccepted: ({ filename }) => events.push(filename), onSettled: () => events.push('settled'),
    });
    expect(submitted).toHaveLength(1);
    expect(events).toEqual([]);
    reply();
    await vi.runAllTimersAsync();
    expect(submitted.every((items) => items.length <= 100 && items.every(({ success }) => success))).toBe(true);
    expect(submitted.flatMap((items) => items.map(({ photo_id }) => photo_id))).toEqual(files.map(({ photo_id }) => photo_id));
    expect(events).toEqual([...files.map(({ filename }) => filename), 'settled']);
  });

  it('renews expired multipart URLs for the same reservation and does not resend saved parts', async () => {
    vi.useFakeTimers();
    const video: UploadPreparedFile = { ...createFile('renew.mp4', 2, 'video/mp4'), photo_id: 'video', upload_mode: 'multipart', upload_id: 'upload',
      part_size: 1, presigned_urls: ['https://s3/part-one', 'https://s3/old-two'], presigned_expires_at: Date.now() + 900_000,
      parts_etags: [{ ETag: 'previous', PartNumber: 1 }] };
    const partsAtComplete: unknown[] = [];
    const onCheckpoint = vi.fn();
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 403, body: 'ExpiredToken' }, { type: 'load', status: 200 }];
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/multipart/resume')) {
        return { headers: {}, data: { success: true, photo_id: 'video', upload_mode: 'multipart', upload_id: 'upload', part_size: 1,
          presigned_urls: ['https://s3/new-one', 'https://s3/new-two'], expires_in: 900 } };
      }
      expect(url).toContain('/video/multipart/complete');
      expect(video.transferred).toBe(true);
      expect(onCheckpoint).toHaveBeenCalled();
      partsAtComplete.push(body.parts);
      return { headers: {}, data: {} };
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], undefined, undefined, { paused: () => false, waitUntilResumed: async () => {}, onCheckpoint });
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(api.post).toHaveBeenCalledWith('/galleries/gallery-1/photos/video/multipart/resume', { upload_id: 'upload' }, expect.any(Object));
    expect(MockXMLHttpRequest.instances.map(({ url }) => url)).toEqual(['https://s3/old-two', 'https://s3/new-two']);
    expect(partsAtComplete).toEqual([[{ ETag: 'previous', PartNumber: 1 }, { ETag: '"etag-2"', PartNumber: 2 }]]);
  });

  it('retains multipart recovery metadata after a lost completion response and resumes without another PUT', async () => {
    vi.useFakeTimers();
    const video = createFile('complete-replay.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/complete') ? Promise.reject(new Error('Response lost')) : sign(url, ...args));
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ failed_uploads: 1 });
    expect(video).toMatchObject({ photo_id: 'video-photo', upload_id: 'video-upload', transferred: true, parts_etags: [{ PartNumber: 1 }] });
    vi.mocked(api.get).mockResolvedValue({ headers: {}, data: { status: 'accepted' } });
    const postCount = vi.mocked(api.post).mock.calls.length;
    await expect(photoService.retryFailedUploads('gallery-1', [video])).resolves.toMatchObject({ successful_uploads: 1 });
    expect(vi.mocked(api.post).mock.calls).toHaveLength(postCount);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  it('resumes the same multipart reservation when an operation lease expires', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const video: UploadPreparedFile = { ...createFile('wait.mp4', 1, 'video/mp4'), photo_id: 'video', upload_id: 'existing', upload_mode: 'multipart' };
    vi.mocked(api.get).mockImplementation(async () => ({ headers: {}, data: { status: Date.now() - start < 60_000 ? 'completing' : 'pending' } }));
    vi.mocked(api.post).mockImplementation(async (url) => {
      if (url.endsWith('/multipart/resume')) {
        if (Date.now() - start < 60_000) throw httpUploadError(409);
        return { headers: {}, data: { success: true, photo_id: 'video', upload_id: 'existing', upload_mode: 'multipart', part_size: 1, presigned_urls: ['https://s3/resumed'] } };
      }
      if (url.endsWith('/multipart/complete')) return { headers: {}, data: {} };
      throw new Error(`Unexpected URL: ${url}`);
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(MockXMLHttpRequest.instances.map(({ url }) => url)).toEqual(['https://s3/resumed']);
  });

  it.each(['accepted', 'pending'] as const)('reconciles multipart completion through a lease ending in %s without a second PUT', async (state) => {
    vi.useFakeTimers();
    const start = Date.now();
    const video = createFile('complete-lease.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/complete') && Date.now() - start < 60_000
      ? Promise.reject(httpUploadError(409)) : sign(url, ...args));
    vi.mocked(api.get).mockImplementation(async () => ({ headers: {}, data: { status: Date.now() - start < 60_000 ? 'completing' : state } }));
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(video.accepted).toBeUndefined();
    expect(vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/multipart/complete'))).toHaveLength(1);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/multipart/complete'))).toHaveLength(state === 'accepted' ? 1 : 2);
  });

  it('recognizes acceptance while waiting to resume and never uploads or allocates another reservation', async () => {
    vi.useFakeTimers();
    const video: UploadPreparedFile = { ...createFile('already-done.mp4', 1, 'video/mp4'), photo_id: 'video', upload_id: 'existing', upload_mode: 'multipart' };
    vi.mocked(api.post).mockRejectedValueOnce(httpUploadError(409));
    vi.mocked(api.get).mockResolvedValueOnce({ headers: {}, data: { status: 'completing' } })
      .mockResolvedValueOnce({ headers: {}, data: { status: 'accepted' } });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(api.post).toHaveBeenCalledOnce();
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
  });

  it.each(['accepted', 'pending'] as const)('discards safely when a lease transitions to %s', async (state) => {
    vi.useFakeTimers();
    const start = Date.now();
    const video = { name: 'discard-lease.mp4', type: 'video/mp4', upload_mode: 'multipart' as const, photo_id: 'video', upload_id: 'existing' };
    vi.mocked(api.get).mockImplementation(async () => ({ headers: {}, data: { status: Date.now() - start < 60_000 ? 'aborting' : state } }));
    vi.mocked(api.post).mockResolvedValue({ headers: {}, data: {} });
    const discard = photoService.discardUploadSession('gallery-1', [video]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(api.post).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await discard;
    expect(vi.mocked(api.post).mock.calls.map(([url]) => url)).toEqual(state === 'accepted' ? [] : ['/galleries/gallery-1/photos/video/multipart/abort']);
  });

  it('stops polling at a deadline or on discard cancellation without aborting a busy reservation', async () => {
    vi.useFakeTimers();
    const video = { name: 'discard-busy.mp4', type: 'video/mp4', upload_mode: 'multipart' as const, photo_id: 'video', upload_id: 'existing' };
    vi.mocked(api.get).mockResolvedValue({ headers: {}, data: { status: 'completing' } });
    const controller = new AbortController();
    await Promise.all([
      expect(photoService.discardUploadSession('gallery-1', [video], controller.signal)).rejects.toMatchObject({ name: 'AbortError' }),
      vi.advanceTimersByTimeAsync(500).then(() => controller.abort()),
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([
      expect(photoService.discardUploadSession('gallery-1', [video])).rejects.toMatchObject({ statusCode: 409 }),
      vi.advanceTimersByTimeAsync(65_000),
    ]);
    expect(api.post).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([404, 410])('restores byte and rate accounting when multipart replacement follows HTTP %i', async (status) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const video: UploadPreparedFile = { ...createFile('replace.mp4', 2, 'video/mp4'), photo_id: 'stale', upload_id: 'old', upload_mode: 'multipart',
      part_size: 1, presigned_expires_at: Date.now() + 900_000, presigned_urls: ['https://s3/old-one', 'https://s3/old-two'] };
    mockMultipartUploadApi(video.filename, 2);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/resume') ? Promise.reject(httpUploadError(status)) : sign(url, ...args));
    MockXMLHttpRequest.sendQueue = [{ type: 'manual' }, { type: 'load', status: 403, body: 'ExpiredToken' }, { type: 'manual' }, { type: 'manual' }];
    const onProgress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], onProgress);
    await vi.advanceTimersByTimeAsync(50);
    MockXMLHttpRequest.instances[0]?.respond();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ loaded: 0, remainingBytes: 2, bytesPerSecond: 0 });
    expect(MockXMLHttpRequest.instances).toHaveLength(4);
    MockXMLHttpRequest.instances[2].respond();
    await vi.advanceTimersByTimeAsync(0);
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ loaded: 1, remainingBytes: 1, etaSeconds: 1 });
    expect(onProgress.mock.lastCall?.[0].bytesPerSecond).toBeCloseTo(1000 / 900);
    MockXMLHttpRequest.instances[3].respond();
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ loaded: 2, remainingBytes: 0, etaSeconds: 0 });
  });

  it('honors HTTP Retry-After and retains structured 429 feedback after retries', async () => {
    vi.useFakeTimers();
    const rateLimited = httpUploadError(429, [{ msg: 'Upload request throttled' }], '3');
    vi.mocked(api.post).mockRejectedValue(rateLimited);
    const progress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [createFile('limited.jpg', 1)], progress);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(api.post).toHaveBeenCalledOnce();
    expect(progress.mock.lastCall?.[0]).toMatchObject({ rateLimit: { error: { statusCode: 429, retryAfterSeconds: 3 } } });
    await vi.advanceTimersByTimeAsync(1);
    expect(api.post).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ results: [{ feedback: { error: { statusCode: 429, retryAfterSeconds: 3, responseMessage: 'Upload request throttled' } } }] });
  });

  it('honors an HTTP-date Retry-After on batch confirmation and clears the banner on recovery', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    let confirms = 0;
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-presigned')) return { headers: {}, data: { items: [signedImage('confirm.jpg')] } };
      if (++confirms === 1) throw httpUploadError(429, 'Throttled', new Date(Date.now() + 4_000).toUTCString());
      return confirmReply(body);
    });
    const progress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [createFile('confirm.jpg', 1)], progress);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(confirms).toBe(1);
    expect(progress.mock.lastCall?.[0].rateLimit).toMatchObject({ error: { retryAfterSeconds: 4 } });
    await vi.advanceTimersByTimeAsync(1);
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(confirms).toBe(2);
    expect(progress.mock.lastCall?.[0].rateLimit).toBeUndefined();
  });

  it.each(['image', 'video'] as const)('honors a Retry-After exposed by a throttled %s PUT', async (media) => {
    vi.useFakeTimers();
    const image = media === 'image';
    const file = createFile(image ? 'limited.jpg' : 'limited.mp4', 1, image ? 'image/jpeg' : 'video/mp4');
    if (image) vi.mocked(api.post).mockImplementation(async (url, body) => url.endsWith('/batch-confirm')
      ? confirmReply(body) : { headers: {}, data: { items: [signedImage(file.filename)] } });
    else mockMultipartUploadApi(file.filename, 1);
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 429, retryAfter: '5' }];
    const progress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file], progress);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(progress.mock.lastCall?.[0].rateLimit).toMatchObject({ error: { statusCode: 429, retryAfterSeconds: 5 } });
    await vi.advanceTimersByTimeAsync(1);
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
  });

  it('honors Retry-After on a multipart status probe instead of issuing completion again early', async () => {
    vi.useFakeTimers();
    const video = createFile('status-throttle.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/complete') ? Promise.reject(httpUploadError(409)) : sign(url, ...args));
    vi.mocked(api.get).mockRejectedValueOnce(httpUploadError(429, 'Throttled', '4'))
      .mockResolvedValueOnce({ headers: {}, data: { status: 'accepted' } });
    const progress = vi.fn<(progress: PhotoUploadProgress) => void>();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], progress);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(api.get).toHaveBeenCalledOnce();
    expect(progress.mock.lastCall?.[0].rateLimit).toMatchObject({ error: { statusCode: 429, retryAfterSeconds: 4 } });
    await vi.advanceTimersByTimeAsync(1);
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/multipart/complete'))).toHaveLength(1);
  });

  it('honors Retry-After from multipart completion and does not upload the parts again', async () => {
    vi.useFakeTimers();
    const video = createFile('complete-throttle.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    let completions = 0;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/complete') && ++completions === 1
      ? Promise.reject(httpUploadError(429, 'Throttled', '5')) : sign(url, ...args));
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(completions).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(upload).resolves.toMatchObject({ successful_uploads: 1 });
    expect(completions).toBe(2);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  it('preserves normalized discard rate limits after honoring the wait on status retries', async () => {
    vi.useFakeTimers();
    vi.mocked(api.get).mockRejectedValue(httpUploadError(429, 'Status check throttled', '4'));
    const video = { name: 'discard-throttle.mp4', type: 'video/mp4', photo_id: 'video', upload_id: 'existing' };
    await Promise.all([
      expect(photoService.discardUploadSession('gallery-1', [video])).rejects.toMatchObject({ statusCode: 429, retryAfterSeconds: 4, responseMessage: 'Status check throttled' }),
      (async () => {
        await vi.advanceTimersByTimeAsync(3_999);
        expect(api.get).toHaveBeenCalledOnce();
        await vi.runAllTimersAsync();
      })(),
    ]);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('retains multipart recovery when a storage PUT returns 404 without API confirmation that the reservation is gone', async () => {
    const video = createFile('storage-missing.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 404 }];
    await expect(photoService.uploadPhotosPresigned('gallery-1', [video])).resolves.toMatchObject({ failed_uploads: 1 });
    expect(video).toMatchObject({ photo_id: 'video-photo', upload_id: 'video-upload' });
    expect(api.post).toHaveBeenCalledOnce();
  });

  it('waits for the final multipart checkpoint without blocking other uploads', async () => {
    vi.useFakeTimers();
    const video = createFile('durable.mp4', 1, 'video/mp4');
    const image = createFile('independent.jpg', 1);
    mockMultipartUploadApi(video.filename, 1);
    const multipart = vi.mocked(api.post).getMockImplementation()!;
    vi.mocked(api.post).mockImplementation((url, body, config) => {
      if (url.endsWith('/batch-confirm')) return Promise.resolve(confirmReply(body));
      if (url.endsWith('/batch-presigned') && body.files[0].filename === image.filename) {
        return Promise.resolve({ headers: {}, data: { items: [signedImage(image.filename)] } });
      }
      return multipart(url, body, config);
    });
    let commit!: () => void;
    const durable = new Promise<void>((resolve) => { commit = resolve; });
    const onCheckpoint = vi.fn((files: readonly UploadPreparedFile[]) =>
      files[0] === video && video.transferred && !video.accepted ? durable : undefined);
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video, image], undefined, undefined, {
      paused: () => false, waitUntilResumed: async () => {}, onCheckpoint,
    });
    await vi.runAllTimersAsync();
    expect(onCheckpoint).toHaveBeenCalledWith([expect.objectContaining({ photo_id: 'video-photo', upload_id: 'video-upload', transferred: true,
      parts_etags: [{ ETag: '"etag-1"', PartNumber: 1 }] })]);
    expect(image.accepted).toBe(true);
    expect(video.accepted).toBeUndefined();
    expect(vi.mocked(api.post).mock.calls.some(([url]) => url.endsWith('/multipart/complete'))).toBe(false);
    commit();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 2 });
  });

  it('returns on cancel while the final multipart checkpoint is pending, then reconciles only after it drains', async () => {
    vi.useFakeTimers();
    const video = createFile('checkpoint-cancel.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    vi.mocked(api.get).mockResolvedValue({ headers: {}, data: { status: 'pending' } });
    const controller = new AbortController();
    let commit!: () => void;
    const durable = new Promise<void>((resolve) => { commit = resolve; });
    const onSettled = vi.fn();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], undefined, controller.signal, {
      paused: () => false, waitUntilResumed: async () => {}, onSettled,
      onCheckpoint: () => video.transferred && !video.accepted ? durable : undefined,
    });
    await vi.runAllTimersAsync();
    expect(video.transferred).toBe(true);
    controller.abort();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 0 });
    expect(onSettled).not.toHaveBeenCalled();
    expect(vi.mocked(api.post).mock.calls.some(([url]) => url.endsWith('/multipart/complete'))).toBe(false);
    commit();
    await vi.runAllTimersAsync();
    expect(video.accepted).toBe(true);
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it('returns on cancel while multipart abort is stalled, keeping the ID until cleanup is acknowledged', async () => {
    vi.useFakeTimers();
    const video = createFile('abort-stall.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/abort')
      ? new Promise((resolve) => { release = () => resolve({ headers: {}, data: {} }); }) : sign(url, ...args));
    MockXMLHttpRequest.sendQueue = [{ type: 'manual' }];
    const controller = new AbortController();
    const onSettled = vi.fn();
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], undefined, controller.signal, { paused: () => false, waitUntilResumed: async () => {}, onSettled });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await upload;
    expect(video.photo_id).toBe('video-photo');
    expect(onSettled).not.toHaveBeenCalled();
    release();
    await vi.runAllTimersAsync();
    expect(video.photo_id).toBeUndefined();
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it('reports late multipart completion after cancel but before settlement', async () => {
    vi.useFakeTimers();
    const video = createFile('complete-stall.mp4', 1, 'video/mp4');
    mockMultipartUploadApi(video.filename, 1);
    const sign = vi.mocked(api.post).getMockImplementation()!;
    let complete!: () => void;
    vi.mocked(api.post).mockImplementation((url, ...args) => url.endsWith('/multipart/complete')
      ? new Promise((resolve) => { complete = () => resolve({ headers: {}, data: {} }); }) : sign(url, ...args));
    const controller = new AbortController();
    const events: string[] = [];
    const upload = photoService.uploadPhotosPresigned('gallery-1', [video], undefined, controller.signal, {
      paused: () => false, waitUntilResumed: async () => {}, onAccepted: ({ filename }) => events.push(filename), onSettled: () => events.push('settled'),
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 0 });
    expect(video).toMatchObject({ photo_id: 'video-photo', transferred: true });
    expect(events).toEqual([]);
    complete();
    await vi.runAllTimersAsync();
    expect(events).toEqual([video.filename, 'settled']);
  });

  it('restores accepted photos without creating throughput or issuing any requests', async () => {
    const files = imageQueue(800).map((file) => ({ ...file, photo_id: file.filename, accepted: true }));
    const progress = vi.fn();
    const result = await photoService.uploadPhotosPresigned('gallery-1', files, progress);
    expect(result.successful_uploads).toBe(800);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ bytesPerSecond: 0, confirmedFiles: 800, remainingBytes: 0 }));
    expect(api.post).not.toHaveBeenCalled();
  });

  it('cleans up unused reservations even when a prefetch response arrives after cancellation', async () => {
    vi.useFakeTimers();
    const files = imageQueue(70);
    const released = new Set<string>();
    const controller = new AbortController();
    let signCalls = 0;
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) {
        for (const item of body.items) if (!item.success) released.add(item.photo_id);
        return confirmReply(body);
      }
      if (++signCalls === 2) await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      return { headers: {}, data: { items: body.files.map(({ filename }: UploadPreparedFile) => signedImage(filename)) } };
    });
    const send = MockXMLHttpRequest.prototype.send;
    vi.spyOn(MockXMLHttpRequest.prototype, 'send').mockImplementation(function (this: MockXMLHttpRequest, file) {
      if (Number.parseInt(file.name) >= 35) MockXMLHttpRequest.sendQueue.push({ type: 'manual' });
      send.call(this, file);
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', files, undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(signCalls).toBe(2);
    controller.abort();
    await upload;
    await vi.runAllTimersAsync();
    expect(released).toEqual(new Set(files.slice(34).map(({ filename }) => `id:${filename}`)));
    expect(MockXMLHttpRequest.instances.every((xhr) => !xhr.pendingBehavior || xhr.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([400, 413])('does not retry an unqualified %i PUT and releases the reservation', async (status) => {
    const file = createFile('invalid-put.jpg', 100);
    vi.mocked(api.post).mockImplementation(async (url, body) => url.endsWith('/batch-confirm')
      ? confirmReply(body) : { headers: {}, data: { items: [signedImage(file.filename)] } });
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status }];
    await expect(photoService.uploadPhotosPresigned('gallery-1', [file])).resolves.toMatchObject({ failed_uploads: 1 });
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(file.photo_id).toBeUndefined();
  });

  it('stops signing on quota exhaustion and keeps the quota reason for all unsigned files', async () => {
    const files = imageQueue(160);
    vi.mocked(api.post).mockRejectedValue(httpUploadError(507));
    const result = await photoService.uploadPhotosPresigned('gallery-1', files);
    expect(result.failed_uploads).toBe(160);
    expect(result.results.every(({ error }) => error === 'quota_exceeded')).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
  });

  it('replays existing image intents without reserving more quota after a 507', async () => {
    const pending = { ...createFile('pending.jpg', 1), client_upload_id: 'old-key', presignPending: true };
    const fresh = createFile('fresh.jpg', 1);
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      if (!body.replay_only) throw httpUploadError(507);
      return { headers: {}, data: { items: [signedImage(pending.filename)] } };
    });
    const result = await photoService.uploadPhotosPresigned('gallery-1', [pending, fresh]);
    expect(vi.mocked(api.post).mock.calls.filter(([, body]) => body.replay_only).map(([, body]) => body.files)).toEqual([
      [expect.objectContaining({ filename: pending.filename, client_upload_id: 'old-key' })],
    ]);
    expect(result.results).toMatchObject([{ filename: pending.filename, success: true }, { filename: fresh.filename, success: false, error: 'quota_exceeded' }]);
    expect(pending.presignPending).toBeUndefined();
  });

  it('refreshes URLs for an active reservation after a concurrent batch exhausts quota', async () => {
    vi.useFakeTimers();
    const reserved: UploadPreparedFile = { ...createFile('reserved.jpg', 1), client_upload_id: 'existing-key', photo_id: 'reserved-id',
      presigned_data: { url: 'https://s3/expired', headers: {} }, presigned_expires_at: Date.now() + 900_000 };
    const fresh = createFile('new.jpg', 1);
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 403, body: 'ExpiredToken' }, { type: 'load', status: 200 }];
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url.endsWith('/batch-confirm')) return confirmReply(body);
      if (!body.replay_only) throw httpUploadError(507);
      return { headers: {}, data: { items: [{ ...signedImage(reserved.filename), photo_id: 'reserved-id' }] } };
    });
    const upload = photoService.uploadPhotosPresigned('gallery-1', [reserved, fresh]);
    await vi.runAllTimersAsync();
    expect(vi.mocked(api.post).mock.calls.filter(([, body]) => body.replay_only).map(([, body]) => body.files)).toEqual([
      [expect.objectContaining({ filename: reserved.filename, client_upload_id: 'existing-key' })],
    ]);
    await expect(upload).resolves.toMatchObject({ results: [
      { filename: reserved.filename, success: true }, { filename: fresh.filename, success: false, error: 'quota_exceeded' },
    ] });
    expect(MockXMLHttpRequest.instances.map(({ url }) => url)).toEqual(['https://s3/expired', 'https://s3/reserved.jpg']);
  });

  it('keeps the original reservation when refreshing an active PUT exhausts HTTP retries', async () => {
    vi.useFakeTimers();
    const file: UploadPreparedFile = { ...createFile('refresh-unavailable.jpg', 1), client_upload_id: 'original-key', photo_id: 'original-id',
      presigned_data: { url: 'https://s3/expired', headers: {} }, presigned_expires_at: Date.now() + 900_000 };
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 403, body: 'ExpiredToken' }];
    vi.mocked(api.post).mockRejectedValue(httpUploadError(503));
    const upload = photoService.uploadPhotosPresigned('gallery-1', [file]);
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ failed_uploads: 1 });
    expect(file).toMatchObject({ client_upload_id: 'original-key', photo_id: 'original-id' });
    expect(vi.mocked(api.post).mock.calls.every(([url]) => url.endsWith('/batch-presigned'))).toBe(true);
  });

  it('keeps the original ID when a replay is temporarily refused', async () => {
    const file = { ...createFile('temporary.jpg', 1), client_upload_id: 'existing-key', photo_id: 'existing-id' };
    vi.mocked(api.post).mockResolvedValue({ headers: {}, data: { items: [{ success: false, error: 'Presigning failed temporarily' }] } });
    await expect(photoService.retryFailedUploads('gallery-1', [file])).resolves.toMatchObject({ failed_uploads: 1 });
    expect(file).toMatchObject({ client_upload_id: 'existing-key', photo_id: 'existing-id' });
    expect(vi.mocked(api.post).mock.calls.map(([url]) => url)).toEqual(['/galleries/gallery-1/photos/batch-presigned']);
  });

  it('checks multipart status before deciding between completion, abort, or leaving accepted media alone', async () => {
    const base = { name: 'video.mp4', type: 'video/mp4', upload_mode: 'multipart' as const, upload_id: 'upload' };
    vi.mocked(api.get).mockImplementation(async (url) => ({ headers: {}, data: { status: url.includes('/accepted/') ? 'accepted' : 'pending' } }));
    vi.mocked(api.post).mockResolvedValue({ headers: {}, data: {} });
    await photoService.discardUploadSession('gallery-1', [
      { ...base, photo_id: 'accepted' },
      { ...base, photo_id: 'transferred', transferred: true, parts_etags: [{ ETag: 'complete-etag', PartNumber: 1 }] },
      { ...base, photo_id: 'partial', parts_etags: [{ ETag: 'partial-etag', PartNumber: 1 }] },
    ]);
    expect(vi.mocked(api.post).mock.calls.map(([url, body]) => [url, body])).toEqual([
      ['/galleries/gallery-1/photos/transferred/multipart/complete', { upload_id: 'upload', parts: [{ ETag: 'complete-etag', PartNumber: 1 }] }],
      ['/galleries/gallery-1/photos/partial/multipart/abort', { upload_id: 'upload' }],
    ]);
  });

  it('replays an unknown presign during discard without creating any reservation', async () => {
    vi.mocked(api.post).mockImplementation(async (url, body) => url.endsWith('/batch-confirm')
      ? confirmReply(body) : { headers: {}, data: { items: [signedImage('pending.jpg')] } });
    await photoService.discardUploadSession('gallery-1', [{ name: 'source.jpg', filename: 'pending.jpg', size: 100,
      type: 'image/jpeg', client_upload_id: 'pending-key', presignPending: true }]);
    expect(vi.mocked(api.post).mock.calls.map(([, body]) => body)).toEqual([
      { replay_only: true, files: [{ filename: 'pending.jpg', file_size: 100, content_type: 'image/jpeg', client_upload_id: 'pending-key' }] },
      { items: [{ photo_id: 'id:pending.jpg', success: false }] },
    ]);
  });

  it('discards known image reservations in bounded batches without cancelling transferred or accepted photos', async () => {
    const endpoint = '/galleries/gallery-1/photos/batch-confirm';
    const images = Array.from({ length: 101 }, (_, index) => ({
      photo_id: `photo-${index}`, name: `${index}.jpg`, type: '', transferred: index % 2 === 0,
    }));
    vi.mocked(api.post).mockImplementation(async (_, body) => confirmReply(body));

    await photoService.discardUploadSession('gallery-1', [
      ...images,
      { name: 'unknown.png', type: 'image/png' },
      { name: 'video.mov', type: '', photo_id: 'video' },
      { name: 'accepted.png', type: 'image/png', photo_id: 'accepted', accepted: true },
    ]);

    expect(vi.mocked(api.post).mock.calls.map(([url, body]) => [url, body.items])).toEqual(
      [images.slice(0, 100), images.slice(100)].map((files) => [
        endpoint, files.map(({ photo_id, transferred }) => ({ photo_id, success: transferred })),
      ]),
    );
  });

  it('retries the same discard decisions after a lost response and retries only missing per-ID replies', async () => {
    vi.useFakeTimers();
    const first = { photo_id: 'sent', success: true };
    const second = { photo_id: 'unused', success: false };
    vi.mocked(api.post)
      .mockRejectedValueOnce(new Error('Network response lost'))
      .mockResolvedValueOnce({ headers: {}, data: { items: [first] } })
      .mockResolvedValueOnce({ headers: {}, data: { items: [{ ...second, error: 'not_found' }] } });

    const discard = photoService.discardUploadSession('gallery-1', [
      { name: 'sent.jpg', type: 'image/jpeg', photo_id: 'sent', transferred: true },
      { name: 'unused.png', type: 'image/png', photo_id: 'unused' },
    ]);
    await vi.runAllTimersAsync();
    await discard;

    expect(vi.mocked(api.post).mock.calls.map(([, body]) => body.items)).toEqual([
      [first, second], [first, second], [second],
    ]);
  });

  it.each(['batch-confirm', 'batch-presigned'])('aborts discard during %s Retry-After without another request', async (endpoint) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const source = { name: 'sent.jpg', type: 'image/jpeg' };
    const file = endpoint === 'batch-confirm' ? { ...source, photo_id: 'sent', transferred: true }
      : { ...source, filename: 'sent.jpg', size: 100, presignPending: true, client_upload_id: 'pending-key' };
    vi.mocked(api.post).mockRejectedValue(httpUploadError(429, 'Throttled', '5'));
    await Promise.all([
      expect(photoService.discardUploadSession('gallery-1', [file], controller.signal)).rejects.toMatchObject({ name: 'AbortError' }),
      (async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(api.post).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(1);
        controller.abort();
        await vi.runAllTimersAsync();
      })(),
    ]);
    expect(api.post).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['batch-confirm', 'batch-presigned'])('passes the discard abort signal to the in-flight %s request', async (endpoint) => {
    const controller = new AbortController();
    const source = { name: 'sent.jpg', type: 'image/jpeg' };
    const file = endpoint === 'batch-confirm' ? { ...source, photo_id: 'sent', transferred: true }
      : { ...source, filename: 'sent.jpg', size: 100, presignPending: true, client_upload_id: 'pending-key' };
    let observed!: AbortSignal;
    vi.mocked(api.post).mockImplementationOnce((_url, _body, config) => {
      observed = config?.signal as AbortSignal;
      return new Promise((_, reject) => observed.addEventListener('abort', () => reject(new AxiosError('canceled', 'ERR_CANCELED')), { once: true }));
    });
    const discard = photoService.discardUploadSession('gallery-1', [file], controller.signal);
    controller.abort();
    await expect(discard).rejects.toMatchObject({ name: 'AbortError' });
    expect(observed).toBe(controller.signal);
    expect(api.post).toHaveBeenCalledOnce();
  });

  it('checks an already aborted discard before any request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(photoService.discardUploadSession('gallery-1', [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('ordinary upload cancel leaves confirmation and reservation cleanup retrying after 429', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const files = [createFile('sent.jpg', 1), createFile('unused.jpg', 1)];
    MockXMLHttpRequest.sendQueue = [{ type: 'load', status: 200 }, { type: 'manual' }];
    const confirms: ConfirmPhotoUploadItem[][] = [];
    const signals: unknown[] = [];
    vi.mocked(api.post).mockImplementation(async (url, body, config) => {
      if (url.endsWith('/batch-presigned')) return { headers: {}, data: { items: files.map(({ filename }) => signedImage(filename)) } };
      confirms.push(body.items);
      signals.push(config?.signal);
      if (confirms.length === 1) throw httpUploadError(429, 'Throttled', '5');
      return confirmReply(body);
    });
    const onAccepted = vi.fn();
    const settlement = vi.fn();
    const upload = photoService.uploadPhotosPresigned('gallery-1', files, undefined, controller.signal, {
      paused: () => false, waitUntilResumed: async () => {}, onAccepted, onSettled: settlement,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(confirms).toEqual([[{ photo_id: 'id:sent.jpg', success: true }]]);
    controller.abort();
    await upload;
    expect(settlement).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(confirms).toHaveLength(1);
    await vi.runAllTimersAsync();
    expect(confirms).toEqual([
      [{ photo_id: 'id:sent.jpg', success: true }], [{ photo_id: 'id:sent.jpg', success: true }], [{ photo_id: 'id:unused.jpg', success: false }],
    ]);
    expect(signals).toEqual([undefined, undefined, undefined]);
    expect(onAccepted).toHaveBeenCalledWith(files[0]);
    expect(settlement).toHaveBeenCalledOnce();
  });

  it('rejects discard when confirmation remains ambiguous so the recovery session can be retained', async () => {
    vi.useFakeTimers();
    vi.mocked(api.post).mockResolvedValue({ headers: {}, data: { items: [] } });
    const discard = photoService.discardUploadSession('gallery-1', [
      { name: 'uncertain.jpg', type: 'image/jpeg', photo_id: 'uncertain' },
    ]);
    await Promise.all([
      expect(discard).rejects.toThrow('Upload confirmation could not be verified'),
      vi.runAllTimersAsync(),
    ]);
  });

  it('skips owner discard requests in demo mode', async () => {
    vi.mocked(isDemoModeEnabled).mockReturnValue(true);
    await photoService.discardUploadSession('gallery-1', [
      { name: 'demo.jpg', type: 'image/jpeg', photo_id: 'demo' },
    ]);
    expect(api.post).not.toHaveBeenCalled();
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
        if (progress.transferredFiles === 1 && progress.confirmedFiles === 0) controller.abort();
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
