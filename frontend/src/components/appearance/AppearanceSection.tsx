import { useRef } from 'react';
import { getStyleName } from '../../features/appearance/style';
import type { UseModalReturn } from '../../hooks/useModal';
import { AppearanceEditor } from './AppearanceEditor';
import { DISPLAY_OPTION_CONFIG, type AppearanceEditorProps } from './constants';
import { getLocale, t, useLocale } from '../../i18n';
import { getSchemeLabels, getSpacingLabels, getTitlePositionLabels } from './labels';

export interface AppearanceSectionControls
  extends Pick<AppearanceEditorProps, 'onLoadCoverPhotos' | 'onSaveAppearance'> {
  editor: UseModalReturn<HTMLElement>;
}

type AppearanceSectionProps = AppearanceSectionControls &
  Pick<AppearanceEditorProps, 'id' | 'name' | 'scope' | 'initialDraft' | 'galleryIds'>;

const fontNames = { pt_sans: 'PT Sans', pt_serif: 'PT Serif', oswald: 'Oswald' };

export function AppearanceSection({ editor, ...props }: AppearanceSectionProps) {
  useLocale();
  const titlePositionLabels = getTitlePositionLabels();
  const schemeLabels = getSchemeLabels();
  const spacingLabels = getSpacingLabels();
  const openButton = useRef<HTMLButtonElement>(null);
  const style = props.initialDraft;
  const composition = DISPLAY_OPTION_CONFIG.find(option => option.value === style.cover_display_option);

  function close() {
    const trigger = editor.data ?? openButton.current;
    editor.close();
    // Wait for the dialog to release the background, including after a nested discard prompt.
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }

  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-5 text-text sm:flex-row sm:items-center sm:justify-between sm:p-6 dark:bg-surface-dark">
      <div className="space-y-2">
        <h2 className="text-lg font-bold">{getStyleName(style)}</h2>
        <p className="text-sm">
          {composition?.label} · {fontNames[style.title_font]} · {titlePositionLabels[style.title_position].toLocaleLowerCase(getLocale())} ·{' '}
          {schemeLabels[style.public_color_scheme].toLocaleLowerCase(getLocale())} · {spacingLabels[style.public_photo_spacing].toLocaleLowerCase(getLocale())}
        </p>
        <p className="text-sm text-muted">
          {props.scope === 'project'
            ? t('Project links use this design across all gallery tabs. Direct gallery links keep their own styles.')
            : t('This design applies to direct gallery links only. Project links use the project design.')}
        </p>
      </div>
      <button
        ref={openButton}
        type="button"
        aria-haspopup="dialog"
        onClick={event => editor.open(event.currentTarget)}
        className="min-h-11 shrink-0 rounded-xl bg-accent px-4 text-sm font-bold text-accent-foreground hover:bg-accent/90 focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-2"
      >
        {t('Open editor')}
      </button>
      {editor.isOpen && <AppearanceEditor {...props} onClose={close} />}
    </section>
  );
}
