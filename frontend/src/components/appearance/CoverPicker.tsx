import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Maximize2, Video, X } from 'lucide-react';
import { usePhotoLightbox } from '../../features/lightbox/usePhotoLightbox';
import { getAccessiblePhotoName } from '../../lib/accessibility';
import type { MediaCover } from '../../types/appearance';
import type { GalleryPhoto } from '../../types/photo';
import { toPublicPhotoSlide } from '../public-gallery/PublicGalleryPresentation';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../ui/AppDialog';
import { COVER_PICKER_PAGE_SIZE, type AppearanceEditorProps } from './constants';
import { t } from '../../i18n';

interface CoverPickerProps extends Pick<AppearanceEditorProps, 'onLoadCoverPhotos'> {
  selectedId: string | null;
  onSelect: (cover: MediaCover) => void;
  onClose: () => void;
}

function toReadyCover(photo: GalleryPhoto): MediaCover | null {
  const fullUrl = photo.media_type === 'video' ? photo.playback_url : photo.url;
  if (photo.status !== 'successful' || !photo.thumbnail_url || !fullUrl) return null;
  return {
    photo_id: photo.id,
    filename: photo.filename,
    media_type: photo.media_type,
    full_url: fullUrl,
    thumbnail_url: photo.thumbnail_url,
    playback_url: photo.playback_url,
    duration_ms: photo.duration_ms,
    width: photo.width,
    height: photo.height,
  };
}

type PageStatus = 'initial' | 'loading' | 'more' | 'done' | 'failed';

export function CoverPicker({
  selectedId,
  onSelect,
  onClose,
  onLoadCoverPhotos,
}: CoverPickerProps) {
  const [covers, setCovers] = useState<MediaCover[]>([]);
  const [status, setStatus] = useState<PageStatus>('initial');
  const coversById = useRef<Map<string, MediaCover> | null>(null);
  const offset = useRef(0);
  const inFlight = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  const fetchPage = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const page = await onLoadCoverPhotos({
        limit: COVER_PICKER_PAGE_SIZE,
        offset: offset.current,
      });
      const byId = (coversById.current ??= new Map<string, MediaCover>());
      for (const photo of page.photos) {
        const cover = toReadyCover(photo);
        if (cover) byId.set(cover.photo_id, cover);
      }
      // Offsets count server rows, including duplicates and media still processing.
      offset.current += page.photos.length;
      setCovers(Array.from(byId.values()));
      setStatus(page.photos.length && offset.current < page.total ? 'more' : 'done');
    } catch {
      setStatus('failed');
    } finally {
      inFlight.current = false;
    }
  }, [onLoadCoverPhotos]);

  useEffect(() => {
    if (status !== 'initial') return;
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchPage();
    });
    return () => { active = false; };
  }, [status, fetchPage]);

  const load = useCallback(() => {
    setStatus('loading');
    return fetchPage();
  }, [fetchPage]);

  const { lightboxOpen, openLightbox, renderLightbox } = usePhotoLightbox({
    onLoadMore: status === 'more' ? load : undefined,
    hasMore: status !== 'done',
    isLoadingMore: status === 'loading',
  });
  const slides = useMemo(
    () => (lightboxOpen ? covers.map((cover) => toPublicPhotoSlide(cover)) : []),
    [covers, lightboxOpen],
  );

  useEffect(() => {
    const target = moreRef.current;
    if (!target || status !== 'more' || lightboxOpen || typeof IntersectionObserver === 'undefined')
      return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void load();
      },
      { root: scrollRef.current, rootMargin: '360px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [status, lightboxOpen, load, covers]);

  return (
    <AppDialog
      open
      onClose={onClose}
      canClose={!lightboxOpen}
      size="5xl"
      panelClassName="flex max-h-[min(92dvh,56rem)] flex-col overflow-hidden rounded-2xl bg-surface text-text shadow-xl"
    >
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-border p-4 sm:px-6">
        <div>
          <AppDialogTitle className="text-xl font-bold">{t('Choose cover')}</AppDialogTitle>
          <AppDialogDescription className="mt-1 text-sm text-muted">
            {t('Only photos and videos ready for viewing are shown.')}
          </AppDialogDescription>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('Close cover picker')}
          className="grid size-11 shrink-0 place-items-center rounded-xl text-muted hover:bg-surface-1 hover:text-text focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X aria-hidden="true" size={20} />
        </button>
      </div>
      <div ref={scrollRef} className="min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
          {covers.map((cover, index) => {
            const name = getAccessiblePhotoName({ filename: cover.filename });
            const selected = cover.photo_id === selectedId;
            return (
              <div key={cover.photo_id} className="relative min-w-0">
                <button
                  type="button"
                  onClick={() => onSelect(cover)}
                  aria-pressed={selected}
                  aria-label={t('Select {name} as cover', { name })}
                  className="block w-full overflow-hidden rounded-xl border border-border bg-surface-1 text-left hover:border-accent focus-visible:ring-2 focus-visible:ring-accent aria-pressed:border-accent aria-pressed:ring-2 aria-pressed:ring-accent"
                >
                  <img
                    src={cover.thumbnail_url}
                    alt=""
                    loading="lazy"
                    className="aspect-[4/3] w-full object-cover"
                  />
                  <span className="flex items-center gap-2 p-2 text-sm font-semibold">
                    {cover.media_type === 'video' && (
                      <Video aria-label={t('Video')} size={16} className="shrink-0" />
                    )}
                    <span className="truncate" title={name}>
                      {name}
                    </span>
                  </span>
                  {selected && (
                    <span className="absolute right-2 top-2 rounded-full bg-accent p-1 text-accent-foreground">
                      <Check aria-hidden="true" size={16} />
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={t('Preview {name} full screen', { name })}
                  onClick={() => openLightbox(index)}
                  className="absolute left-2 top-2 grid size-11 place-items-center rounded-xl bg-photo-overlay text-white focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Maximize2 aria-hidden="true" size={18} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="text-center text-sm">
          {(status === 'initial' || status === 'loading') && (
            <p role="status" className="py-4 text-muted">
              {t('Loading media…')}
            </p>
          )}
          {status === 'done' && !covers.length && (
            <p className="py-4 text-muted">{t('No photos or videos are ready yet.')}</p>
          )}
          {status === 'failed' && (
            <p role="alert" className="pt-4 text-danger">
              {t('Could not load cover media.')}
            </p>
          )}
          {(status === 'more' || status === 'failed') && (
            <button
              type="button"
              ref={moreRef}
              onClick={load}
              className="mt-4 min-h-11 rounded-xl border border-border px-4 font-semibold hover:bg-surface-1 focus-visible:ring-2 focus-visible:ring-accent"
            >
              {status === 'failed' ? t('Retry') : t('Load more')}
            </button>
          )}
        </div>
      </div>
      {lightboxOpen && renderLightbox(slides)}
    </AppDialog>
  );
}
