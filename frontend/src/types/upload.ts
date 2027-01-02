import type { ErrorFeedback } from '../lib/errorHandling';

export type UploadStatus = 'queued' | 'uploading' | 'confirming' | 'success' | 'failed';

export interface UploadJob {
  id: string;
  file: File;
  filename: string;
  status: UploadStatus;
  progress: number;
  error?: string;
  feedback?: ErrorFeedback;
  retryable?: boolean;
  renameWarning?: string;
}
