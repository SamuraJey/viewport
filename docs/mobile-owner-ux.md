# Mobile owner workspace

The photographer workspace uses the same project, gallery, upload and share-link
flows on phones and desktop. Mobile forms must remain usable with browser chrome
and a software keyboard taking up part of the screen.

## Overlay sizing and scrolling

- `useOverlayViewport` measures `VisualViewport.height` and `offsetTop` while an
  overlay is open. It listens to resize and scroll, removes listeners on close,
  and leaves pinch zoom to the browser. Browsers without this API use CSS sizing.
- `AppDialog` has a scrollable visible-viewport container. Short dialogs remain
  centered; tall dialogs start at the top and can scroll through their actions.
  Keep scrolling on this container even when a panel clips its rounded corners.
- Owner `AppDrawer` sheets use content height up to the visible viewport minus
  12px. Their body scrolls independently of the header and action footer. The
  header is bounded on short screens, and resize keeps the focused field visible.
  The outer drawer uses `overflow: clip`, not `hidden`: it must never become a
  programmatic scroll container when the browser brings a lower input into view.
  Desktop panels use the same keyboard-aware bounds.
- Owner sheets drag from the handle only, so scrolling forms and manipulating
  controls cannot accidentally drag the entire sheet. Vaul still owns focus,
  modal behavior, dismissals, and nesting. Its input repositioning is disabled
  for these sheets to avoid two competing height/position calculations.
- Explicit snap-point consumers (the public share drawer) retain Vaul's snap and
  keyboard behavior. Do not add snap points to owner forms without testing their
  interaction with keyboard resizing.
- Overlay padding respects safe-area insets. Inputs, textareas and selects in
  owner pages and overlays use at least 16px on phones to avoid input focus zoom
  in iOS; user zoom remains enabled.
- Mobile owner overlays do not autofocus text fields when opened. Focus starts on
  the dialog or sheet so the photographer can understand the form before choosing
  a field and opening the software keyboard. Fine-pointer desktop layouts retain
  field autofocus. When a mobile field is focused, owner sheet headers collapse to
  a single short title; icons, eyebrows and explanatory copy stay out of the small
  visible area.

## Compact layouts

Project creation, project rename, and gallery creation use centered dialogs
with smaller mobile padding and wrapping action rows. Project and gallery
creation place the name and date side by side on wider screens and stack them
on phones. Share-link save/cancel actions share one row when space allows.
In Appearance Studio, select **Design**, **Cover**, **Type** or **Gallery** to
expand the tools below the preview. Tap again to collapse. **Fit** keeps the
entire device visible; **100%** allows panning at full size. Popovers are
width-bounded and use anchor padding at screen edges.

In date fields, tap the month in the calendar header to open a localized
month grid. Tap the year to browse groups of 12 years or enter a year and
confirm with **Go** or Enter. Both actions return to the day grid, where
choosing a day updates the field.

Gallery card actions, rename and reorder controls retain 44px touch targets at
every viewport width. Compact sizes use `can-hover` for fine pointers with hover.
On phones, pagination follows its DOM order: Previous, page numbers, then Next;
the page numbers wrap onto their own row, with the wider layout kept inline.

## Notched phones and the software keyboard

- The viewport meta sets `viewport-fit=cover` and
  `interactive-widget=resizes-content`. Cover mode makes the
  `env(safe-area-inset-*)` paddings real on notched phones: the sticky shell
  header, landing header, and auth corner buttons pad away the status bar and
  camera cutout, while the mobile navigation dock, main content, and footer
  clear the home indicator. Overlay surfaces (dialogs, drawer footers, the
  public selection bar) already consumed these insets.
- `interactive-widget=resizes-content` pins Chrome on Android to resizing the
  layout viewport when the keyboard opens, the behavior the fixed dock and
  visible-viewport overlays were designed around. Safari ignores the value and
  keeps its visual-viewport behavior, which `useOverlayViewport` already
  tracks.
- Interactive elements suppress the browser tap highlight and use
  `touch-action: manipulation` to drop the legacy double-tap zoom delay;
  pinch zoom, focus rings, and active states remain the feedback channels.
- Controls hidden behind `group-hover` (photo action panels, gallery card
  share/delete/visibility buttons, inline rename icons) stay visible on touch
  devices. The Tailwind `can-hover` custom variant scopes the hidden state to
  `(hover: hover) and (pointer: fine)`; new hover-only controls must hide via
  `can-hover:` instead of a bare breakpoint so they remain reachable without a
  cursor. Project cards keep their always-visible context menu as the touch
  path for quick actions.

## Verification

Automated tests cover viewport resize/panning, keyboard dismissal, pinch zoom,
API absence and listener cleanup, plus existing focus, dismissal, nesting and
share-link form behavior. Browser checks use local demo data at phone widths
including 320px and reduced heights. Desktop emulation does not reproduce a real
iOS/Android keyboard; physical-device verification remains useful for browser
scroll and keyboard animation differences.

Manual regression flow: create a project, add a gallery, rename each, edit
appearance and cover, then create/edit a share link with a password and custom
expiry. Focus lower fields, open/close the keyboard, scroll to actions, rotate
the phone, and repeat in both themes. Also check photo upload review and nested
confirmation dialogs, with long names and increased text size.

## Gallery browsing on phones

- The gallery header shows the name, a compact photo-count/size summary, and an
  action row. **Details** reveals creation metadata, the shooting-date editor,
  and project context. Desktop metadata remains visible.
- **Photos** is the gallery content tab (formerly **Project**); the internal tab
  key is unchanged so existing navigation continues to work.
- The mobile photo toolbar sticks below the shell header while the gallery
  metadata scrolls away. **My view** and **Public view** show short sort labels;
  menus and accessible names retain the full ordering descriptions.
- Search opens from its labeled icon button and focuses the input. An existing
  URL search is always visible. Closing search clears the filter through the
  existing debounced URL flow and returns focus to the button. Desktop search
  remains visible. The outer field shell owns the single focus indicator.
- The mobile navigation dock uses a single row of icons and labels with at least
  44px-high targets. Content bottom padding and the dock retain safe-area spacing;
  the gallery no longer adds a second redundant bottom spacer.

Gallery search visibility is owned by `GalleryPage`: the `/` shortcut opens the
collapsed mobile search before focus, with focus restored after the field becomes
visible. At `sm` and wider, the photo toolbar sits below the measured title/action
section height (updated by ResizeObserver), with a 12px gap. Gallery metadata stays
outside both sticky sections and scrolls away.
