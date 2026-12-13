import { useEffect, useState } from 'react';
import { Monitor, Smartphone, Tablet, X } from 'lucide-react';
import { changedAppearance } from '../../features/appearance/style';
import { useAppearancePreview } from '../../features/appearance/useAppearancePreview';
import { useModal } from '../../hooks/useModal';
import { handleApiError } from '../../lib/errorHandling';
import type { AppearanceDraft, MediaCover } from '../../types/appearance';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { AppearancePreviewFrame, DEVICES, type Device } from './AppearancePreviewFrame';
import { AppearanceTools } from './AppearanceTools';
import { PreviewPresentation } from './PreviewPresentation';
import type { AppearanceEditorProps } from './constants';

const deviceIcons = { Desktop: Monitor, Tablet, Mobile: Smartphone };
const toggle =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg px-2 text-sm font-semibold text-muted hover:bg-surface-1 aria-pressed:bg-accent/10 aria-pressed:text-accent';
const primary =
  'min-h-11 rounded-xl bg-accent px-4 font-semibold text-accent-foreground disabled:opacity-50';
const initialDevice = (): Device =>
  window.innerWidth >= 1024 ? 'Desktop' : window.innerWidth >= 768 ? 'Tablet' : 'Mobile';

export function AppearanceEditor(props: AppearanceEditorProps) {
  return <Studio key={`${props.scope}:${props.id}`} {...props} />;
}

function Studio({
  scope,
  id,
  name,
  initialDraft,
  galleryCount,
  onClose,
  onLoadCoverPhotos,
  onSaveAppearance,
}: AppearanceEditorProps) {
  const [device, setDevice] = useState(initialDevice);
  const [desktop, setDesktop] = useState(() => window.innerWidth >= 1024);
  const [fit, setFit] = useState(true);
  const [baseline, setBaseline] = useState(initialDraft);
  const [draft, setDraft] = useState(initialDraft);
  const [savedMedia, setSavedMedia] = useState<MediaCover | null>(null);
  const [picked, setPicked] = useState<MediaCover | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const confirmClose = useModal();
  const data = useAppearancePreview(scope, id);
  const { preview } = data;
  const patch = changedAppearance(baseline, draft);
  const dirty = Object.keys(patch).length > 0;
  // A hidden project photo stays saved, but only the public fallback may be rendered.
  const cover = draft.cover_photo_id
    ? (picked ?? savedMedia ?? preview?.cover ?? null)
    : (preview?.automatic_cover ?? null);
  const fallback = preview && draft.cover_photo_id && draft.cover_photo_id !== cover?.photo_id;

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

  function change(values: Partial<AppearanceDraft>) {
    if (saving) return;
    setError('');
    setDraft((current) => ({ ...current, ...values }));
  }

  function select(media: MediaCover | null) {
    const photoId = media?.photo_id ?? null;
    if (saving || draft.cover_photo_id === photoId) return;
    setPicked(media);
    change({ cover_photo_id: photoId, cover_focal_x: 50, cover_focal_y: 50 });
  }

  function discard() {
    setDraft(baseline);
    setPicked(null);
    setError('');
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
      setDraft(result);
      setSavedMedia(result.cover_photo_id === cover?.photo_id ? cover : null);
      setPicked(null);
    } catch (reason) {
      setError(
        handleApiError(reason).statusCode === 404 && patch.cover_photo_id
          ? 'Cover unavailable. Choose another photo or Automatic cover, then save again.'
          : 'Could not save changes. Your edits are still here.',
      );
    } finally {
      setSaving(false);
    }
  }

  const devices = (
    <div role="group" aria-label="Preview device" className="flex gap-1">
      {(Object.keys(DEVICES) as Device[]).map((key) => {
        const Icon = deviceIcons[key];
        return (
          <button
            key={key}
            type="button"
            aria-label={key}
            aria-pressed={device === key}
            onClick={() => setDevice(key)}
            className={toggle}
          >
            <Icon size={18} aria-hidden="true" />
            <span className="hidden sm:inline">{key}</span>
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
      <header className="flex h-16 shrink-0 items-center justify-between gap-2 border-b border-border px-3 lg:grid lg:grid-cols-[1fr_auto_1fr] lg:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className={toggle}
            aria-label="Close"
            disabled={saving}
            onClick={close}
          >
            <X size={20} />
          </button>
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted">{scope}</p>
            <AppDialogTitle className="truncate font-bold">{name}</AppDialogTitle>
          </div>
        </div>
        {desktop && devices}
        <div className="flex shrink-0 items-center justify-end gap-2 text-sm">
          <span aria-live="polite" className="text-muted max-sm:sr-only">
            {saving ? 'Saving…' : error ? 'Not saved' : dirty ? 'Unsaved changes' : 'Saved'}
          </span>
          <button
            type="button"
            disabled={saving || !dirty}
            onClick={discard}
            className="min-h-11 px-2 font-semibold disabled:opacity-50"
          >
            Discard
          </button>
          <button type="button" disabled={saving || !dirty} onClick={save} className={primary}>
            {error ? 'Retry' : 'Save'}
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
          The saved cover isn’t available to visitors. Showing the automatic cover instead.
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col-reverse lg:flex-row">
        <aside
          inert={saving}
          aria-label="Appearance tools"
          className="min-h-0 shrink-0 border-t border-border lg:w-80 lg:border-r lg:border-t-0"
        >
          <AppearanceTools
            {...{ id, name, galleryCount, onLoadCoverPhotos, draft, cover, dirty, desktop }}
            onChange={change}
            onSelect={select}
          />
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-1 px-3 pb-3 lg:px-6 lg:pb-6">
          <div className="flex min-h-14 shrink-0 items-center justify-between gap-1">
            {!desktop && devices}
            <span className="whitespace-nowrap text-xs tabular-nums text-muted">
              {width} × {height}
            </span>
            <div role="group" aria-label="Preview scale" className="flex gap-1">
              <button
                type="button"
                className={toggle}
                aria-pressed={fit}
                onClick={() => setFit(true)}
              >
                Fit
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
            <PreviewPresentation scope={scope} draft={draft} cover={cover} data={data} />
          </AppearancePreviewFrame>
        </div>
      </div>
      <AppDialog
        open={confirmClose.isOpen}
        onClose={confirmClose.close}
        panelClassName="rounded-2xl bg-surface p-6 text-text shadow-xl"
      >
        <AppDialogTitle className="text-xl font-bold">Discard changes?</AppDialogTitle>
        <AppDialogDescription className="mt-2 text-muted">
          Your changes haven’t been saved. Visitors still see the previous design.
        </AppDialogDescription>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={confirmClose.close} className="min-h-11 px-3">
            Keep editing
          </button>
          <button type="button" onClick={onClose} className={primary}>
            Discard changes
          </button>
        </div>
      </AppDialog>
    </AppDialog>
  );
}
