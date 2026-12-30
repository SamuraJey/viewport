# Toast notifications

Use [Sonner](https://sonner.emilkowal.ski/) for transient feedback about an
action. Keep validation next to the relevant field and keep page-level load
and recovery errors visible where the user can act on them.

| Tone | Use |
| --- | --- |
| `toast.success` | Action succeeded, e.g. a photo was renamed or a download started. |
| `toast.error` | Action failed; show a localized, actionable error. |
| `toast.warning` | Partial result, e.g. some queued uploads failed. |
| `toast.info` | Informational outcome, e.g. the photo was already deleted. |

Translate toast titles and descriptions as [user-facing copy](./localization.md).
Use known API details and a translated fallback rather than displaying arbitrary
server errors in every locale. For example:

```tsx
toast.success(t('Photo renamed'), {
  description: t('Renamed to {newFilename}', { newFilename }),
});
```

Keep one owner for the toast. For photo rename, the gallery hook keeps its
page-level error handling and rethrows, while `PhotoRenameModal` shows the toast
and keeps filename validation inline. The upload dialog keeps per-file failures
and retry controls in the queue; it toasts the aggregate outcome when the
completed review is closed. See [Photo upload UX](../photo-upload-ux.md).

[`AppToaster`](../../frontend/src/components/AppToaster.tsx) mounts once in
[`main.tsx`](../../frontend/src/main.tsx), after `App` inside `BrowserRouter`.
It follows the resolved `useThemeStore` theme, uses semantic styles and rich
colors, and configures bottom-right placement, a four-second duration, and a
close button. Sonner manages stacking (three visible by default) and announces
new toasts through a polite live region.

## Verification

Use `useProfileActions.test.tsx`, `useGalleryActions.test.tsx`, and
`PhotoRenameModal.test.tsx` for action feedback. Assert the visible outcome and
the intended toast; a validation-only failure should remain inline. If a
`vi.mock('sonner', ...)` factory refers to spies declared outside the factory,
create those spies with `vi.hoisted()`.
