import { useState } from 'react';
import { Languages } from 'lucide-react';
import { changeLocale, languages, locale, t } from '../i18n';

export function LanguageSelect({ disabled = false }: { disabled?: boolean } = {}) {
  const [value, setValue] = useState(locale);

  return (
    <label className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-xl text-text">
      <Languages aria-hidden="true" className="hidden size-4 shrink-0 text-muted sm:block" />
      <span className="sr-only">{t('Language')}</span>
      <select
        className="min-h-11 min-w-0 rounded-xl border border-border bg-surface px-2 py-1 pe-8 text-base text-text focus-visible:ring-[3px] focus-visible:ring-accent sm:text-sm"
        value={value}
        disabled={disabled}
        title={t('Changing the language reloads the page.')}
        onChange={(event) => {
          const next = languages.find(({ tag }) => tag === event.currentTarget.value)?.tag;
          if (next && next !== locale) {
            setValue(next);
            changeLocale(next);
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
