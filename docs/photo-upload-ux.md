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
date. A folder with no eligible top-level media does not create a gallery.
`ProjectPage` puts supported files in the in-memory `pendingFilesQueue`, keyed
by the new gallery ID, then navigates to the gallery. A busy workspace prevents
starting another folder upload. The gallery keeps the pending files until the
uploader accepts them for review. This handoff cannot survive a reload.

## Review and transfer

- JPG/JPEG and PNG are limited to 10 MB; MP4, MOV, M4V, WEBM, MKV, AVI,
  MPEG/MPG, and 3GP to 1500 MB (binary units). Resolve missing or unsupported
  browser MIME types from supported filename extensions. Skip empty files,
  unsupported files and oversized videos, and keep oversized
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
  Accepted files trigger a background gallery refresh. If it fails, the current
  gallery and any ongoing transfers remain open.
- Reload recovery is owner- and gallery-scoped. IndexedDB stores file identity,
  destination, upload IDs, transfer and acceptance flags, and completed video
  parts with their ETags. It never stores originals, URLs or tokens. Select the
  originals again, together or in separate picks. Only verified matches count;
  unrelated or ambiguous picks do not replace earlier matches. Resized images are regenerated and checked against
  the saved derivative digest. If the derivative differs, discard and stage a
  new upload instead. Closing review before resuming leaves recovery available.
- Accepted files are skipped. Transferred images are confirmed without another
  PUT. Multipart videos resume from verified parts or retry completion. Done
  and cancellation retain unresolved reservations for recovery. Discard settles
  outstanding reservations first; a failed request leaves recovery available.
  If another tab has changed the upload, review the current session before
  resuming or discarding. Blocked browser storage prevents recovery but not a new live upload.
- Deleting a gallery or its project does not require cancelling an upload first.
  Once deletion succeeds, the matching queue closes, transfers stop and recovery
  records are removed, including while cancellation is still settling. Other uploads
  and uploads whose destination deletion failed are left alone. After project
  deletion the browser checks the gallery itself, since it may have moved.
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
