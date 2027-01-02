/**
 * Photo-related types
 */

import type { ErrorFeedback } from '../lib/errorHandling';

export type MediaType = 'image' | 'video';
export type MediaStatus = 'pending' | 'processing' | 'successful' | 'failed';

export type PhotoRotation = 0 | 90 | 180 | 270;
export interface PhotoRotationFields {
  rotation?: PhotoRotation;
  requested_rotation?: PhotoRotation;
  rotation_revision?: number;
  rotation_status?: 'ready' | 'pending' | 'processing' | 'failed';
  rotation_error?: string | null;
}
export interface PhotoRotationItem {
  photo_id: string;
  rotation: PhotoRotation;
  expected_revision: number;
}
export interface PhotoRotationResponse {
  results: {
    photo_id: string;
    photo?: GalleryPhoto | null;
    error?: 'not_found' | 'not_ready' | 'conflict' | null;
  }[];
  pending_rotation_count: number;
}

export interface PhotoResponse extends PhotoRotationFields {
  id: string;
  gallery_id: string;
  media_type: MediaType;
  url: string;
  thumbnail_url: string;
  playback_url?: string;
  duration_ms?: number;
  width?: number;
  height?: number;
  status: MediaStatus;
  processing_error?: string;
  filename: string;
  file_size: number;
  uploaded_at: string;
  /** Owner-only publication download readiness; null while not yet generated. */
  publication_state?: 'ready' | null;
}

export type GalleryPhoto = Omit<PhotoResponse, 'gallery_id'>;

export interface PhotoUploadResult {
  filename: string;
  original_filename?: string;
  success: boolean;
  error?: string;
  feedback?: ErrorFeedback;
  photo?: PhotoResponse;
  retryable?: boolean;
}

export interface PhotoUploadResponse {
  results: PhotoUploadResult[];
  total_files: number;
  successful_uploads: number;
  failed_uploads: number;
}

export interface UploadFileProgress {
  percentage: number;
  status: 'queued' | 'uploading' | 'confirming' | 'success' | 'failed';
  error?: string;
  feedback?: ErrorFeedback;
}

export interface PhotoUploadProgress {
  loaded: number;
  total: number;
  percentage: number;
  currentFile: string;
  currentBatch?: number;
  totalBatches?: number;
  successCount: number;
  failedCount: number;
  transferredFiles?: number;
  confirmedFiles?: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  idleWorkerMs?: number;
  /** Bytes still needed by jobs eligible to transfer, excluding failed and confirming jobs. */
  remainingBytes?: number;
  rateLimit?: ErrorFeedback;
  files: Record<string, UploadFileProgress>;
  /** Optional delta hint; files remains the complete, immutable snapshot. */
  changedFilenames?: string[];
}

export interface UploadControl {
  paused: () => boolean;
  waitUntilResumed: (signal?: AbortSignal) => Promise<void>;
  offline?: () => boolean;
  waitUntilOnline?: (signal?: AbortSignal) => Promise<void>;
  /** Reports changed recovery metadata immediately; return a promise that settles when the write drains. */
  onCheckpoint?: (files: readonly UploadPreparedFile[]) => void | Promise<void>;
  /** A newly accepted file; may be delivered after cancellation. */
  onAccepted?: (file: UploadPreparedFile) => void;
  /** Foreground and detached control requests have settled; unresolved checkpoints remain. */
  onSettled?: () => void;
}

// Presigned upload types
interface PhotoUploadIntentRequest {
  filename: string;
  file_size: number;
  content_type: string;
  client_upload_id?: string;
}

interface PresignedUploadData {
  url: string;
  headers: Record<string, string>;
}

// Batch presigned upload types
interface BatchPresignedUploadItem {
  filename: string;
  file_size: number;
  success: boolean;
  error?: string;
  accepted?: boolean;
  photo_id?: string;
  upload_mode?: 'single' | 'multipart';
  upload_id?: string;
  part_size?: number;
  presigned_urls?: string[];
  expected_total_size?: number;
  presigned_data?: PresignedUploadData;
  expires_in?: number;
}

export interface BatchPresignedUploadsResponse {
  items: BatchPresignedUploadItem[];
}

export interface BatchPresignedUploadsRequest {
  files: PhotoUploadIntentRequest[];
  replay_only?: boolean;
}

export interface ConfirmPhotoUploadItem {
  photo_id: string;
  success?: boolean;
}

export interface BatchConfirmUploadResponse {
  confirmed_count: number;
  failed_count: number;
  items: { photo_id: string; success: boolean; error?: string }[];
}

export interface BatchDeletePhotosRequest {
  photo_ids: string[];
}

export interface BatchDeletePhotosResponse {
  requested_count: number;
  deleted_ids: string[];
  not_found_ids: string[];
  failed_ids: string[];
}

export interface UploadPreparedFile {
  file: File;
  filename: string;
  client_upload_id?: string;
  presignPending?: boolean;
  transferred?: boolean;
  accepted?: boolean;
  presigned_data?: PresignedUploadData;
  photo_id?: string;
  upload_mode?: 'single' | 'multipart';
  upload_id?: string;
  part_size?: number;
  presigned_urls?: string[];
  expected_total_size?: number;
  parts_etags?: { ETag: string; PartNumber: number }[];
  presigned_expires_at?: number;
}

export interface UploadRenameWarning {
  original: string;
  unique: string;
}
