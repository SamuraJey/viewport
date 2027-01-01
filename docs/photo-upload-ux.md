# Photo upload UX

The owner gallery stages files for review before transfer. **Add photos**,
page-wide drag-and-drop, and clipboard files feed the same queue. The uploader
stays mounted in the authenticated owner workspace across gallery tabs and
owner routes. `GalleryDropZone` and `PhotoUploader` stage files; the owner
workspace hosts the review and progress dialog for one gallery at a time.

## Intake

- **Add photos** opens the ordinary file picker directly. When the browser
  supports `webkitdirectory`, the adjacent chevron opens an `AppPopover` with
  **Upload files** and **Upload folder**. Unsupported browsers retain the
  ordinary picker without a folder affordance.
- Drop files or folders anywhere in the gallery, including the header, or onto
  an open review dialog before transfer. `GalleryDropZone` classifies files,
  folders, and mixed payloads for the full-page overlay, including rejected
  drops. `UploadDropzone` leaves file reads until the drop. The review dialog
  uses direct drag handlers. The shared `PasteHandler` leaves editable
  controls alone; its toast counts files actually staged after deduplication
  and is omitted when none are added.
- Disable page-wide intake while a gallery modal is open. The review dialog
  can append to the existing queue without changing its order; it blocks
  intake during scanning, resizing, transfer and completed results. Removing
  the last file closes the empty dialog and restores page-wide intake.

### Folders

Folder intake is frontend-only: collect only **top-level** files, skip nested
directories, and use the same type/size validation as ordinary uploads. An
empty folder yields no entries. Picker files already carry
`File.webkitRelativePath`; `filterTopLevelFiles` drops nested paths from the
browser’s recursively collected `FileList`.

[`extractFilesFromEvent`](../frontend/src/features/upload/intake.ts) reads
dropped folders on the actual drop. It captures entries or files before the
first `await`, while the browser still exposes the drag payload. It uses
`getAsEntry()` / `webkitGetAsEntry()`, falls back to `getAsFile()` for items
without entries, and uses `dataTransfer.files` when no items are exposed.
`readEntries()` reads successive batches until empty (at most 10,000 batches),
yielding between batches; Chromium can return only about 100 entries per call.
An unreadable child file is skipped; a directory-reader failure surfaces one
error rather than opening a misleading empty queue. Both drop surfaces show
scanning feedback with polite announcements and block a second drop during
extraction; the review dialog also blocks paste while scanning.

File identity is `sourcePath::name::size::type::lastModified`. The normalized
path comes from `webkitRelativePath` or from an entry’s `fullPath` stored in a
`WeakMap` without modifying the `File`. Re-adding the same file from the same
path deduplicates; distinct folders can contribute otherwise identical files.
Transfer the path to the replacement `File` on resize. Colliding filenames
still get deterministic suffixes (`photo.jpg`, `photo (1).jpg`, …) and rename
warnings. Paths are client-only: no directory structure is persisted or sent
to the backend.

### From a project

**Upload folder** is in the project’s gallery empty state or **Project options**
when galleries exist. It creates a listed gallery named after the selected
folder (truncated to the gallery-name limit) and inherits the project shooting
date. A folder with no supported top-level media does not create a gallery.
`ProjectPage` puts supported files in the in-memory `pendingFilesQueue`, keyed
by the new gallery ID, then navigates to the gallery. The gallery consumes the
entry once and stages the files via `PhotoUploader.handleExternalFiles` when
the uploader is ready. The handoff does not serialize files and cannot survive
a reload.

## Review and transfer

- JPG/JPEG and PNG are limited to 10 MB; MP4, MOV, M4V, WEBM, MKV, AVI,
  MPEG/MPG, and 3GP to 1500 MB (binary units). Resolve missing or unsupported
  browser MIME types from supported filename extensions. Keep empty files
  invalid, skip unsupported files and oversized videos, and keep oversized
  supported images in review for individual or batch resize (10 MB target,
  4096 px maximum long edge) or removal. See [client-side resize](frontend/client-side-image-resize.md).
- Before transfer, reorder the full queue with a pointer or use the dedicated
  grip with Space and arrow keys. Submission follows the visible order;
  concurrent jobs may finish out of order. Reordering is locked during transfer
  and on the result view. There is no selection-count cap.
- `photoService` runs up to four file jobs concurrently; multipart videos
  have a separate four-part limit, with per-attempt timeout and bounded
  retries. Images transfer by presigned PUT and finalize via `/batch-confirm`;
  videos use multipart completion or abort. Presign receives the final
  filename, size, and resolved MIME type, not the source path. Object keys
  remain `gallery_id/photo_id.ext`. Folder intake does not change the presign,
  quota, or confirmation contract.
- The aggregate status stays above the scrolling queue and shows bytes sent,
  transferred and confirmed file counts, transfer speed and estimated remaining
  transfer time. Confirmation means accepted by the server, not ready for client
  delivery; gallery media status tracks subsequent processing. Progress snapshots
  remain immutable; `changedFilenames` identifies changed rows. Numeric progress
  and coarse live announcements remain accessible in both themes.
- Pause stops new transfer work at safe boundaries. Offline pauses automatically;
  connectivity returning resumes only when the manual pause is off. Cancel still
  interrupts paused work. Minimize the dialog to continue working on owner routes;
  the progress panel names the destination and restores the same queue.
- Reload recovery is owner- and gallery-scoped. IndexedDB contains only file
  identity, destination, upload IDs and transfer/acceptance flags; never originals,
  URLs or tokens. Select the original files or folder again; ambiguous or mismatched
  selections are rejected. Resized images are regenerated from their original
  identity and checked against the saved derivative digest before reuse. If the
  browser produces a different derivative, discard and stage a new upload instead.
  Accepted files are skipped; transferred files are confirmed without another PUT.
  Recovery is unavailable when browser storage is blocked, but the live queue works.
  Discard first settles known image reservations, including confirmation of files
  already transferred; if the request fails the recovery remains available for
  retry. Unaccepted multipart videos restart from the original selection.
- Deleting a gallery or its project does not require cancelling an upload first.
  Once deletion succeeds, the matching queue closes, transfers stop and recovery
  records are removed, including for minimized or completed uploads. Other uploads
  and uploads whose destination deletion failed are left alone. New recovery records
  include the project ID; older records use the gallery lookup after project deletion.
  Resuming or discarding checks that the gallery is still available. If it was
  removed elsewhere, the browser clears recovery without retrying transfers or
  confirmations. A connection failure leaves recovery available to retry.

## Queue rendering

Use a compact grid (up to four cards per desktop row). Previews preserve the
source aspect ratio; the 4:3 card applies a cover crop. With `ResizeObserver`,
more than 80 visible files use measured variable-height rows with two rows of
overscan. Retain focused and dragged rows and their neighbors so Tab and reorder
work during scrolling. Keyboard reorder scrolls immediately. Keep sortable IDs,
sensor options, card callbacks, and unchanged job objects stable during progress
updates.

Generate previews near the viewport through a shared observer and a cancellable
two-slot scheduler. `imageThumbnail.ts` uses module workers and OffscreenCanvas
when available, bounded fallback otherwise, and caches up to 64 compressed
400 px previews with weak file keys. Unmounting rows cancels queued work and
releases preview URLs. See [rendering performance](frontend/gallery-upload-performance.md).

## Failures, retries, and cancellation

- **All files** and **Failed uploads** show counts. The result summary has
  counts only; errors and retry actions stay on their rows. The failure view
  keeps waiting and active retries visible until they succeed. Validation
  failures are not retryable without correcting the file.
- After the initial run, retry one file or choose **Retry all failed**. Both
  use the same four-file retry pool and suppress duplicate scheduling. Network
  interruptions retain unresolved IDs; definitive failures get fresh upload IDs.
  Merge results into the latest session summary regardless of completion order
  so accepted files stay accepted. Storage quota errors explain how to recover.
- Closing a populated or active queue asks for confirmation unless the transfer
  result is ready to dismiss. Cancellation aborts active transfers and retries,
  interrupts retry backoff and inter-file pauses, skips queued retries, and
  restores unfinished failures. Clear the active progress/result and ignore
  late callbacks; return completed uploads in the partial result so the gallery
  refreshes. Demo mode persists completed files and recalculates quota usage.
- Image batch confirmation is a control request: send completed and failed
  single-upload IDs without reusing the transfer signal. If canceled, return the
  partial result without waiting for confirmation. Preserve logging and existing
  recovery on confirmation failure.

Transfer starts on explicit review confirmation or resume after reselecting files.
Transfer speed measures bytes moved, not server derivative processing time.

## Verification

Use targeted runs from `frontend/` (`npm run test:run -- <file filters>`):
`intake.test.ts`, `intakeLimits.test.ts`, `PhotoUploader.test.tsx`,
`GalleryDropZone.test.tsx`, `UploadConfirmModal.test.tsx`,
`UploadQueueList.test.tsx`, `usePhotoUpload.test.tsx`, `photoService.test.ts`,
and `ProjectPage.test.tsx`. Select tests for the changed surface.

For browser checks, use a folder containing a top-level JPG, MP4 and unsupported
file plus a subdirectory containing another JPG. Try the picker, a page-wide
drop, and a drop into an open review dialog. Only the top-level supported media
should be staged. Verify scanning feedback, duplicate intake, and project-to-gallery
handoff where applicable.
