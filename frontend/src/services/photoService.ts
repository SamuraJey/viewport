import { api } from '../lib/api';
import type { PhotoRotationItem, PhotoRotationResponse } from '../types/photo';
import type { DownloadEstimate, DownloadOptions, PublicationRequestResponse, ZipWait } from '../types/download';
import { isDemoModeEnabled } from '../lib/demoMode';
import { ApiError } from '../lib/errorHandling';
import { getDemoService } from './demoService';
import { withZipAdmission } from './zipAdmission';
import { useAuthStore } from '../stores/authStore';
import type {
  BatchDeletePhotosRequest,
  BatchDeletePhotosResponse,
  PhotoResponse,
  PhotoUploadResponse,
  PhotoUploadProgress,
  UploadPreparedFile,
  UploadControl,
} from '../types';
import {
  MAX_UPLOAD_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILE_SIZE_MB,
  MAX_VIDEO_UPLOAD_FILE_SIZE_BYTES,
  MAX_VIDEO_UPLOAD_FILE_SIZE_MB,
  SUPPORTED_IMAGE_TYPES,
  SUPPORTED_VIDEO_TYPES,
  getUploadContentType,
} from '../constants/upload';
import { uploadOwnerPhotos, resetUploadIntent } from './ownerPhotoUpload';
import { abortMultipartUpload, completeMultipartUpload, settleMultipartDiscard } from './uploadMultipart';
import { confirmUploadDecisions, MAX_CONFIRM_ITEMS, UNVERIFIED_CONFIRMATION } from './uploadConfirmation';
import { uploadTransportService } from './uploadTransportService';
import { waitForUploadRetry } from './uploadRequests';

const DOWNLOAD_TARGET_NAME = 'viewport-browser-download';

const rotatePhotos = async (
  galleryId: string,
  items: PhotoRotationItem[],
): Promise<PhotoRotationResponse> => {
  if (isDemoModeEnabled()) return getDemoService().rotatePhotos(galleryId, items);
  return (
    await api.patch<PhotoRotationResponse>(`/galleries/${galleryId}/photos/rotation`, { items })
  ).data;
};

const getRotationStatus = async (
  galleryId: string,
  photoIds: string[],
): Promise<PhotoRotationResponse> => {
  if (isDemoModeEnabled()) return getDemoService().getRotationStatus(galleryId, photoIds);
  // Keep GET URLs below common proxy header limits, even for large selections.
  if (photoIds.length > 100) {
    const results: PhotoRotationResponse['results'] = [];
    let pending = 0;
    for (let offset = 0; offset < photoIds.length; offset += 100) {
      const response = await getRotationStatus(galleryId, photoIds.slice(offset, offset + 100));
      results.push(...response.results);
      pending = response.pending_rotation_count;
    }
    return { results, pending_rotation_count: pending };
  }
  const params = new URLSearchParams();
  photoIds.forEach((id) => params.append('photo_ids', id));
  return (
    await api.get<PhotoRotationResponse>(`/galleries/${galleryId}/photos/rotation`, { params })
  ).data;
};
const DOWNLOAD_TARGET_ID = 'viewport-browser-download-frame';

const EMPTY_BATCH_DELETE_RESULT: BatchDeletePhotosResponse = {
  requested_count: 0,
  deleted_ids: [],
  not_found_ids: [],
  failed_ids: [],
};

const appendHiddenField = (form: HTMLFormElement, name: string, value: string) => {
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = name;
  input.value = value;
  form.appendChild(input);
};

const ensureDownloadTarget = (): string => {
  let iframe = document.getElementById(DOWNLOAD_TARGET_ID) as HTMLIFrameElement | null;
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = DOWNLOAD_TARGET_ID;
    iframe.name = DOWNLOAD_TARGET_NAME;
    iframe.hidden = true;
    document.body.appendChild(iframe);
  }

  return iframe.name;
};

const getDownloadAccessToken = (): string => {
  const accessToken = useAuthStore.getState().tokens?.access_token;
  if (!accessToken) {
    throw new Error('Not authenticated');
  }

  return accessToken;
};

const submitBrowserDownload = (path: string, fields: Record<string, string | string[]>): void => {
  const apiBaseUrl = api.defaults?.baseURL ?? '';
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = `${apiBaseUrl}${path}`;
  form.target = ensureDownloadTarget();
  form.style.display = 'none';

  Object.entries(fields).forEach(([name, value]) => {
    if (Array.isArray(value)) {
      value.forEach((item) => appendHiddenField(form, name, item));
      return;
    }

    appendHiddenField(form, name, value);
  });

  document.body.appendChild(form);
  form.submit();
  window.setTimeout(() => {
    form.remove();
  }, 0);
};

const deletePhotos = async (
  galleryId: string,
  photoIds: string[],
): Promise<BatchDeletePhotosResponse> => {
  if (photoIds.length === 0) {
    return EMPTY_BATCH_DELETE_RESULT;
  }

  if (isDemoModeEnabled()) {
    return getDemoService().deletePhotos(galleryId, photoIds);
  }

  const request: BatchDeletePhotosRequest = {
    photo_ids: photoIds,
  };

  const response = await api.delete<BatchDeletePhotosResponse>(`/galleries/${galleryId}/photos`, {
    data: request,
  });

  return response.data;
};

const deletePhoto = async (galleryId: string, photoId: string): Promise<void> => {
  const result = await deletePhotos(galleryId, [photoId]);

  if (result.not_found_ids.includes(photoId)) {
    throw new ApiError(404, 'Photo not found', { detail: 'Photo not found' });
  }

  if (result.failed_ids.includes(photoId)) {
    throw new Error('Failed to enqueue photo deletion');
  }
};

const renamePhoto = async (
  galleryId: string,
  photoId: string,
  filename: string,
): Promise<PhotoResponse> => {
  if (isDemoModeEnabled()) {
    return getDemoService().renamePhoto(galleryId, photoId, filename);
  }

  const response = await api.patch<PhotoResponse>(
    `/galleries/${galleryId}/photos/${photoId}/rename`,
    {
      filename,
    },
  );
  return response.data;
};

const estimateGalleryDownload = async (
  galleryId: string,
  includeVideos: boolean,
): Promise<DownloadEstimate> => {
  if (isDemoModeEnabled()) return getDemoService().estimateGalleryDownload(galleryId, includeVideos);
  const params = new URLSearchParams({ include_videos: String(includeVideos) });
  return (
    await api.get<DownloadEstimate>(`/galleries/${galleryId}/download/all/estimate`, { params })
  ).data;
};

const estimateSelectedDownload = async (
  galleryId: string,
  photoIds: string[],
  includeVideos: boolean,
): Promise<DownloadEstimate> => {
  if (isDemoModeEnabled())
    return getDemoService().estimateSelectedDownload(galleryId, photoIds, includeVideos);
  const params = new URLSearchParams({ include_videos: String(includeVideos) });
  return (
    await api.post<DownloadEstimate>(
      `/galleries/${galleryId}/download/selected/estimate`,
      { photo_ids: photoIds },
      { params },
    )
  ).data;
};

const estimatePhotoDownload = async (
  galleryId: string,
  photoId: string,
): Promise<DownloadEstimate> => {
  if (isDemoModeEnabled()) return getDemoService().estimatePhotoDownload(galleryId, photoId);
  return (
    await api.get<DownloadEstimate>(`/galleries/${galleryId}/photos/${photoId}/download/estimate`)
  ).data;
};

const assertDownloadAvailable = (estimate: DownloadEstimate, options: DownloadOptions): void => {
  if (estimate.image_count + estimate.video_count === 0)
    throw new ApiError(404, 'No photos found');
  if (options.quality === 'publication' &&
      (estimate.publication_pending_count > 0 || estimate.publication_size_bytes === null))
    throw new ApiError(409, 'Publication files are not ready');
};

const downloadQuery = (options: DownloadOptions, isArchive: boolean): string => {
  const params = new URLSearchParams({ quality: options.quality });
  if (isArchive) params.set('include_videos', String(options.includeVideos));
  return params.toString();
};

const downloadOwnerZip = async (
  galleryId: string,
  options: DownloadOptions,
  wait: ZipWait,
  photoIds?: string[],
): Promise<void> => {
  const path = `/galleries/${galleryId}/download/${photoIds ? 'selected' : 'all'}`;
  const selection = photoIds ? { photo_ids: photoIds } : undefined;
  const query = downloadQuery(options, true);
  let estimate: DownloadEstimate;
  const start = (id?: string) => {
    assertDownloadAvailable(estimate, options);
    submitBrowserDownload(`${path}?${query}${id ? `&zip_wait_id=${id}` : ''}`, {
      access_token: getDownloadAccessToken(),
      ...selection,
    });
  };

  await withZipAdmission(wait, async (id, cancel, signal) => {
    const params = new URLSearchParams(query);
    params.set('zip_wait_id', id);
    if (cancel) params.set('zip_cancel', 'true');
    const config = { params, signal };
    const response = selection
      ? await api.post<DownloadEstimate>(`${path}/estimate`, selection, config)
      : await api.get<DownloadEstimate>(`${path}/estimate`, config);
    if (!cancel) estimate = response.data;
    return response.headers['x-zip-queue'] === 'local';
  }, start);
};

const downloadGalleryZip = async (
  galleryId: string,
  options: DownloadOptions,
  wait: ZipWait,
): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().downloadGalleryZip(galleryId, options);
    return;
  }
  await downloadOwnerZip(galleryId, options, wait);
};

const downloadSelectedPhotosZip = async (
  galleryId: string,
  photoIds: string[],
  options: DownloadOptions,
  wait: ZipWait,
): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().downloadSelectedPhotosZip(galleryId, photoIds, options);
    return;
  }
  await downloadOwnerZip(galleryId, options, wait, photoIds);
};

const downloadPhoto = async (
  galleryId: string,
  photoId: string,
  options: DownloadOptions,
): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().downloadPhoto(galleryId, photoId, options);
    return;
  }
  assertDownloadAvailable(await estimatePhotoDownload(galleryId, photoId), options);
  submitBrowserDownload(
    `/galleries/${galleryId}/photos/${photoId}/download?${downloadQuery(options, false)}`,
    { access_token: getDownloadAccessToken() },
  );
};

const requestPublicationPhotos = async (
  galleryId: string,
): Promise<PublicationRequestResponse> => {
  if (isDemoModeEnabled()) return getDemoService().requestPublicationPhotos(galleryId);
  return (
    await api.post<PublicationRequestResponse>(`/galleries/${galleryId}/publication`)
  ).data;
};

// File type detection helpers
const isVideoFile = (file: File): boolean => {
  return SUPPORTED_VIDEO_TYPES.includes(getUploadContentType(file));
};

const isImageFile = (file: File): boolean => {
  return SUPPORTED_IMAGE_TYPES.includes(getUploadContentType(file));
};

const validateUploadFile = (file: File): string | null => {
  if (file.size === 0) return 'Cannot upload empty file';
  if (isVideoFile(file)) {
    if (file.size > MAX_VIDEO_UPLOAD_FILE_SIZE_BYTES) {
      return `File exceeds maximum size of ${MAX_VIDEO_UPLOAD_FILE_SIZE_MB}MB`;
    }
    return null;
  }
  if (isImageFile(file)) {
    if (file.size > MAX_UPLOAD_FILE_SIZE_BYTES) {
      return `File exceeds maximum size of ${MAX_UPLOAD_FILE_SIZE_MB}MB`;
    }
    return null;
  }
  return 'Unsupported file type';
};

const uploadPhotosPresigned = async (
  galleryId: string,
  files: UploadPreparedFile[],
  onProgress?: (progress: PhotoUploadProgress) => void,
  signal?: AbortSignal,
  control?: UploadControl,
): Promise<PhotoUploadResponse> => {
  if (isDemoModeEnabled()) {
    return getDemoService().uploadPhotosPresigned(galleryId, files, onProgress, signal, control);
  }
  return uploadOwnerPhotos(galleryId, files, validateUploadFile, onProgress, signal, control);
};

const retryFailedUploads = async (
  galleryId: string,
  files: UploadPreparedFile[],
  onProgress?: (progress: PhotoUploadProgress) => void,
  signal?: AbortSignal,
  control?: UploadControl,
): Promise<PhotoUploadResponse> => {
  if (isDemoModeEnabled()) {
    return getDemoService().retryFailedUploads(galleryId, files, onProgress, signal, control);
  }
  for (const file of files) {
    // Legacy in-memory intents have no idempotency key. Never reuse stale PUT
    // URLs on manual retry; a transferred file still keeps its confirmation ID.
    if (!file.transferred && !file.accepted && !file.client_upload_id && !file.upload_id) {
      resetUploadIntent(file);
    }
    file.presigned_expires_at = undefined;
  }
  return uploadOwnerPhotos(galleryId, files, validateUploadFile, onProgress, signal, control);
};

const discardUploadSession = async (
  galleryId: string,
  files: readonly (Pick<UploadPreparedFile, 'photo_id' | 'accepted' | 'transferred' | 'upload_mode' | 'upload_id' | 'parts_etags' | 'client_upload_id' | 'presignPending'> & {
    type: string; name: string; filename?: string; size?: number;
  })[],
  signal?: AbortSignal,
): Promise<void> => {
  signal?.throwIfAborted();
  if (isDemoModeEnabled()) return;

  const accepted = new Set(files.flatMap((file) => file.accepted && file.photo_id ? [file.photo_id] : []));
  const decisions = new Map<string, { id: string; success: boolean }>();
  const multipart = new Map<string, { uploadId: string; parts?: UploadPreparedFile['parts_etags'] | null }>();
  const pendingPresigns: { filename: string; file_size: number; content_type: string; client_upload_id: string }[] = [];
  let unresolved = false;
  let failure: ApiError | undefined;
  for (const file of files) {
    const id = file.photo_id;
    if (file.accepted || (id && accepted.has(id))) continue;
    if (file.upload_mode === 'multipart' || SUPPORTED_VIDEO_TYPES.includes(getUploadContentType(file))) {
      if (id && file.upload_id && (!multipart.has(id) || file.transferred)) {
        multipart.set(id, { uploadId: file.upload_id, parts: file.transferred ? (file.parts_etags?.length ? file.parts_etags : null) : undefined });
      }
      continue;
    }
    if (!SUPPORTED_IMAGE_TYPES.includes(getUploadContentType(file))) continue;
    if (!id) {
      if (file.presignPending && file.client_upload_id && file.filename && file.size !== undefined) {
        pendingPresigns.push({ filename: file.filename, file_size: file.size, content_type: getUploadContentType(file), client_upload_id: file.client_upload_id });
      } else if (file.presignPending) unresolved = true;
      continue;
    }
    // Prefer confirmation if more than one checkpoint describes the same ID.
    if (!decisions.get(id)?.success) decisions.set(id, { id, success: !!file.transferred });
  }

  for (let start = 0; start < pendingPresigns.length; start += 50) {
    const batch = pendingPresigns.slice(start, start + 50);
    try {
      let items;
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
          items = await uploadTransportService.presign(galleryId, { files: batch, replay_only: true }, { signal });
          signal?.throwIfAborted();
          break;
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof ApiError) || error.statusCode !== 429 || attempt === 3) throw error;
          await waitForUploadRetry(attempt, error, signal);
        }
      }
      for (const [index] of batch.entries()) {
        const item = items[index];
        if (item?.success && item.photo_id) {
          if (!item.accepted && !accepted.has(item.photo_id) && !decisions.has(item.photo_id)) decisions.set(item.photo_id, { id: item.photo_id, success: false });
        } else if (item?.error !== 'Upload intent is no longer available') unresolved = true;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ApiError && (!failure || error.statusCode === 429)) failure = error;
      unresolved = true;
    }
  }
  const items = [...decisions.values()];
  for (let start = 0; start < items.length; start += MAX_CONFIRM_ITEMS) {
    signal?.throwIfAborted();
    const remaining = await confirmUploadDecisions(
      galleryId,
      items.slice(start, start + MAX_CONFIRM_ITEMS),
      (_, reply) => reply.success || reply.error === 'not_found' || reply.error === 'upload_failed',
      { discardSignal: signal },
    );
    if (remaining.pending.length) {
      unresolved = true;
      if (remaining.failure && (!failure || remaining.failure.statusCode === 429)) failure = remaining.failure;
    }
  }
  for (const [photoId, { uploadId, parts }] of multipart) {
    try {
      await settleMultipartDiscard(galleryId, photoId, uploadId, parts, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ApiError && (!failure || error.statusCode === 429)) failure = error;
      unresolved = true;
    }
  }
  signal?.throwIfAborted();
  if (unresolved) throw failure ?? new Error(UNVERIFIED_CONFIRMATION);
};

export const photoService = {
  rotatePhotos,
  getRotationStatus,
  deletePhotos,
  deletePhoto,
  renamePhoto,
  downloadGalleryZip,
  downloadSelectedPhotosZip,
  downloadPhoto,
  estimateGalleryDownload,
  estimateSelectedDownload,
  estimatePhotoDownload,
  requestPublicationPhotos,
  uploadPhotosPresigned,
  retryFailedUploads,
  discardUploadSession,
  completeMultipartUpload,
  abortMultipartUpload,
  isVideoFile,
  isImageFile,
  validateUploadFile,
};
