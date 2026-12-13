import { useState } from 'react';
import { useModal } from '../../hooks/useModal';
import { appearanceService } from '../../services/appearanceService';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';

export function ApplyAppearance({
  projectId,
  count,
  dirty,
}: {
  projectId: string;
  count: number;
  dirty: boolean;
}) {
  const dialog = useModal();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [applied, setApplied] = useState<number>();

  async function apply() {
    if (busy || dirty) return;
    setBusy(true);
    setFailed(false);
    try {
      const { applied_count } = await appearanceService.applyToGalleries(projectId);
      setApplied(applied_count);
      dialog.close();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-6 border-t border-border pt-4 text-sm">
      <button
        type="button"
        disabled={dirty || busy}
        onClick={() => {
          setFailed(false);
          dialog.open();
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
          This replaces individual styles, including direct-only galleries. Cover photos and
          cropping stay unchanged. Future edits won’t sync automatically.
        </AppDialogDescription>
        {failed && (
          <p role="alert" className="mt-3 text-danger">
            Could not apply the project style.
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="min-h-11 px-4" disabled={busy} onClick={dialog.close}>
            Cancel
          </button>
          <button
            type="button"
            className="min-h-11 rounded-xl bg-accent px-4 font-semibold text-accent-foreground disabled:opacity-60"
            disabled={busy}
            onClick={apply}
          >
            {busy ? 'Applying…' : failed ? 'Retry' : 'Apply'}
          </button>
        </div>
      </AppDialog>
    </section>
  );
}
