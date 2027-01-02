# Storage Quotas & Upload Accounting

The owner’s available storage is `storage_quota - storage_used - storage_reserved`. Only source bytes count; thumbnails and other derivatives do not.

## Create or replay an upload intent

`POST /galleries/{gallery_id}/photos/batch-presigned` accepts up to 100 files and returns one result per request item in the same order. Images receive a signed PUT with exact size, MIME type and the `upload-status=pending` tag. Videos use the existing multipart flow.

An image can include a `client_upload_id` UUID scoped to its gallery. Keep the same UUID and **original request filename, byte size and MIME type** when retrying an ambiguous request or refreshing an expiring URL. The returned display name can be suffixed and must not be used as replay metadata.

- Pending intent: same `photo_id` and object key, a newly signed PUT, and a renewed cleanup deadline. No new quota is reserved, even when quota is now full.
- Accepted intent: `success: true`, `accepted: true`, same `photo_id`, no PUT credentials. Do not transfer again.
- Failed, deleted or expired-and-cleaned intent, or mismatched metadata: per-item error. A cleaned or deleted intent cannot be recreated with the old key; use a new UUID for an intentional new upload.
- Images without a UUID and videos continue to create new intents. A request requiring more quota than available returns HTTP 507 without committing new rows or reservations.
- To recover existing image intents after a quota rejection, use `replay_only: true` at the top level. Unknown IDs and unkeyed files are rejected per item; this request cannot create a reservation. A filename containing a NUL character is rejected without affecting its siblings.

New `PENDING` rows and their byte reservation commit together. The database checks quota during the write, so concurrent uploads cannot oversubscribe it. Signing happens outside the transaction: a failed first signature does not consume an intent key, and an overlapping replay receives the winning photo’s URL rather than a speculative key. New rows in a request are recorded in request order for the gallery’s upload-time sorting; a replay does not change that order.

## Accept transferred files

`POST /galleries/{gallery_id}/photos/batch-confirm` returns `confirmed_count`, `failed_count`, and `items` in request order. Each item has `photo_id`, `success`, and an error if rejected. `success: true` means the photo was accepted, not that it is ready. Repeat an ambiguous confirm with the same photo IDs; do not re-upload while the result is unknown. A cancel (`success: false` in the request) releases a pending reservation but cannot undo an already accepted upload. Missing, cancelled or otherwise failed photos return `success: false`. Videos use `/photos/{photo_id}/multipart/complete` or `/multipart/abort`.

| Event | Transition | Reserved | Used |
| --- | --- | --- | --- |
| New intent | → `PENDING` | +source bytes | — |
| Accept transfer | `PENDING` → `PROCESSING` | −source bytes | +source bytes |
| Cancel or clean up abandoned transfer | `PENDING` → `FAILED` or removed | −source bytes | — |
| Worker finishes | `PROCESSING` → `SUCCESSFUL` | — | — |
| Worker rejects source | `PROCESSING` → `FAILED` or removed | — | −source bytes |

Acceptance commits the status, byte transfer, and durable processing marker in one PostgreSQL transaction. After sending the response, the API attempts to dispatch just the accepted photo IDs. It does not poll, and acceptance does not depend on broker availability. Celery Beat schedules `recover_upload_dispatch` every 15 seconds to claim due work missed by the API. The two paths share a bounded claim protocol: up to 100 photos, a 30-second lease for crash recovery, and a five-second retry delay for work not acknowledged by the broker. Neither holds a database connection while publishing. A lost acknowledgement can lead to duplicate delivery; workers recheck state and attempt before publishing assets or changing quota.

Recovery messages do not expire in the default queue after 15 seconds. The first broker acknowledgement for a new video also schedules one automatic redelivery after an hour if the photo is still processing and the attempt has not been superseded. Acknowledged redelivery, worker completion, or deletion ends this recovery cycle. Dispatch never charges the source again.

## Resume a video transfer

Keep the original `photo_id`, `upload_id` and the numbered ETags. Do not store signed URLs. Under `/galleries/{gallery_id}/photos/{photo_id}/multipart`:

- `GET /status` returns `pending`, `completing`, `aborting`, `accepted` or `failed`. A missing photo returns 404. Check this before replacing a transfer after a lost response.
- `POST /resume` with `{"upload_id": "…"}` signs fresh part URLs for the same pending transfer and extends its reservation without charging again. If already accepted, the response has `accepted: true` and no URLs. A terminal upload returns 410.
- Replay `POST /complete` with the original upload ID and parts if the completion response was lost. On both first completion and recovery, the server checks the stored byte count against the reservation before charging quota or starting processing. A missing or incorrectly sized source returns 410, releases the reservation and queues cleanup. A temporary storage verification error leaves the reservation in place: retry completion, not the transfer. Abort does not discard an already completed matching object.
- A concurrent operation returns 409. Check status and wait for the current operation to finish. Storage runs outside database transactions, with a 30-second timeout and a 60-second operation lease. If the request dies or times out, the lease expires so another attempt can finish; a superseded attempt cannot change quota.

The hourly cleanup task retries abandoned multipart uploads by exact key and upload ID, even after a photo is deleted. A lost initiation response is recovered by listing only uploads matching the reserved key. Failures remain queued rather than blocking cleanup of other keys.

## Expiry and deployment

Images have 15-minute PUT URLs and a 30-minute reservation lease from issuance or successful replay. Refresh shortly before transfer if needed. Multipart URLs last 60 minutes and the reservation lease allows another 15 minutes to complete. An unconfirmed upload can be removed after its lease when the hourly cleanup runs; the job also cleans failed objects and legacy rows older than 30 minutes. Cleanup only releases reserved bytes for rows still pending. Daily quota reconciliation repairs counter drift.

Apply migrations through `431a35ac782c` before starting the updated API or cleanup workers. This follows `59e2f7240ebb` and queues previously soft-deleted galleries for storage cleanup, including databases already on that revision. Start the updated default Celery worker and Beat schedule; the API, recovery worker and media workers must share PostgreSQL and the same broker. Verify both media queues are consumed. Upload dispatch does not run as an ASGI lifespan task; Beat is required for recovery, not for the normal post-response handoff.

Watch `viewport_celery_tasks_total{task="recover_upload_dispatch"}` and `viewport_celery_task_duration_seconds{task="recover_upload_dispatch"}` for recovery task activity. A successful sweep can legitimately find no work or defer an unacknowledged publish, so also watch for `Upload dispatch not acknowledged by broker` warnings. Use the [connection checkout metrics](../database-connection-lifecycle.md#session-lifetime-versus-connection-checkout) to verify checkout duration rather than HTTP request duration: signing runs after the preflight read ends, and claim and acknowledgement each use a separate short transaction around broker I/O.
