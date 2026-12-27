import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Moon, Plus, Sun, Trash2 } from 'lucide-react';
import { APPEARANCE_PRESETS, getStyleName, sameStyle } from '../../features/appearance/style';
import { useModal } from '../../hooks/useModal';
import { appearanceService } from '../../services/appearanceService';
import type {
  AppearanceDraft,
  AppearanceStyle,
  AppearanceTemplate,
  MediaCover,
} from '../../types/appearance';
import { TemplateDialog } from './TemplateDialog';
import { t } from '../../i18n';

interface DesignLibraryProps {
  title: string;
  draft: AppearanceDraft;
  cover: MediaCover | null;
  onChange: (style: AppearanceStyle) => void;
}

export function DesignLibrary({ title, draft, cover, onChange }: DesignLibraryProps) {
  const dialog = useModal<AppearanceTemplate>();
  const saveButton = useRef<HTMLButtonElement>(null);
  const [templates, setTemplates] = useState<AppearanceTemplate[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const editedDuringLoad = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    const edited = new Set<string>();
    editedDuringLoad.current = edited;
    try {
      const result = await appearanceService.listTemplates();
      if (editedDuringLoad.current !== edited) return;
      // A save or deletion can finish before the list snapshot arrives.
      setTemplates((current) =>
        edited.size === 0
          ? result
          : [
              ...result.filter((item) => !edited.has(item.id)),
              ...current.filter((item) => edited.has(item.id)),
            ].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setStatus('ready');
    } catch {
      if (editedDuringLoad.current === edited) setStatus('failed');
    } finally {
      if (editedDuringLoad.current === edited) editedDuringLoad.current = null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void load();
    });
    return () => {
      active = false;
      editedDuringLoad.current = null;
    };
  }, [load]);

  function complete(template: AppearanceTemplate) {
    const deleting = dialog.data !== null;
    editedDuringLoad.current?.add(template.id);
    setTemplates((current) => {
      const remaining = current.filter((item) => item.id !== template.id);
      if (!deleting) {
        remaining.push(template);
        remaining.sort((a, b) => a.name.localeCompare(b.name));
      }
      return remaining;
    });
    dialog.close();
    // The delete trigger no longer exists when focus returns to the library.
    if (deleting) requestAnimationFrame(() => saveButton.current?.focus());
  }

  function card(id: string, name: string, style: AppearanceTemplate['style'], template?: AppearanceTemplate) {
    const block = style.cover_display_option === 'text_block';
    const active = sameStyle(draft, style);
    const isDefault = !template && id === 'default';
    const Scheme = style.public_color_scheme === 'dark' ? Moon : Sun;
    return (
      <li
        key={id}
        className={`relative min-w-0 ${isDefault ? 'col-span-2' : ''}`}
      >
        <button
          type="button"
          aria-label={name}
          aria-pressed={active}
          title={name}
          onClick={() => onChange(style)}
          className="block w-full overflow-hidden rounded-xl border border-border text-left hover:bg-surface-1 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:ring-1 aria-pressed:ring-accent"
        >
          <span
            aria-hidden="true"
            className={`relative block overflow-hidden bg-surface-1 text-text ${isDefault ? 'aspect-4/1 sm:aspect-3/1' : 'aspect-2/1 sm:aspect-3/2'}`}
          >
            {cover?.thumbnail_url && (
              <img
                src={cover.thumbnail_url}
                alt=""
                loading="lazy"
                className="absolute inset-0 size-full object-cover"
                style={{ objectPosition: `${draft.cover_focal_x}% ${draft.cover_focal_y}%` }}
              />
            )}
            <span
              className={`pg-hero__content absolute inset-0 flex flex-col ${cover?.thumbnail_url ? 'bg-black/45 text-white' : ''}`}
              data-title-position={style.title_position}
              style={{ padding: '0.5rem' }}
            >
              <span
                className={`max-w-full ${block ? 'rounded-md bg-black/60 p-1.5 text-white' : ''}`}
              >
                <span
                  data-title-font={style.title_font}
                  className="line-clamp-2 text-sm leading-tight [overflow-wrap:anywhere]"
                >
                  {title}
                </span>
              </span>
            </span>
          </span>
          <span
            className={`flex min-h-11 items-center gap-2 pl-2 text-sm font-semibold ${template ? 'pr-11' : 'pr-2'}`}
          >
            <Scheme size={14} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="truncate">{name}</span>
            {active && <Check className="ml-auto shrink-0" size={16} aria-hidden="true" />}
          </span>
        </button>
        {template && (
          <button
            type="button"
            aria-label={t('Delete template {name}', { name })}
            onClick={() => dialog.open(template)}
            className="absolute right-px bottom-px grid size-11 place-items-center rounded-xl text-muted hover:bg-danger/10 hover:text-danger"
          >
            <Trash2 size={16} aria-hidden="true" />
          </button>
        )}
      </li>
    );
  }

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="font-bold">{t('Presets')}</h3>
          <span className="text-sm text-muted">{getStyleName(draft)}</span>
        </div>
        <ul className="grid grid-cols-2 gap-3">{APPEARANCE_PRESETS.map(({ id, name, style }) => card(id, name, style))}</ul>
      </section>
      <section className="space-y-3">
        <h3 className="font-bold">{t('My templates')}</h3>
        <button
          type="button"
          ref={saveButton}
          onClick={() => dialog.open()}
          className="min-h-11 w-full rounded-xl border border-border px-3 text-sm font-semibold hover:bg-surface-1"
        >
          <Plus className="mr-2 inline" size={16} aria-hidden="true" />
          {t('Save as template')}
        </button>
        {status === 'loading' && (
          <p role="status" className="text-sm text-muted">
            {t('Loading templates…')}
          </p>
        )}
        {status === 'failed' && (
          <div role="alert" className="flex items-center justify-between gap-2 text-sm">
            <span className="text-danger">{t('Could not load templates.')}</span>
            <button
              type="button"
              className="min-h-11 px-2 font-semibold text-accent"
              onClick={() => {
                setStatus('loading');
                void load();
              }}
            >
              {t('Retry')}
            </button>
          </div>
        )}
        {templates.length > 0 && (
          <ul className="grid grid-cols-2 gap-2">{templates.map(template => card(template.id, template.name, template.style, template))}</ul>
        )}
      </section>
      {dialog.isOpen && (
        <TemplateDialog
          draft={draft}
          template={dialog.data}
          onClose={dialog.close}
          onComplete={complete}
        />
      )}
    </div>
  );
}
