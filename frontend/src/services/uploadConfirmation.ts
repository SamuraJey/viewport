import { ApiError } from '../lib/errorHandling';
import { uploadTransportService } from './uploadTransportService';
import type { BatchConfirmUploadResponse, UploadControl } from '../types';
import {
  isTransientUploadStatus, uploadStatus, waitForUploadRetry, waitForUploadOnline,
} from './uploadRequests';
import type { ObserveUploadRateLimit } from './uploadRequests';

export const MAX_CONFIRM_ITEMS = 100;
export const UNVERIFIED_CONFIRMATION = 'Upload confirmation could not be verified';

type ConfirmDecision = { id: string; success: boolean };
type ConfirmReply = BatchConfirmUploadResponse['items'][number];

export const confirmUploadDecisions = async <T extends ConfirmDecision>(
  galleryId: string,
  pending: T[],
  onReply: (item: T, reply: ConfirmReply) => boolean,
  { control, uploadSignal, discardSignal, observeRateLimit }: {
    control?: UploadControl;
    /** Cancelling an upload skips offline gating but still drains its confirmations. */
    uploadSignal?: AbortSignal;
    /** Discard belongs to the gallery lifecycle and stops when its owner aborts. */
    discardSignal?: AbortSignal;
    observeRateLimit?: ObserveUploadRateLimit;
  } = {},
): Promise<{ pending: T[]; failure?: ApiError }> => {
  let failure: ApiError | undefined;
  discardSignal?.throwIfAborted();
  for (let attempt = 0; pending.length; attempt++) {
    try {
      if (control?.offline?.() && !uploadSignal?.aborted) {
        try {
          await waitForUploadOnline(control, discardSignal ?? uploadSignal);
        } catch (error) {
          if (!uploadSignal?.aborted) throw error;
        }
      }
      discardSignal?.throwIfAborted();
      const items = await uploadTransportService.confirm(galleryId, pending.map(({ id, success }) => ({ photo_id: id, success })), { signal: discardSignal });
      discardSignal?.throwIfAborted();
      failure = undefined;
      const replies = new Map(items?.map((reply) => [reply.photo_id, reply]));
      pending = pending.filter((item) => {
        const reply = replies.get(item.id);
        return typeof reply?.success !== 'boolean' || !onReply(item, reply);
      });
    } catch (error) {
      discardSignal?.throwIfAborted();
      failure = error instanceof ApiError ? error : undefined;
      if (!isTransientUploadStatus(uploadStatus(error))) break;
      if (!uploadSignal?.aborted && control?.offline?.() && failure?.retryAfterSeconds === undefined && failure?.statusCode !== 429) {
        attempt--;
        continue;
      }
    }
    if (!pending.length || attempt === 3) break;
    try {
      await waitForUploadRetry(attempt, failure, discardSignal, observeRateLimit);
    } catch (error) {
      discardSignal?.throwIfAborted();
      throw error;
    }
  }
  return { pending, failure };
};
