import { useState } from 'react';
import { getStyleName, pickAppearanceStyle } from '../../features/appearance/style';
import { useModal } from '../../hooks/useModal';
import { handleApiError } from '../../lib/errorHandling';
import { appearanceService } from '../../services/appearanceService';
import type { AppearanceApplyConfirmation, AppearanceDraft } from '../../types/appearance';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';

export function ApplyAppearance({
  projectId,
  galleryIds,
  style,
  dirty,
}: {
  projectId: string;
  galleryIds: string[];
  style: AppearanceDraft;
  dirty: boolean;
}) {
  const dialog = useModal<AppearanceApplyConfirmation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'failed' | 'conflict' | null>(null);
  const [applied, setApplied] = useState<number>();
  const confirmation = dialog.data;
  const count = confirmation?.gallery_ids.length ?? 0;

  async function apply() {
    if (!confirmation || busy || dirty || error === 'conflict') return;
    setBusy(true);
    setError(null);
    try {
      const { applied_count } = await appearanceService.applyToGalleries(projectId, confirmation);
      setApplied(applied_count);
      dialog.close();
    } catch (reason) {
      setError(handleApiError(reason).statusCode === 409 ? 'conflict' : 'failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      hidden={!galleryIds.length && applied === undefined && !dialog.isOpen}
      className="mt-6 border-t border-border pt-4 text-sm"
    >
      <button
        type="button"
        disabled={dirty || busy || !galleryIds.length}
        onClick={() => {
          setError(null);
          dialog.open({ style: pickAppearanceStyle(style), gallery_ids: galleryIds });
        }}
        className="min-h-11 w-full rounded-xl border border-border px-3 font-semibold hover:bg-surface-1 disabled:opacity-50"
      >
        Apply to all galleries
      </button>
      <p aria-live="polite" className="mt-2 text-muted">
        {dirty
          ? 'Save the project style first.'
          : applied !== undefined
            ? `Applied to ${applied} ${applied === 1 ? 'gallery' : 'galleries'}.`
            : 'Copy the saved style to direct gallery links.'}
      </p>
      <AppDialog
        open={dialog.isOpen}
        onClose={dialog.close}
        canClose={!busy}
        panelClassName="rounded-2xl bg-surface p-6 text-text shadow-xl"
      >
        <AppDialogTitle className="text-xl font-bold">
          Apply to {count} {count === 1 ? 'gallery' : 'galleries'}?
        </AppDialogTitle>
        <AppDialogDescription className="mt-2 text-muted">
          This replaces individual styles with the saved{' '}
          {confirmation && getStyleName(confirmation.style)} design, including direct-only
          galleries. Cover photos and cropping stay unchanged. Future edits won’t sync automatically.
        </AppDialogDescription>
        {error && (
          <p role="alert" className="mt-3 text-danger">
            {error === 'conflict'
              ? 'The project style or gallery list could not be confirmed. Reload the project before applying again.'
              : 'Could not apply the project style.'}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="min-h-11 px-4" disabled={busy} onClick={dialog.close}>
            Cancel
          </button>
          <button
            type="button"
            className="min-h-11 rounded-xl bg-accent px-4 font-semibold text-accent-foreground disabled:opacity-60"
            disabled={busy || dirty || error === 'conflict'}
            onClick={apply}
          >
            {busy ? 'Applying…' : error === 'failed' ? 'Retry' : 'Apply'}
          </button>
        </div>
      </AppDialog>
    </section>
  );
}
