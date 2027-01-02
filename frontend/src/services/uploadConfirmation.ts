import { uploadTransportService } from './uploadTransportService';
import type { BatchConfirmUploadResponse, UploadControl } from '../types';
import {
  isTransientUploadStatus, retryDelay, uploadStatus, waitForUploadDelay, waitForUploadOnline,
} from './uploadRequests';

export const MAX_CONFIRM_ITEMS = 100;
export const UNVERIFIED_CONFIRMATION = 'Upload confirmation could not be verified';

type ConfirmDecision = { id: string; success: boolean };
type ConfirmReply = BatchConfirmUploadResponse['items'][number];

export const confirmUploadDecisions = async <T extends ConfirmDecision>(
  galleryId: string,
  pending: T[],
  onReply: (item: T, reply: ConfirmReply) => boolean,
  control?: UploadControl,
  signal?: AbortSignal,
): Promise<T[]> => {
  for (let attempt = 0; pending.length; attempt++) {
    try {
      if (control?.offline?.() && !signal?.aborted) {
        try {
          await waitForUploadOnline(control, signal);
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
      // An upload cancellation must not cancel confirmation or cleanup.
      const items = await uploadTransportService.confirm(galleryId, pending.map(({ id, success }) => ({ photo_id: id, success })));
      const replies = new Map(items?.map((reply) => [reply.photo_id, reply]));
      pending = pending.filter((item) => {
        const reply = replies.get(item.id);
        return typeof reply?.success !== 'boolean' || !onReply(item, reply);
      });
    } catch (error) {
      if (!isTransientUploadStatus(uploadStatus(error))) break;
      if (!signal?.aborted && control?.offline?.()) {
        attempt--;
        continue;
      }
    }
    if (!pending.length || attempt === 3) break;
    await waitForUploadDelay(retryDelay(attempt));
  }
  return pending;
};
