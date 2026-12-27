import { Languages, LoaderCircle } from 'lucide-react';
import { toast } from 'sonner';
import { changeLocale, languages, t, useLocale, usePendingLocale } from '../i18n';

export function LanguageSelect({ disabled = false }: { disabled?: boolean } = {}) {
  const locale = useLocale();
  const pending = usePendingLocale();

  return (
    <label className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-xl text-text">
      {pending ? (
        <LoaderCircle aria-hidden="true" className="size-4 shrink-0 text-muted motion-safe:animate-spin" />
      ) : (
        <Languages aria-hidden="true" className="hidden size-4 shrink-0 text-muted sm:block" />
      )}
      <span role="status" className="sr-only">{pending ? t('Loading language…') : ''}</span>
      <select
        className="min-h-11 min-w-0 rounded-xl border border-border bg-surface px-2 py-1 pe-8 text-base text-text focus-visible:ring-[3px] focus-visible:ring-accent sm:text-sm"
        aria-label={t('Language')}
        value={pending ?? locale}
        disabled={disabled}
        onChange={(event) => {
          const next = languages.find(({ tag }) => tag === event.currentTarget.value)?.tag;
          if (next) {
            void changeLocale(next).catch(() => toast.error(t('Could not load the selected language.')));
          }
        }}
      >
        {languages.map(({ tag, label }) => (
          <option key={tag} value={tag} lang={tag}>{label}</option>
        ))}
      </select>
    </label>
  );
}
