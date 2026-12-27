import type { PointerEvent } from 'react';
import { useModal } from '../../hooks/useModal';
import type { AppearanceDraft, MediaCover } from '../../types/appearance';
import { CoverPicker } from './CoverPicker';
import { DISPLAY_OPTION_CONFIG, type AppearanceEditorProps } from './constants';
import { clampFocal } from './utils';
import { t } from '../../i18n';

interface CoverToolsProps extends Pick<AppearanceEditorProps, 'onLoadCoverPhotos'> {
  draft: AppearanceDraft;
  cover: MediaCover | null;
  onChange: (patch: Partial<AppearanceDraft>) => void;
  onSelect: (cover: MediaCover | null) => void;
}

const axes = [
  ['cover_focal_x', 'Horizontal focus'],
  ['cover_focal_y', 'Vertical focus'],
] as const;

const option =
  'min-h-11 rounded-xl border border-border px-2 text-sm font-semibold hover:bg-surface-1 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:ring-1 aria-pressed:ring-accent focus-visible:ring-2 focus-visible:ring-accent';

export function CoverTools({
  draft,
  cover,
  onChange,
  onSelect,
  onLoadCoverPhotos,
}: CoverToolsProps) {
  const picker = useModal();

  function setFocus(event: PointerEvent<HTMLImageElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    onChange({
      cover_focal_x: clampFocal((100 * (event.clientX - rect.left)) / rect.width),
      cover_focal_y: clampFocal((100 * (event.clientY - rect.top)) / rect.height),
    });
  }

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h3 className="font-bold">{t('Cover media')}</h3>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            className={option}
            aria-haspopup="dialog"
            onClick={() => picker.open()}
          >
            {t('Choose cover')}
          </button>
          <button
            type="button"
            className={option}
            aria-pressed={draft.cover_photo_id === null}
            onClick={() => {
              if (draft.cover_photo_id !== null) onSelect(null);
            }}
          >
            {t('Automatic cover')}
          </button>
        </div>
        {cover ? (
          <p className="truncate text-sm text-muted" title={cover.filename ?? undefined}>
            {cover.filename}
          </p>
        ) : (
          <p className="text-sm text-muted">{t('Choose a cover to adjust its focus.')}</p>
        )}
        {picker.isOpen && (
          <CoverPicker
            selectedId={draft.cover_photo_id}
            onLoadCoverPhotos={onLoadCoverPhotos}
            onClose={picker.close}
            onSelect={(media) => {
              if (draft.cover_photo_id !== media.photo_id) onSelect(media);
              picker.close();
            }}
          />
        )}
      </section>

      {cover && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-bold">{t('Focal point')}</h3>
            <button
              type="button"
              className={option}
              onClick={() => onChange({ cover_focal_x: 50, cover_focal_y: 50 })}
            >
              {t('Center')}
            </button>
          </div>
          <p className="text-sm text-muted">
            {t('Drag the marker to keep your subject in view as the screen changes.')}
          </p>
          <div className="relative mx-auto w-full" key={cover.photo_id}>
            <img
              src={cover.media_type === 'video' ? cover.thumbnail_url : cover.full_url}
              alt={t('Click or drag to set the focal point')}
              draggable={false}
              className="block h-auto w-full cursor-crosshair touch-none select-none rounded-lg"
              onLoad={({ currentTarget: image }) => {
                // A viewBox-only SVG has no intrinsic width in a shrink-to-fit wrapper.
                image.parentElement!.style.maxWidth = `${(14 * image.naturalWidth) / image.naturalHeight}rem`;
              }}
              onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                setFocus(event);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) setFocus(event);
              }}
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-accent/80 shadow-md ring-1 ring-black/40"
              style={{ left: `${draft.cover_focal_x}%`, top: `${draft.cover_focal_y}%` }}
            />
          </div>
          {axes.map(([key, message]) => {
            const label = t(message);
            return (
              <label key={key} className="block text-sm">
                <span className="flex justify-between gap-2">
                  {label}
                  <span aria-hidden="true" className="tabular-nums text-muted">
                    {draft[key]}%
                  </span>
                </span>
                <input
                  type="range"
                  aria-label={label}
                  min={0}
                  max={100}
                  step={0.1}
                  value={draft[key]}
                  className="block h-11 w-full cursor-pointer accent-accent focus-visible:ring-2 focus-visible:ring-accent"
                  onChange={(event) => onChange({ [key]: event.currentTarget.valueAsNumber })}
                />
              </label>
            );
          })}
        </section>
      )}

      <fieldset>
        <legend className="mb-2 font-bold">{t('Composition')}</legend>
        <div className="grid grid-cols-3 gap-2">
          {DISPLAY_OPTION_CONFIG.map(({ value, label, renderMock }) => (
            <button
              key={value}
              type="button"
              className={`${option} flex flex-col items-center gap-2 py-2 text-xs`}
              aria-pressed={draft.cover_display_option === value}
              onClick={() => onChange({ cover_display_option: value })}
            >
              <div
                aria-hidden="true"
                className="h-12 w-full overflow-hidden rounded-md bg-photo-overlay"
              >
                {renderMock()}
              </div>
              {label}
            </button>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
