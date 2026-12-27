import { useRef, useState, type FormEvent } from 'react';
import { pickAppearanceStyle } from '../../features/appearance/style';
import { handleApiError } from '../../lib/errorHandling';
import { appearanceService } from '../../services/appearanceService';
import type { AppearanceDraft, AppearanceTemplate } from '../../types/appearance';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { t } from '../../i18n';

interface TemplateDialogProps {
  draft: AppearanceDraft;
  template: AppearanceTemplate | null;
  onClose: () => void;
  onComplete: (template: AppearanceTemplate) => void;
}

export function TemplateDialog({ draft, template, onClose, onComplete }: TemplateDialogProps) {
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trimmed = name.trim();
  const tooLong = trimmed.length > 64 && [...trimmed].length > 64;
  const disabled = busy || (!template && (!trimmed || tooLong));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setBusy(true);
    setError('');
    let result: AppearanceTemplate;
    try {
      if (template) {
        await appearanceService.deleteTemplate(template.id);
        result = template;
      } else {
        result = await appearanceService.createTemplate(trimmed, pickAppearanceStyle(draft));
      }
    } catch (cause) {
      const { statusCode } = handleApiError(cause);
      if (template) {
        setError(statusCode === 404 ? t('Template not found.') : t('Could not delete the template.'));
      } else {
        setError(
          statusCode === 409
            ? t('Template name already exists. Choose a different name.')
            : t('Could not save the template.'),
        );
      }
      setBusy(false);
      return;
    }
    onComplete(result);
  }

  return (
    <AppDialog
      open
      onClose={onClose}
      canClose={!busy}
      initialFocusRef={template ? cancel : input}
      size="sm"
      panelClassName="rounded-2xl bg-surface p-6 text-text shadow-xl"
    >
      <AppDialogTitle className="text-xl font-bold">
        {template ? t('Delete template?') : t('Save as template')}
      </AppDialogTitle>
      <AppDialogDescription className="mt-2 text-muted [overflow-wrap:anywhere]">
        {template
          ? t('Remove “{name}” from your templates? This won’t change any gallery or project.', { name: template.name })
          : t('Save the current style without publishing changes. Cover photos and cropping are not included.')}
      </AppDialogDescription>
      <form onSubmit={submit}>
        {!template && (
          <label className="mt-4 block text-sm font-semibold">
            {t('Template name')}
            <input
              ref={input}
              type="text"
              required
              disabled={busy}
              value={name}
              aria-invalid={tooLong}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
              className="mt-2 block min-h-11 w-full rounded-xl border border-border bg-surface-1 px-3 font-normal text-text"
            />
          </label>
        )}
        {(error || tooLong) && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {tooLong ? t('Use up to 64 characters.') : error}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            ref={cancel}
            className="min-h-11 px-4"
            disabled={busy}
            onClick={onClose}
          >
            {t('Cancel')}
          </button>
          <button
            type="submit"
            disabled={disabled}
            className={`min-h-11 rounded-xl px-4 font-semibold disabled:opacity-60 ${template ? 'bg-danger/10 text-danger' : 'bg-accent text-accent-foreground'}`}
          >
            {busy
              ? template
                ? t('Deleting…')
                : t('Saving…')
              : error
                ? t('Retry')
                : template
                  ? t('Delete')
                  : t('Save template')}
          </button>
        </div>
      </form>
    </AppDialog>
  );
}
