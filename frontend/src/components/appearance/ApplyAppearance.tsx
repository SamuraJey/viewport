import { useState } from 'react';
import { getStyleName, pickAppearanceStyle } from '../../features/appearance/style';
import { useModal } from '../../hooks/useModal';
import { handleApiError } from '../../lib/errorHandling';
import { appearanceService } from '../../services/appearanceService';
import type { AppearanceApplyConfirmation, AppearanceDraft } from '../../types/appearance';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { t } from '../../i18n';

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
        {t('Apply to all galleries')}
      </button>
      <p aria-live="polite" className="mt-2 text-muted">
        {dirty
          ? t('Save the project style first.')
          : applied !== undefined
            ? applied === 1
              ? t('Applied to {count} gallery.', { count: applied })
              : t('Applied to {count} galleries.', { count: applied })
            : t('Copy the saved style to direct gallery links.')}
      </p>
      <AppDialog
        open={dialog.isOpen}
        onClose={dialog.close}
        canClose={!busy}
        panelClassName="rounded-2xl bg-surface p-6 text-text shadow-xl"
      >
        <AppDialogTitle className="text-xl font-bold">
          {count === 1 ? t('Apply to {count} gallery?', { count }) : t('Apply to {count} galleries?', { count })}
        </AppDialogTitle>
        <AppDialogDescription className="mt-2 text-muted">
          {t('This replaces individual styles with the saved {design} design, including direct-only galleries. Cover photos and cropping stay unchanged. Future edits won’t sync automatically.', {
            design: confirmation ? getStyleName(confirmation.style) : '',
          })}
        </AppDialogDescription>
        {error && (
          <p role="alert" className="mt-3 text-danger">
            {error === 'conflict'
              ? t('The project style or gallery list could not be confirmed. Reload the project before applying again.')
              : t('Could not apply the project style.')}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="min-h-11 px-4" disabled={busy} onClick={dialog.close}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="min-h-11 rounded-xl bg-accent px-4 font-semibold text-accent-foreground disabled:opacity-60"
            disabled={busy || dirty || error === 'conflict'}
            onClick={apply}
          >
            {busy ? t('Applying…') : error === 'failed' ? t('Retry') : t('Apply')}
          </button>
        </div>
      </AppDialog>
    </section>
  );
}
