import { useMemo } from 'react';
import type { useAppearancePreview } from '../../features/appearance/useAppearancePreview';
import { usePhotoLightbox } from '../../features/lightbox/usePhotoLightbox';
import { usePublicGalleryGrid } from '../../features/public-gallery/usePublicGalleryGrid';
import type { AppearanceDraft, AppearanceScope, MediaCover } from '../../types/appearance';
import type { PublicPhoto } from '../../types/sharelink';
import {
  PublicGalleryPresentation,
  toPublicPhotoSlide,
} from '../public-gallery/PublicGalleryPresentation';
import { t } from '../../i18n';

interface PreviewPresentationProps {
  scope: AppearanceScope;
  draft: AppearanceDraft;
  cover: MediaCover | null;
  data: ReturnType<typeof useAppearancePreview>;
}

const EMPTY_PHOTOS: PublicPhoto[] = [];

export function PreviewPresentation({ scope, draft, cover, data }: PreviewPresentationProps) {
  const { preview, loading, failed, hasMore, load, setGalleryId, observerTargetRef } = data;
  const photos = preview?.photos ?? EMPTY_PHOTOS;
  const grid = usePublicGalleryGrid({ photos, spacing: draft.public_photo_spacing });
  const { lightboxOpen, openLightbox, renderLightbox } = usePhotoLightbox({
    photoCardSelector: '.pg-card',
    gridRef: grid.gridRef,
    onLoadMore: failed ? undefined : load,
    hasMore,
    isLoadingMore: loading,
    showPositionIndicator: true,
  });
  const slides = useMemo(
    () => (lightboxOpen ? photos.map((photo) => toPublicPhotoSlide(photo)) : []),
    [lightboxOpen, photos],
  );
  const galleries = preview?.galleries;
  const projectTotal = useMemo(
    () => galleries?.reduce((total, gallery) => total + gallery.photo_count, 0),
    [galleries],
  );
  const error = failed ? (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-3 py-6 text-sm">
      <span>{preview ? t('Could not load more photos.') : t('Could not load gallery preview.')}</span>
      <button
        type="button"
        className="min-h-11 rounded-xl border border-border px-4 font-semibold text-accent hover:bg-accent/10 focus-visible:ring-[3px] focus-visible:ring-accent"
        onClick={() => void load()}
      >
        {t('Retry')}
      </button>
    </div>
  ) : null;

  if (!preview) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface p-4 text-text">
        {error ?? <p role="status">{t('Loading gallery preview…')}</p>}
      </div>
    );
  }

  return (
    <PublicGalleryPresentation
      hero={{
        title: preview.title,
        date: preview.date,
        photographer: preview.photographer,
        cover,
        appearance: {
          cover_display_option: draft.cover_display_option,
          cover_focal_x: draft.cover_focal_x,
          cover_focal_y: draft.cover_focal_y,
          title_font: draft.title_font,
          title_position: draft.title_position,
          photo_spacing: draft.public_photo_spacing,
          color_scheme: draft.public_color_scheme,
        },
      }}
      project={
        scope === 'project'
          ? {
              project_name: preview.title,
              photographer: preview.photographer,
              galleries: preview.galleries,
              total_listed_galleries: preview.galleries.length,
              total_listed_photos: projectTotal,
              onSelectGallery: setGalleryId,
            }
          : null
      }
      activeGalleryId={preview.active_gallery_id}
      grid={grid}
      photos={photos}
      totalPhotos={preview.total_photos}
      observerTargetRef={observerTargetRef}
      isLoadingMore={loading}
      hasMore={hasMore}
      onOpenPhoto={openLightbox}
      afterPhotos={error}
    >
      {lightboxOpen && renderLightbox(slides, preview.total_photos)}
    </PublicGalleryPresentation>
  );
}
