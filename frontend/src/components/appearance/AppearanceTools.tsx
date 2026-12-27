import { useState } from 'react';
import { Check, Grid2X2, Image, Moon, Palette, Sun, Type } from 'lucide-react';
import type { AppearanceDraft, MediaCover, TitleFont, TitlePosition } from '../../types/appearance';
import { AppTabs } from '../ui/AppTabs';
import { ApplyAppearance } from './ApplyAppearance';
import { CoverTools } from './CoverTools';
import { DesignLibrary } from './DesignLibrary';
import type { AppearanceEditorProps } from './constants';
import { t, useLocale } from '../../i18n';
import { getSchemeLabels, getSpacingLabels, getTitlePositionLabels } from './labels';

const sections = { Design: Palette, Cover: Image, Type, Gallery: Grid2X2 };
export type Section = keyof typeof sections;
const names = Object.keys(sections) as Section[];
const fontNames: Record<TitleFont, string> = {
  pt_sans: 'PT Sans',
  pt_serif: 'PT Serif',
  oswald: 'Oswald',
};
const positions = [
  'top_left',
  'top_center',
  'top_right',
  'middle_left',
  'middle_center',
  'middle_right',
  'bottom_left',
  'bottom_center',
  'bottom_right',
] satisfies TitlePosition[];
const spacingGaps = { small: 'gap-0.5', medium: 'gap-1', large: 'gap-2' };
const option =
  'min-h-11 rounded-xl border px-2 text-sm font-semibold capitalize transition-colors motion-reduce:transition-none border-border hover:bg-surface-1 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:ring-1 aria-pressed:ring-accent';

interface ToolsProps extends Pick<
  AppearanceEditorProps,
  'id' | 'name' | 'galleryIds' | 'onLoadCoverPhotos'
> {
  draft: AppearanceDraft;
  savedStyle: AppearanceDraft;
  cover: MediaCover | null;
  dirty: boolean;
  desktop: boolean;
  section: Section;
  onSectionChange: (section: Section) => void;
  onChange: (patch: Partial<AppearanceDraft>) => void;
  onSelect: (cover: MediaCover | null) => void;
}

export function AppearanceTools({
  id,
  name,
  galleryIds,
  onLoadCoverPhotos,
  draft,
  savedStyle,
  cover,
  dirty,
  desktop,
  section,
  onSectionChange,
  onChange,
  onSelect,
}: ToolsProps) {
  useLocale();
  const titlePositionLabels = getTitlePositionLabels();
  const schemeLabels = getSchemeLabels();
  const spacingLabels = getSpacingLabels();
  const sectionLabels: Record<Section, string> = {
    Design: t('Design'),
    Cover: t('Cover'),
    Type: t('Type'),
    Gallery: t('Gallery'),
  };
  const [expanded, setExpanded] = useState(desktop);

  const panels = {
    Design: (
      <>
        <DesignLibrary title={name} draft={draft} cover={cover} onChange={onChange} />
        {galleryIds && (
          <ApplyAppearance projectId={id} galleryIds={galleryIds} style={savedStyle} dirty={dirty} />
        )}
      </>
    ),
    Cover: (
      <CoverTools
        draft={draft}
        cover={cover}
        onChange={onChange}
        onSelect={onSelect}
        onLoadCoverPhotos={onLoadCoverPhotos}
      />
    ),
    Type: (
      <div className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="font-bold">{t('Title font')}</legend>
          {(Object.keys(fontNames) as TitleFont[]).map((font) => (
            <button
              type="button"
              key={font}
              aria-label={fontNames[font]}
              aria-pressed={draft.title_font === font}
              className={`${option} flex w-full items-center gap-3 px-3 py-2`}
              onClick={() => onChange({ title_font: font })}
            >
              <span
                data-title-font={font}
                className="min-w-0 flex-1 truncate text-left text-xl normal-case text-text"
              >
                {name}
              </span>
              {fontNames[font]}
              {draft.title_font === font && <Check size={16} aria-hidden="true" />}
            </button>
          ))}
        </fieldset>
        <fieldset disabled={!cover} className="disabled:opacity-50">
          <legend className="mb-2 font-bold">{t('Title position')}</legend>
          {!cover && <p className="mb-2 text-sm">{t('Choose a cover to position the title.')}</p>}
          <button
            type="button"
            className={`${option} mb-2 w-full normal-case`}
            aria-pressed={draft.title_position === 'auto'}
            onClick={() => onChange({ title_position: 'auto' })}
          >
            {t('Auto')}
          </button>
          <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-surface-1 p-1">
            {positions.map((position) => {
              const label = titlePositionLabels[position];
              const selected = draft.title_position === position;
              return (
                <button
                  key={position}
                  type="button"
                  aria-label={label}
                  title={label}
                  className="grid min-h-11 place-items-center rounded-lg text-muted hover:bg-surface aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                  aria-pressed={selected}
                  onClick={() => onChange({ title_position: position })}
                >
                  {selected ? (
                    <Type size={18} aria-hidden="true" />
                  ) : (
                    <span className="size-2 rounded-full bg-current" />
                  )}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-center text-sm capitalize text-muted" aria-live="polite">
            {draft.title_position === 'auto'
              ? t('Default for this composition')
              : titlePositionLabels[draft.title_position]}
          </p>
        </fieldset>
      </div>
    ),
    Gallery: (
      <div className="space-y-6">
        <fieldset>
          <legend className="mb-3 font-bold">{t('Photo spacing')}</legend>
          <div className="grid grid-cols-3 gap-2">
            {(['small', 'medium', 'large'] as const).map((spacing) => (
              <button
                type="button"
                className={option}
                key={spacing}
                aria-pressed={draft.public_photo_spacing === spacing}
                onClick={() => onChange({ public_photo_spacing: spacing })}
              >
                <span
                  aria-hidden="true"
                  className={`mx-auto mt-3 mb-1 grid h-9 w-14 grid-cols-2 ${spacingGaps[spacing]}`}
                >
                  {[0, 1, 2, 3].map((cell) => (
                    <span key={cell} className="rounded-xs bg-current opacity-70" />
                  ))}
                </span>
                <span className="mb-2 block">{spacingLabels[spacing]}</span>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-3 font-bold">{t('Color scheme')}</legend>
          <div className="grid grid-cols-2 gap-2">
            {(['light', 'dark'] as const).map((scheme) => (
              <button
                type="button"
                className={option}
                key={scheme}
                aria-pressed={draft.public_color_scheme === scheme}
                onClick={() => onChange({ public_color_scheme: scheme })}
              >
                {scheme === 'light' ? (
                  <Sun className="mr-2 inline" size={17} />
                ) : (
                  <Moon className="mr-2 inline" size={17} />
                )}
                {schemeLabels[scheme]}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
    ),
  };

  return (
    <>
      <AppTabs
        selectedKey={section}
        onChange={(key) => {
          setExpanded(true);
          onSectionChange(key);
        }}
        preserveInactivePanels
        className={desktop ? 'flex h-full min-h-0 flex-col' : undefined}
        listClassName={desktop ? 'grid grid-cols-4 border-b border-border px-2' : 'hidden'}
        panelsClassName={desktop ? 'min-h-0 flex-1' : expanded ? undefined : 'hidden'}
        defaultPanelClassName={`overflow-y-auto overscroll-contain ${
          desktop ? 'h-full p-4' : 'max-h-[clamp(96px,100dvh-280px,42dvh)] border-b border-border p-3'
        }`}
        items={names.map((key) => {
          const Icon = sections[key];
          return {
            key,
            tab: (
              <>
                <Icon size={18} aria-hidden="true" />
                {sectionLabels[key]}
              </>
            ),
            panel: panels[key],
            tabClassName: ({ selected }) =>
              `flex min-h-16 flex-col items-center justify-center gap-1 border-b-2 text-sm font-semibold ${selected ? 'border-accent bg-accent/10 text-text' : 'border-transparent text-muted hover:text-text'}`,
          };
        })}
      />
      {!desktop && (
        <div className="grid grid-cols-4 pb-[env(safe-area-inset-bottom)]">
          {names.map((key) => {
            const Icon = sections[key];
            return (
              <button
                type="button"
                key={key}
                aria-expanded={expanded && section === key}
                className="flex min-h-14 flex-col items-center justify-center gap-1 border-t-2 border-transparent text-xs font-semibold text-muted aria-expanded:border-accent aria-expanded:bg-accent/10 aria-expanded:text-text"
                onClick={() => {
                  setExpanded(!expanded || section !== key);
                  onSectionChange(key);
                }}
              >
                <Icon size={18} aria-hidden="true" />
                {sectionLabels[key]}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
