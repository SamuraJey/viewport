import { useId, type RefObject } from 'react';
import { Check, ChevronDown, LoaderCircle } from 'lucide-react';
import { toast } from 'sonner';
import { changeLocale, languages, t, useLocale, usePendingLocale } from '../i18n';
import { cn } from '../lib/utils';
import { AppPopover } from './ui/AppPopover';

interface LanguageSelectProps {
  disabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  placement?: 'drawer' | 'scoped';
}

function Flag({ file }: { file: string }) {
  return (
    <span className="flex h-4 w-5 shrink-0 items-center">
      <img
        src={`${import.meta.env.BASE_URL}flags/${file}`}
        alt=""
        className="block h-auto w-full rounded-[2px] ring-1 ring-border"
      />
    </span>
  );
}

export function LanguageSelect({ disabled = false, buttonRef, placement }: LanguageSelectProps) {
  const locale = useLocale();
  const pending = usePendingLocale();
  const anchorId = '--language-' + useId().replace(/[^\w-]/g, '');
  const displayed = languages.find(({ tag }) => tag === (pending ?? locale))!;
  const label = t('Language');

  return (
    <div className="shrink-0">
      <AppPopover
        className="relative"
        anchor={placement === 'scoped' ? false : 'bottom end'}
        topLayerAnchor={placement === 'drawer' ? anchorId : undefined}
        disabled={disabled}
        buttonRef={buttonRef}
        buttonAriaLabel={`${label}: ${displayed.code}`}
        buttonClassName="flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-border/60 bg-surface-1 px-2 text-sm leading-none font-bold text-text transition-colors hover:border-border hover:bg-surface-2 data-open:border-accent/65 data-open:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:opacity-50"
        buttonContent={
          <>
            <Flag file={displayed.flag} />
            <span className="w-[2.25em] text-center">{displayed.code}</span>
            {pending ? (
              <LoaderCircle aria-hidden className="size-3 shrink-0 text-muted motion-safe:animate-spin" />
            ) : (
              <ChevronDown aria-hidden className="size-3 shrink-0 text-muted in-data-open:rotate-180" />
            )}
          </>
        }
        panelFocus
        panelClassName={cn(
          'w-48 rounded-xl border border-border/70 bg-surface p-1 text-text shadow-lg [--anchor-gap:6px]',
          placement === 'scoped' && 'absolute end-0 top-full mt-1.5',
          placement === 'drawer' && 'language-options-drawer',
        )}
        panel={(close) => (
          <div role="group" aria-label={label}>
            {languages.map(({ tag, label: nativeName, flag }) => (
              <button
                key={tag}
                type="button"
                aria-pressed={tag === locale}
                className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-sm leading-snug hover:bg-surface-1 aria-pressed:bg-surface-2 aria-pressed:font-bold focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text"
                onClick={() => {
                  close();
                  void changeLocale(tag).catch(() => toast.error(t('Could not load the selected language.')));
                }}
              >
                <Flag file={flag} />
                <span className="min-w-0 flex-1 wrap-anywhere" lang={tag}>{nativeName}</span>
                {tag === locale && <Check aria-hidden className="size-4 shrink-0 text-accent-text" />}
              </button>
            ))}
          </div>
        )}
      />
      <span role="status" className="sr-only">{pending ? t('Loading language…') : ''}</span>
    </div>
  );
}
