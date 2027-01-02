import { api } from '../lib/api';
import { handleApiError } from '../lib/errorHandling';
import type { BatchConfirmUploadResponse, BatchPresignedUploadsRequest, BatchPresignedUploadsResponse, ConfirmPhotoUploadItem } from '../types';

const photoPath = (galleryId: string) => `/galleries/${galleryId}/photos`;
const multipartPath = (galleryId: string, photoId: string) => `${photoPath(galleryId)}/${photoId}/multipart`;

type MultipartStatus = 'pending' | 'completing' | 'aborting' | 'accepted' | 'failed';
export type UploadPresignItem = BatchPresignedUploadsResponse['items'][number];
export type UploadPart = { ETag: string; PartNumber: number };

// Normalize each failed request here so scheduling and localized feedback share the same error.
async function request<T>(send: () => Promise<{ data: T }>): Promise<T> {
  try {
    return (await send()).data;
  } catch (error) {
    throw handleApiError(error);
  }
}

export const uploadTransportService = {
  async presign(galleryId: string, body: BatchPresignedUploadsRequest, { signal }: { signal?: AbortSignal } = {}) {
    const data = await request(() => api.post<BatchPresignedUploadsResponse>(`${photoPath(galleryId)}/batch-presigned`, body, { signal }));
    return data.items;
  },
  async confirm(galleryId: string, items: ConfirmPhotoUploadItem[], { signal }: { signal?: AbortSignal } = {}) {
    const data = await request(() => api.post<BatchConfirmUploadResponse>(`${photoPath(galleryId)}/batch-confirm`, { items }, { signal }));
    return data.items;
  },
  async completeMultipart(galleryId: string, photoId: string, uploadId: string, parts: UploadPart[], signal?: AbortSignal) {
    await request(() => api.post(`${multipartPath(galleryId, photoId)}/complete`, { upload_id: uploadId, parts }, { signal }));
  },
  async abortMultipart(galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal) {
    await request(() => api.post(`${multipartPath(galleryId, photoId)}/abort`, { upload_id: uploadId }, { signal }));
  },
  async multipartStatus(galleryId: string, photoId: string, signal?: AbortSignal) {
    const data = await request(() => api.get<{ status: MultipartStatus }>(`${multipartPath(galleryId, photoId)}/status`, { signal }));
    return data.status;
  },
  async resumeMultipart(galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal) {
    return request(() => api.post<UploadPresignItem>(`${multipartPath(galleryId, photoId)}/resume`, { upload_id: uploadId }, { signal }));
  },
};
