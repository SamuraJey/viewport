import { useEffect, useRef, useState } from 'react';
import { Columns2, Monitor, Redo2, RotateCcw, Smartphone, Tablet, Undo2, X } from 'lucide-react';
import { changedAppearance } from '../../features/appearance/style';
import { useAppearancePreview } from '../../features/appearance/useAppearancePreview';
import { useModal } from '../../hooks/useModal';
import { handleApiError } from '../../lib/errorHandling';
import type { AppearanceDraft, MediaCover } from '../../types/appearance';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { AppearancePreviewFrame, DEVICES, type Device } from './AppearancePreviewFrame';
import { AppearanceTools, type Section } from './AppearanceTools';
import { PreviewPresentation } from './PreviewPresentation';
import type { AppearanceEditorProps } from './constants';
import { t } from '../../i18n';

const deviceIcons = { Desktop: Monitor, Tablet, Mobile: Smartphone };
const deviceLabels: Record<Device, string> = {
  Desktop: t('Desktop'),
  Tablet: t('Tablet'),
  Mobile: t('Mobile'),
};
const toggle =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg px-2 text-sm font-semibold text-muted enabled:hover:bg-surface-1 aria-pressed:bg-surface aria-pressed:text-text aria-pressed:shadow-sm disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent';
const primary =
  'min-h-11 rounded-xl bg-accent px-4 font-semibold text-accent-foreground disabled:opacity-50';
const initialDevice = (): Device =>
  window.innerWidth >= 1024 ? 'Desktop' : window.innerWidth >= 768 ? 'Tablet' : 'Mobile';

interface Edit {
  draft: AppearanceDraft;
  picked: MediaCover | null;
}

export function AppearanceEditor(props: AppearanceEditorProps) {
  return <Studio key={`${props.scope}:${props.id}`} {...props} />;
}

function Studio({
  scope,
  id,
  name,
  initialDraft,
  galleryIds,
  onClose,
  onLoadCoverPhotos,
  onSaveAppearance,
}: AppearanceEditorProps) {
  const [device, setDevice] = useState(initialDevice);
  const [desktop, setDesktop] = useState(() => window.innerWidth >= 1024);
  const [fit, setFit] = useState(true);
  const [baseline, setBaseline] = useState(initialDraft);
  const [{ past, edit, future }, setHistory] = useState<{
    past: Edit[];
    edit: Edit;
    future: Edit[];
  }>({ past: [], edit: { draft: initialDraft, picked: null }, future: [] });
  const { draft, picked } = edit;
  const [savedMedia, setSavedMedia] = useState<MediaCover | null>(null);
  const [comparing, setComparing] = useState(false);
  const [section, setSection] = useState<Section>('Design');
  const gesture = useRef<'start' | 'recorded' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const confirmClose = useModal();
  const data = useAppearancePreview(scope, id);
  const { preview } = data;
  const patch = changedAppearance(baseline, draft);
  const dirty = Object.keys(patch).length > 0;
  // A hidden project photo stays saved, but only the public fallback may be rendered.
  const automatic = preview?.automatic_cover ?? null;
  const savedCover = baseline.cover_photo_id
    ? (data.refreshing ? savedMedia : null) ?? preview?.cover ?? automatic
    : automatic;
  const cover = draft.cover_photo_id ? (picked ?? savedCover) : automatic;
  const previewDraft = comparing ? baseline : draft;
  const previewCover = comparing ? savedCover : cover;
  const fallback =
    preview && previewDraft.cover_photo_id && previewDraft.cover_photo_id !== previewCover?.photo_id;

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(min-width: 1024px)');
    const resize = () => setDesktop(query.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const { frame } = data;
  const ready = !!preview;
  useEffect(() => {
    if (!frame?.scrollingElement || !ready) return;
    const target = section === 'Gallery' ? frame.getElementById('gallery-content') : null;
    const view = frame.defaultView;
    if (!view) return;
    view.scrollTo({
      top: target ? view.scrollY + target.getBoundingClientRect().top : 0,
      behavior: 'instant',
    });
  }, [frame, ready, section]);

  function show(next: Edit, previous: Edit[], following: Edit[]) {
    setComparing(false);
    setError('');
    setHistory({ edit: next, past: previous, future: following });
  }

  function change(values: Partial<AppearanceDraft>, media = picked) {
    if (saving) return;
    const keys = Object.keys(values) as (keyof AppearanceDraft)[];
    if (keys.every((key) => values[key] === draft[key])) return;
    const next = { ...draft, ...values };
    // Keep a single snapshot for the whole pointer gesture, not one per pixel.
    const previous = gesture.current === 'recorded' ? past : past.slice(-49).concat(edit);
    if (gesture.current === 'start') gesture.current = 'recorded';
    show({ draft: next, picked: media }, previous, future.length ? [] : future);
  }

  function undo() {
    const previous = past.at(-1);
    if (previous) show(previous, past.slice(0, -1), [...future, edit]);
  }

  function redo() {
    const next = future.at(-1);
    if (next) show(next, [...past, edit], future.slice(0, -1));
  }

  function select(media: MediaCover | null) {
    const photoId = media?.photo_id ?? null;
    if (saving || draft.cover_photo_id === photoId) return;
    change({ cover_photo_id: photoId, cover_focal_x: 50, cover_focal_y: 50 }, media);
  }

  function discard() {
    change(baseline, null);
  }

  function close() {
    if (saving) return;
    if (dirty) confirmClose.open();
    else onClose();
  }

  async function save() {
    if (!dirty || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await onSaveAppearance(patch);
      setBaseline(result);
      show({ draft: result, picked: null }, [], []);
      setSavedMedia(result.cover_photo_id === cover?.photo_id ? cover : null);
      data.refresh();
    } catch (reason) {
      setError(
        handleApiError(reason).statusCode === 404 && patch.cover_photo_id
          ? t('Cover unavailable. Choose another photo or Automatic cover, then save again.')
          : t('Could not save changes. Your edits are still here.'),
      );
    } finally {
      setSaving(false);
    }
  }

  const devices = (
    <div role="group" aria-label={t('Preview device')} className="flex rounded-xl bg-surface-1 p-0.5">
      {(Object.keys(DEVICES) as Device[]).map((key) => {
        const Icon = deviceIcons[key];
        return (
          <button
            key={key}
            type="button"
            aria-label={deviceLabels[key]}
            title={deviceLabels[key]}
            aria-pressed={device === key}
            onClick={() => setDevice(key)}
            className={toggle}
          >
            <Icon size={18} aria-hidden="true" />
            <span className="hidden sm:inline">{deviceLabels[key]}</span>
          </button>
        );
      })}
    </div>
  );
  const { width, height } = DEVICES[device];
  return (
    <AppDialog
      open
      onClose={close}
      canClose={!saving}
      containerClassName="h-dvh p-0!"
      panelProps={{ className: 'h-full max-w-none' }}
      panelClassName="flex h-full flex-col overflow-hidden bg-surface text-text"
    >
      <header className="flex h-16 shrink-0 items-center justify-between gap-1 border-b border-border px-1 sm:px-4 lg:grid lg:grid-cols-[1fr_auto_1fr]">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className={toggle}
            aria-label={t('Close')}
            disabled={saving}
            onClick={close}
          >
            <X size={20} />
          </button>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold uppercase tracking-wider text-muted">
              <span className="hidden sm:inline">{t('Appearance Studio ·')} </span>
              {scope}
            </p>
            <AppDialogTitle className="truncate font-bold">{name}</AppDialogTitle>
          </div>
        </div>
        {desktop && devices}
        <div className="flex shrink-0 items-center justify-end text-sm">
          <span aria-live="polite" className="mr-3 text-muted max-xl:sr-only">
            {saving ? t('Saving…') : error ? t('Not saved') : dirty ? t('Unsaved changes') : t('Saved')}
          </span>
          <button
            type="button"
            aria-label={t('Undo')}
            title={t('Undo')}
            className={toggle}
            disabled={saving || !past.length}
            onClick={undo}
          >
            <Undo2 size={18} />
          </button>
          <button
            type="button"
            aria-label={t('Redo')}
            title={t('Redo')}
            className={toggle}
            disabled={saving || !future.length}
            onClick={redo}
          >
            <Redo2 size={18} />
          </button>
          <button
            type="button"
            disabled={saving || !dirty}
            onClick={discard}
            aria-label={t('Discard')}
            title={t('Restore saved design')}
            className={`${toggle} mr-1 sm:mx-2`}
          >
            <RotateCcw className="sm:hidden" size={18} />
            <span className="hidden sm:inline">{t('Discard')}</span>
          </button>
          <button
            type="button"
            aria-label={error ? t('Retry') : t('Save')}
            disabled={saving || !dirty || comparing}
            onClick={save}
            className={primary}
          >
            {saving ? t('Saving…') : error ? t('Retry') : t('Save')}
          </button>
        </div>
      </header>
      {error && (
        <p role="alert" className="border-b border-border px-4 py-2 text-sm text-danger">
          {error}
        </p>
      )}
      {fallback && (
        <p role="status" className="border-b border-border px-4 py-2 text-sm">
          {t('The saved cover isn’t available to visitors. Showing the automatic cover instead.')}
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col-reverse lg:flex-row">
        <aside
          inert={saving}
          aria-label={t('Appearance tools')}
          onPointerDownCapture={() => {
            gesture.current = 'start';
          }}
          onPointerUpCapture={() => {
            gesture.current = null;
          }}
          onPointerCancelCapture={() => {
            gesture.current = null;
          }}
          className="min-h-0 shrink-0 border-t border-border lg:w-80 lg:border-r lg:border-t-0 xl:w-88"
        >
          <AppearanceTools
            {...{ id, name, galleryIds, onLoadCoverPhotos, draft, cover, dirty, desktop }}
            savedStyle={baseline}
            section={section}
            onSectionChange={setSection}
            onChange={change}
            onSelect={select}
          />
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-1 px-2 pb-2 lg:px-6 lg:pb-6">
          <div className="flex min-h-14 shrink-0 items-center justify-between gap-1">
            {!desktop && devices}
            <span className="hidden whitespace-nowrap text-xs tabular-nums text-muted md:inline">
              {width} × {height}
            </span>
            <button
              type="button"
              className={`${toggle} ${comparing ? 'ring-2 ring-accent' : ''}`}
              aria-label={t('Compare with saved')}
              title={t('Compare with saved')}
              aria-pressed={comparing}
              disabled={!dirty || saving}
              onClick={() => setComparing(!comparing)}
            >
              <Columns2 size={17} className="max-sm:hidden" />
              <span className="max-sm:text-xs">{comparing ? t('Saved') : t('Compare')}</span>
            </button>
            <div role="group" aria-label={t('Preview scale')} className="flex gap-1">
              <button
                type="button"
                className={toggle}
                aria-pressed={fit}
                onClick={() => setFit(true)}
              >
                {t('Fit')}
              </button>
              <button
                type="button"
                className={toggle}
                aria-pressed={!fit}
                onClick={() => setFit(false)}
              >
                100%
              </button>
            </div>
          </div>
          <AppearancePreviewFrame
            device={device}
            fit={fit}
            onDocument={data.setFrame}
            onEscape={close}
          >
            <PreviewPresentation
              scope={scope}
              draft={previewDraft}
              cover={previewCover}
              data={data}
            />
          </AppearancePreviewFrame>
        </div>
      </div>
      <AppDialog
        open={confirmClose.isOpen}
        onClose={confirmClose.close}
        panelClassName="rounded-2xl bg-surface p-6 text-text shadow-xl"
      >
        <AppDialogTitle className="text-xl font-bold">{t('Discard changes?')}</AppDialogTitle>
        <AppDialogDescription className="mt-2 text-muted">
          {t('Your changes haven’t been saved. Visitors still see the previous design.')}
        </AppDialogDescription>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={confirmClose.close} className="min-h-11 px-3">
            {t('Keep editing')}
          </button>
          <button type="button" onClick={onClose} className={primary}>
            {t('Discard changes')}
          </button>
        </div>
      </AppDialog>
    </AppDialog>
  );
}
