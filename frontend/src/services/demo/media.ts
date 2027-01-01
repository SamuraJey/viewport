import type {
  BatchDeletePhotosResponse,
  GalleryPhoto,
  PhotoResponse,
  PhotoUploadProgress,
  PhotoUploadResponse,
  UploadControl,
  UploadPreparedFile,
} from '../../types';
import { isVideoUploadFile } from '../../constants/upload';
import type { ApiError } from '../../lib/errorHandling';
import type { DemoGalleryState } from './session';
import { makeDemoId, nowIso } from './ids';
import { t } from '../../i18n';
import { waitForUploadResume } from '../uploadRequests';

const VIDEO_SAMPLE_URL =
  'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4';

export interface DemoMediaHost {
  gallery(galleryId: string): DemoGalleryState;
  photoUrl(index: number): string;
  // One transaction: derived totals then the single persistence write.
  commit(): void;
  notFound(message: string): ApiError;
}

const delay = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) throw new Error(t('Upload cancelled'));
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  if (signal?.aborted) throw new Error(t('Upload cancelled'));
};

/** Owns photo-level mutations; catalog structure stays with the gallery state. */
export class DemoMedia {
  private readonly host: DemoMediaHost;

  constructor(host: DemoMediaHost) {
    this.host = host;
  }

  async deletePhoto(galleryId: string, photoId: string): Promise<void> {
    await this.deletePhotos(galleryId, [photoId]);
  }

  async deletePhotos(
    galleryId: string,
    photoIds: string[],
  ): Promise<BatchDeletePhotosResponse> {
    const state = this.host.gallery(galleryId);
    if (photoIds.length === 0) {
      return { requested_count: 0, deleted_ids: [], not_found_ids: [], failed_ids: [] };
    }

    const existingIds = new Set(state.photos.map((photo) => photo.id));
    const deletedIds = photoIds.filter((photoId) => existingIds.has(photoId));
    const notFoundIds = photoIds.filter((photoId) => !existingIds.has(photoId));
    const deletedIdSet = new Set(deletedIds);

    state.photos = state.photos.filter((photo) => !deletedIdSet.has(photo.id));

    if (state.gallery.cover_photo_id && deletedIdSet.has(state.gallery.cover_photo_id)) {
      state.gallery = {
        ...state.gallery,
        cover_photo_id: state.photos[0]?.id ?? null,
      };
    }

    this.host.commit();

    return {
      requested_count: photoIds.length,
      deleted_ids: deletedIds,
      not_found_ids: notFoundIds,
      failed_ids: [],
    };
  }

  async renamePhoto(
    galleryId: string,
    photoId: string,
    filename: string,
  ): Promise<PhotoResponse> {
    const state = this.host.gallery(galleryId);
    const existing = state.photos.find((photo) => photo.id === photoId);

    if (!existing) {
      throw this.host.notFound('Photo not found');
    }

    existing.filename = filename;
    this.host.commit();

    return {
      id: existing.id,
      gallery_id: galleryId,
      media_type: existing.media_type,
      filename: existing.filename,
      url: existing.url,
      thumbnail_url: existing.thumbnail_url,
      playback_url: existing.playback_url,
      duration_ms: existing.duration_ms,
      file_size: existing.file_size,
      status: existing.status,
      uploaded_at: existing.uploaded_at,
    };
  }

  async uploadPhotosPresigned(
    galleryId: string,
    files: UploadPreparedFile[],
    onProgress?: (progress: PhotoUploadProgress) => void,
    signal?: AbortSignal,
    control?: UploadControl,
  ): Promise<PhotoUploadResponse> {
    this.host.gallery(galleryId);
    const total = files.reduce((sum, item) => sum + item.file.size, 0);
    let loaded = 0;
    let successCount = 0;
    let simulatedMs = 0;
    let newBytes = 0;
    const metrics = () => {
      const bytesPerSecond = simulatedMs ? newBytes * 1000 / simulatedMs : 0;
      return { transferredFiles: successCount, confirmedFiles: successCount, bytesPerSecond,
        etaSeconds: bytesPerSecond ? Math.ceil((total - loaded) / bytesPerSecond) : 0, idleWorkerMs: 0 };
    };
    const progressByFilename: PhotoUploadProgress['files'] = Object.fromEntries(
      files.map((item) => [item.filename, { percentage: 0, status: 'queued' as const }]),
    );
    let changedFilenames: string[] = [];
    const report = () => {
      if (!onProgress || !changedFilenames.length) return;
      const changes = changedFilenames;
      changedFilenames = [];
      onProgress({
        loaded, total, percentage: total ? Math.round(loaded * 100 / total) : 0,
        currentFile: changes.at(-1)!, successCount, failedCount: 0,
        ...metrics(), files: { ...progressByFilename }, changedFilenames: changes,
      });
    };

    const results = [] as PhotoUploadResponse['results'];

    try {
      for (const item of files) {
        if (item.accepted) {
          loaded += item.file.size;
          successCount++;
          progressByFilename[item.filename] = { percentage: 100, status: 'success' };
          if (onProgress) changedFilenames.push(item.filename);
          results.push({ filename: item.filename, original_filename: item.filename, success: true });
          continue;
        }
        if (signal?.aborted) throw new Error(t('Upload cancelled'));
        await waitForUploadResume(control, signal);
        item.client_upload_id ??= crypto.randomUUID();
        progressByFilename[item.filename] = { percentage: 0, status: 'uploading' };
        if (onProgress) changedFilenames.push(item.filename);
        report();
        const started = Date.now();
        await delay(130, signal);
        simulatedMs += Date.now() - started;
        newBytes += item.file.size;
        await waitForUploadResume(control, signal);
        const state = this.host.gallery(galleryId);
        loaded += item.file.size;

        const isVideo = isVideoUploadFile(item.file);
        const created: GalleryPhoto = {
          id: makeDemoId(),
          media_type: isVideo ? 'video' : 'image',
          filename: item.filename,
          url: isVideo ? VIDEO_SAMPLE_URL : this.host.photoUrl(state.photos.length),
          thumbnail_url: this.host.photoUrl(state.photos.length),
          playback_url: isVideo ? VIDEO_SAMPLE_URL : undefined,
          duration_ms: isVideo ? 15000 : undefined,
          file_size: item.file.size,
          status: 'successful',
          uploaded_at: nowIso(),
        };

        state.photos.unshift(created);
        if (!state.gallery.cover_photo_id) {
          state.gallery = { ...state.gallery, cover_photo_id: created.id };
        }

        item.photo_id = created.id;
        item.transferred = true;
        item.accepted = true;
        successCount += 1;
        progressByFilename[item.filename] = { percentage: 100, status: 'success' };

        if (onProgress) changedFilenames.push(item.filename);
        report();

        results.push({
          filename: item.filename,
          original_filename: item.filename,
          success: true,
        });
      }
    } catch (error) {
      if (signal?.aborted && successCount > 0) {
        this.host.gallery(galleryId);
        this.host.commit();
        return {
          results,
          total_files: results.length,
          successful_uploads: successCount,
          failed_uploads: 0,
        };
      }
      throw error;
    }

    report();
    this.host.gallery(galleryId);

    this.host.commit();

    return {
      results,
      total_files: files.length,
      successful_uploads: successCount,
      failed_uploads: 0,
    };
  }
}