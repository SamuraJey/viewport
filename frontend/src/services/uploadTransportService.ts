import { api } from '../lib/api';
import type { BatchConfirmUploadResponse, BatchPresignedUploadsRequest, BatchPresignedUploadsResponse, ConfirmPhotoUploadItem } from '../types';

const photoPath = (galleryId: string) => `/galleries/${galleryId}/photos`;
const multipartPath = (galleryId: string, photoId: string) => `${photoPath(galleryId)}/${photoId}/multipart`;

type MultipartStatus = 'pending' | 'completing' | 'aborting' | 'accepted' | 'failed';
export type UploadPresignItem = BatchPresignedUploadsResponse['items'][number];
export type UploadPart = { ETag: string; PartNumber: number };

export const uploadTransportService = {
  async presign(galleryId: string, request: BatchPresignedUploadsRequest) {
    const { data } = await api.post<BatchPresignedUploadsResponse>(`${photoPath(galleryId)}/batch-presigned`, request, { signal: undefined });
    return data.items;
  },
  async confirm(galleryId: string, items: ConfirmPhotoUploadItem[]) {
    const { data } = await api.post<BatchConfirmUploadResponse>(`${photoPath(galleryId)}/batch-confirm`, { items }, { signal: undefined });
    return data.items;
  },
  async completeMultipart(galleryId: string, photoId: string, uploadId: string, parts: UploadPart[], signal?: AbortSignal) {
    await api.post(`${multipartPath(galleryId, photoId)}/complete`, { upload_id: uploadId, parts }, { signal });
  },
  async abortMultipart(galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal) {
    await api.post(`${multipartPath(galleryId, photoId)}/abort`, { upload_id: uploadId }, { signal });
  },
  async multipartStatus(galleryId: string, photoId: string, signal?: AbortSignal) {
    const { data } = await api.get<{ status: MultipartStatus }>(`${multipartPath(galleryId, photoId)}/status`, { signal });
    return data.status;
  },
  async resumeMultipart(galleryId: string, photoId: string, uploadId: string, signal?: AbortSignal) {
    const { data } = await api.post<UploadPresignItem>(`${multipartPath(galleryId, photoId)}/resume`, { upload_id: uploadId }, { signal });
    return data;
  },
};
