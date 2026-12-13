import { useState } from 'react';
import { Grid2X2, Image, Palette, Type } from 'lucide-react';
import type { AppearanceDraft, MediaCover, TitleFont } from '../../types/appearance';
import { AppTabs } from '../ui/AppTabs';
import { ApplyAppearance } from './ApplyAppearance';
import { CoverTools } from './CoverTools';
import { DesignLibrary } from './DesignLibrary';
import type { AppearanceEditorProps } from './constants';

const sections = { Design: Palette, Cover: Image, Type, Gallery: Grid2X2 };
type Section = keyof typeof sections;
const names = Object.keys(sections) as Section[];
const fontNames: Record<TitleFont, string> = {
  pt_sans: 'PT Sans',
  pt_serif: 'PT Serif',
  oswald: 'Oswald',
};
const option =
  'min-h-11 rounded-xl border px-2 text-sm font-semibold capitalize transition-colors motion-reduce:transition-none border-border hover:bg-surface-1 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent';

interface ToolsProps extends Pick<
  AppearanceEditorProps,
  'id' | 'name' | 'galleryCount' | 'onLoadCoverPhotos'
> {
  draft: AppearanceDraft;
  cover: MediaCover | null;
  dirty: boolean;
  desktop: boolean;
  onChange: (patch: Partial<AppearanceDraft>) => void;
  onSelect: (cover: MediaCover | null) => void;
}

export function AppearanceTools({
  id,
  name,
  galleryCount,
  onLoadCoverPhotos,
  draft,
  cover,
  dirty,
  desktop,
  onChange,
  onSelect,
}: ToolsProps) {
  const [section, setSection] = useState<Section>('Design');
  const [expanded, setExpanded] = useState(false);
  const panels = {
    Design: (
      <>
        <DesignLibrary title={name} draft={draft} cover={cover} onChange={onChange} />
        {!!galleryCount && <ApplyAppearance projectId={id} count={galleryCount} dirty={dirty} />}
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
      <section className="space-y-3">
        <h3 className="font-bold">Title font</h3>
        {(Object.keys(fontNames) as TitleFont[]).map((font) => (
          <button
            type="button"
            key={font}
            aria-label={fontNames[font]}
            aria-pressed={draft.title_font === font}
            className={`${option} w-full p-4 text-left`}
            onClick={() => onChange({ title_font: font })}
          >
            {fontNames[font]}
            <span className="mt-1 block text-2xl normal-case text-text" data-title-font={font}>
              Портрет · Portrait
            </span>
          </button>
        ))}
      </section>
    ),
    Gallery: (
      <div className="space-y-6">
        <fieldset>
          <legend className="mb-3 font-bold">Photo spacing</legend>
          <div className="grid grid-cols-3 gap-2">
            {(['small', 'medium', 'large'] as const).map((spacing) => (
              <button
                type="button"
                className={option}
                key={spacing}
                aria-pressed={draft.public_photo_spacing === spacing}
                onClick={() => onChange({ public_photo_spacing: spacing })}
              >
                {spacing}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-3 font-bold">Color scheme</legend>
          <div className="grid grid-cols-2 gap-2">
            {(['light', 'dark'] as const).map((scheme) => (
              <button
                type="button"
                className={option}
                key={scheme}
                aria-pressed={draft.public_color_scheme === scheme}
                onClick={() => onChange({ public_color_scheme: scheme })}
              >
                {scheme}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
    ),
  };

  if (desktop)
    return (
      <AppTabs
        selectedKey={section}
        onChange={setSection}
        className="flex h-full min-h-0 flex-col"
        listClassName="grid grid-cols-4 border-b border-border px-2"
        panelsClassName="min-h-0 overflow-y-auto overscroll-contain"
        defaultPanelClassName="p-4"
        items={names.map((key) => ({
          key,
          tab: key,
          panel: panels[key],
          tabClassName: ({ selected }) =>
            `min-h-12 border-b-2 text-sm font-semibold ${selected ? 'border-accent text-accent' : 'border-transparent text-muted hover:text-text'}`,
        }))}
      />
    );
  return (
    <>
      {expanded && (
        <div
          key={section}
          className="max-h-[42dvh] overflow-y-auto overscroll-contain border-b border-border p-4"
        >
          {panels[section]}
        </div>
      )}
      <div className="grid grid-cols-4 pb-[env(safe-area-inset-bottom)]">
        {names.map((key) => {
          const Icon = sections[key];
          return (
            <button
              type="button"
              key={key}
              aria-pressed={expanded && section === key}
              className="flex min-h-14 flex-col items-center justify-center gap-1 text-xs font-semibold text-muted aria-pressed:text-accent"
              onClick={() => {
                setExpanded(!expanded || section !== key);
                setSection(key);
              }}
            >
              <Icon size={18} aria-hidden="true" />
              {key}
            </button>
          );
        })}
      </div>
    </>
  );
}
