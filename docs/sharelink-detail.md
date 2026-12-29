# Share-link detail workspace

The owner share-link detail route (`/share-links/:shareLinkId`) is an
analytics-first workspace with three tabs:

- **Overview** summarizes link engagement and selection activity.
- **Daily analytics** keeps the custom trend chart and daily aggregate table.
- **Photo selection** manages selection settings, client sessions, comments,
  gallery grouping, and exports.

On the owner dashboard (`/share-links`), totals do not imply a trend. A
sparkline uses dated measurements only; if history is absent the card shows
the total without a line. Changing row order or filters cannot invent a history.
The bulk toolbar shows how many sessions on the selected links can be closed
or reopened. Each action applies immediately and targets only the links
contributing to its count.

## Next best action

The hero shows one contextual action. Priority is:

1. edit an expired link's expiration;
2. edit an inactive link;
3. review in-progress selection sessions;
4. review submitted sessions and exports;
5. open analytics when the link has views;
6. copy the public client URL when no activity exists.

The decision is client-side and does not change link state directly. Editing
always opens the existing share-link editor.

## Analytics period

The 7, 30, and 90 day controls are available on Overview and Daily analytics
only. The selected period survives tab changes. Changing it refreshes only the
analytics endpoint; selection data and the active selection session remain
untouched.

A unique view counts the first recorded request for an IP and User-Agent
pair in each UTC day. Project landing and gallery requests share a
two-minute server-side window per share and visitor. A pending reservation
expires after five seconds, including when a worker stops before recording
the view. Other requests wait up to five seconds for a pending write.
A successful write starts the two-minute window if the request still owns
the reservation. Failed or cancelled writes release their own reservations.
Views may be counted without short-window deduplication if Redis is
unavailable or a write takes longer than the pending reservation. The fix
for unique view counting applies to new events. Existing daily totals may
contain inflated counts.

## Selection sessions

Selection data remains lazy: owner selection endpoints are first called only
after opening Photo selection, and revisiting the tab reuses the loaded state.

Search, status filtering, and sorting are applied to the complete session list
on the client, in that order. Supported sort modes are:

- recent activity (`updated_at` descending, then `created_at` descending);
- oldest activity (`updated_at` ascending, then `created_at` ascending);
- client name A–Z (case-insensitive, then recent activity);
- selected count (descending, then recent activity).

The current session stays selected while it remains visible. If search or
filtering removes it, the first visible session in the current order becomes
active. When no sessions match, the detail panel is cleared until a visible
session is available again.

Presentation components under
`frontend/src/components/share-link-detail/` receive data and event handlers
through props. API loading, mutations, exports, editor state, confirmations,
and tab/period state remain in `ShareLinkDetailPage`.


The backend applies selection limits in the same database transaction that
changes the selection. It locks the photo before the selection session so
gallery cleanup and selection changes use compatible lock ordering. Selection
CSV exports prefix formula-like cell values with an apostrophe so spreadsheet
apps treat them as text. A literal leading apostrophe is doubled to preserve
the distinction.

## Client favorites

Open **Favorites** from a shared gallery or use the selection’s **Entry link**.
For a project share, the list brings together favorites from all listed
galleries. You can open the available photos in the lightbox and finish the
selection from the same page.

If some photos cannot be loaded, the available photos stay visible and your
selection is kept. Choose **Try Again** to reload the missing photos. If the
share requires its password again, unlock it to return to the same selection.
