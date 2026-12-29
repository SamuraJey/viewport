import { t } from '../../i18n';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Link } from 'react-router';
import { Download as DownloadIcon } from 'lucide-react';
import type { PhotoSlide } from '../../features/lightbox/usePhotoLightbox';
import { getPublicGalleryThemeClassName } from '../../features/public-gallery/galleryAppearance';
import type { PublicGalleryGrid } from '../../features/public-gallery/usePublicGalleryGrid';
import { getAccessiblePhotoName } from '../../lib/accessibility';
import type { PublicPhoto, PublicProjectGallery, SharedProjectShare } from '../../types/sharelink';
import { PublicGalleryHero } from './PublicGalleryHero';
import { PublicGalleryPhotoSection } from './PublicGalleryPhotoSection';

export const toPublicPhotoSlide = (photo: PublicPhoto): PhotoSlide => ({
  src: photo.full_url,
  thumbnailSrc: photo.thumbnail_url,
  alt: getAccessiblePhotoName({ displayName: photo.filename, filename: photo.filename }),
  media_type: photo.media_type,
  playback_url: photo.playback_url ?? undefined,
  duration_ms: photo.duration_ms ?? undefined,
  download: false,
  downloadFilename: photo.filename || `photo-${photo.photo_id}.jpg`,
});

type ProjectNavigation = Pick<
  SharedProjectShare,
  'project_name' | 'photographer' | 'total_listed_galleries' | 'total_listed_photos'
> &
  (
    | { galleries: PublicProjectGallery[]; onSelectGallery?: never }
    | {
        galleries: Pick<PublicProjectGallery, 'gallery_id' | 'gallery_name'>[];
        onSelectGallery: (galleryId: string) => void;
      }
  );

type PhotoSectionProps = ComponentProps<typeof PublicGalleryPhotoSection>;
interface PublicGalleryPresentationProps extends Pick<
  PhotoSectionProps,
  | 'photos'
  | 'totalPhotos'
  | 'observerTargetRef'
  | 'isLoading'
  | 'showEmptyState'
  | 'isLoadingMore'
  | 'hasMore'
  | 'onOpenPhoto'
  | 'selection'
> {
  hero: ComponentProps<typeof PublicGalleryHero>;
  heroBoundaryRef?: Ref<HTMLDivElement>;
  project?: ProjectNavigation | null;
  activeGalleryId?: string | null;
  grid: PublicGalleryGrid;
  isFavoritesView?: boolean;
  showStickySelectionBar?: boolean;
  onDownloadAll?: () => void;
  onDownloadGallery?: () => void;
  controls?: ReactNode;
  selectionInfo?: ReactNode;
  selectionActions?: ReactNode;
  favorites?: ReactNode;
  afterPhotos?: ReactNode;
  footerLink?: ReactNode;
  children?: ReactNode;
}

export function PublicGalleryPresentation({
  hero,
  heroBoundaryRef,
  project,
  activeGalleryId,
  grid,
  photos,
  totalPhotos,
  observerTargetRef,
  isLoading,
  showEmptyState,
  isLoadingMore,
  hasMore,
  onOpenPhoto,
  selection,
  isFavoritesView,
  showStickySelectionBar,
  onDownloadAll,
  onDownloadGallery,
  controls,
  selectionInfo,
  selectionActions,
  favorites,
  afterPhotos,
  footerLink,
  children,
}: PublicGalleryPresentationProps) {
  const theme = getPublicGalleryThemeClassName(hero.appearance);
  const currentGalleryId = activeGalleryId ?? project?.galleries[0]?.gallery_id;
  const tabClassName = (id: string) =>
    `rounded-xl border px-4 py-2 text-sm font-semibold transition-colors ${
      id === currentGalleryId
        ? 'border-accent/50 bg-accent/10 text-accent'
        : 'border-border/40 bg-surface text-text hover:border-accent/30'
    }`;

  return (
    <div className={`pg-public-page ${theme} min-h-screen bg-surface text-text`}>
      {controls}
      <div ref={heroBoundaryRef} data-testid="public-gallery-hero-boundary">
        <PublicGalleryHero {...hero} />
      </div>

      <main
        id="main-content"
        tabIndex={-1}
        className={`w-full px-4 pt-8 sm:px-6 sm:pt-10 lg:px-10 ${
          showStickySelectionBar ? 'pb-52 sm:pb-36' : 'pb-16'
        }`}
      >
        {project ? (
          <section className="mb-6 space-y-4 border-b border-border/40 pb-5">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0 wrap-anywhere">
                <p className="text-xs font-semibold uppercase tracking-[0.24em] text-muted">
                  {t('Project')}
                </p>
                <h2 className="mt-1 text-lg font-semibold text-text">
                  {project.project_name || t('Public Project')}
                </h2>
                <p className="mt-1 text-sm text-muted">
                  {project.photographer || t('Photographer')} · {(project.total_listed_galleries || 0) === 1
                    ? t('{count} gallery', { count: project.total_listed_galleries || 0 })
                    : t('{count} galleries', { count: project.total_listed_galleries || 0 })} · {(project.total_listed_photos || 0) === 1
                    ? t('{count} photo', { count: project.total_listed_photos || 0 })
                    : t('{count} photos', { count: project.total_listed_photos || 0 })}
                </p>
              </div>
              {!isFavoritesView ? (
                <div className="flex flex-wrap items-start gap-2">
                  {activeGalleryId ? (
                    <button
                      type="button"
                      onClick={onDownloadGallery}
                      disabled={!onDownloadGallery}
                      className="inline-flex items-center gap-2 rounded-xl border border-accent/30 bg-accent/10 px-4 py-2.5 text-sm font-semibold text-accent hover:bg-accent/15"
                    >
                      <DownloadIcon className="h-4 w-4" />
                      {t('Download gallery')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={onDownloadAll}
                    disabled={!onDownloadAll}
                    className="inline-flex items-center gap-2 rounded-xl border border-border/50 bg-surface px-4 py-2.5 text-sm font-semibold text-text hover:border-accent/40"
                  >
                    <DownloadIcon className="h-4 w-4" />
                    {t('Download project')}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="mt-4 overflow-x-auto pb-1">
              <div className="flex min-w-max gap-2">
                {project.onSelectGallery
                  ? project.galleries.map(({ gallery_id, gallery_name }) => (
                      <button
                        key={gallery_id}
                        type="button"
                        aria-pressed={gallery_id === currentGalleryId}
                        onClick={() => {
                          if (gallery_id !== currentGalleryId) project.onSelectGallery(gallery_id);
                        }}
                        className={tabClassName(gallery_id)}
                      >
                        {gallery_name}
                      </button>
                    ))
                  : project.galleries.map(({ gallery_id, gallery_name, route_path }) => (
                      <Link
                        key={gallery_id}
                        to={route_path}
                        preventScrollReset
                        className={tabClassName(gallery_id)}
                      >
                        {gallery_name}
                      </Link>
                    ))}
              </div>
            </div>
          </section>
        ) : null}

        {/* Reserve the action row while optional share controls load and in the studio. */}
        <div className="mb-4 flex min-h-11 flex-wrap items-start justify-between gap-3">
          <div className="flex flex-wrap items-start gap-2">{selectionInfo}</div>
          <div className="flex flex-wrap items-start justify-end gap-2">
            {!isFavoritesView && photos.length > 0 && !project ? (
              <button
                type="button"
                onClick={onDownloadAll}
                disabled={!onDownloadAll}
                className="inline-flex items-center gap-2 rounded-xl border border-border/50 bg-surface px-4 py-2.5 text-sm font-semibold text-text hover:border-accent/40"
              >
                <DownloadIcon className="h-4 w-4" />
                {t('Download All Photos')}
              </button>
            ) : null}
            {selectionActions}
          </div>
        </div>

        {favorites}
        <PublicGalleryPhotoSection
          photos={photos}
          totalPhotos={totalPhotos}
          displayedPhotos={photos.length}
          sectionTitle={isFavoritesView ? t('Selected Photos') : undefined}
          emptyTitle={isFavoritesView ? t('No photos selected yet') : undefined}
          emptyDescription={
            isFavoritesView
              ? t('Use the corner heart on any gallery photo to add it to this shortlist.')
              : undefined
          }
          gridClassNames={grid.gridClassNames}
          gridLayout={grid.gridLayout}
          gridDensity={grid.gridDensity}
          gridRef={grid.setGridRef}
          getAspectRatioHint={grid.getAspectRatioHint}
          getItemStyle={grid.getItemStyle}
          observerTargetRef={observerTargetRef}
          isLoading={isLoading}
          showEmptyState={showEmptyState}
          isLoadingMore={isLoadingMore}
          hasMore={hasMore}
          onLayoutChange={grid.setLayoutMode}
          onDensityChange={grid.setGridMode}
          onOpenPhoto={onOpenPhoto}
          touchHandlers={grid.touchHandlers}
          selection={selection}
        />
        {afterPhotos}
        <div className="mt-16 flex flex-wrap items-center justify-center gap-3 text-center text-sm font-medium text-muted">
          <p>{t('Powered by Viewport - Your Photo Gallery Solution')}</p>
          {footerLink}
        </div>
      </main>
      {children}
    </div>
  );
}
