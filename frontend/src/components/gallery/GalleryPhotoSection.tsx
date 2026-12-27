import React from 'react';
import { LoaderCircle, SearchX } from 'lucide-react';
import type { MutableRefObject, RefObject } from 'react';
import { PaginationControls } from '../PaginationControls';
import { EmptyGalleryState } from './EmptyGalleryState';
import { PhotoCard } from './PhotoCard';
import { PhotoSelectionBar } from './PhotoSelectionBar';
import type { PhotoUploaderHandle } from '../PhotoUploader';
import { formatFileSize } from '../../lib/utils';
import type { GalleryPhoto } from '../../types';
import { Skeleton } from '../ui/Skeleton';
import { t, useLocale } from '../../i18n';

interface GalleryPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  isFirstPage: boolean;
  isLastPage: boolean;
  nextPage: () => void;
  previousPage: () => void;
  goToPage: (page: number) => void;
}

interface GalleryPhotoSectionProps {
  pagination: GalleryPagination;
  gridRef: MutableRefObject<HTMLDivElement | null>;
  photoUploaderRef: RefObject<PhotoUploaderHandle | null>;
  state: {
    photoUrls: GalleryPhoto[];
    isLoadingPhotos: boolean;
    isDownloadingZip?: boolean;
    activeSearchTerm?: string;
    uploadError: string | null;
    actionInfo: string | null;
    error: string | null;
    isSelectionMode: boolean;
  };
  selection: {
    areAllOnPageSelected: boolean;
    selectionCount: number;
    selectedSizeBytes: number;
    hasSelection: boolean;
    isPhotoSelected: (photoId: string) => boolean;
    isCoverPhoto: (photoId: string) => boolean;
  };
  actions: {
    onDismissUploadError: () => void;
    onDismissActionInfo: () => void;
    onDismissError: () => void;
    onTogglePhotoSelection: (photoId: string, isShiftKey: boolean) => void;
    onOpenPhoto: (index: number) => void;
    onSetCover: (photoId: string) => void;
    onClearCover: () => void;
    onRenamePhoto: (photoId: string, filename: string) => void;
    onDownloadPhoto: (photoId: string) => void;
    onDeletePhoto: (photoId: string) => void;
    onDownloadSelectedPhotos: () => void;
    onClearSearch: () => void;
    onSelectAllPhotos: () => void;
    onCancelSelection: () => void;
    onDeleteMultiplePhotos: () => void;
    onRotatePhoto?: (photoId: string, direction: -90 | 90 | 'reset' | 'retry') => void;
    onRotateSelected?: (direction: -90 | 90) => void;
  };
  rotation?: {
    rotatableCount: number;
    hasPendingSelected: boolean;
    getPreview: (photo: GalleryPhoto) => string | undefined;
  };
}

const PHOTO_GRID_SKELETON_CARDS = 10;

const GalleryPhotoGridSkeleton = ({ page }: { page: number }) => (
  <div
    className="pt-4"
    data-testid="private-gallery-skeleton-grid"
    role="status"
    aria-live="polite"
    aria-label={t('Loading photos page {page}', { page })}
  >
    <div className="mb-4 flex items-center gap-3 text-muted">
      <LoaderCircle className="h-5 w-5 animate-spin text-accent motion-reduce:animate-none" />
      <span className="text-sm font-bold uppercase tracking-wide">{t('Loading photos')}</span>
      <span className="text-xs font-semibold text-muted/70">{t('Page')} {page}</span>
    </div>
    <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 sm:gap-4">
      {Array.from({ length: PHOTO_GRID_SKELETON_CARDS }).map((_, index) => (
        <div
          key={`photo-skeleton-${page}-${index}`}
          className="overflow-hidden rounded-2xl border border-border/45 bg-surface shadow-xs dark:border-border/35 dark:bg-surface-dark-1"
        >
          <div className="h-64 p-4 sm:h-72 md:h-80">
            <Skeleton className="h-full w-full rounded-xl bg-linear-to-br from-surface-foreground/15 via-surface-foreground/10 to-surface-foreground/15 dark:from-surface/30 dark:via-surface/20 dark:to-surface/30" />
          </div>
          <div className="border-t border-border/40 px-4 py-4 dark:border-border/30">
            <Skeleton className="h-3.5 w-3/4 rounded-full bg-surface-foreground/20 dark:bg-surface/30" />
          </div>
        </div>
      ))}
    </div>
  </div>
);

const GalleryPhotoSectionComponent = ({
  pagination,
  gridRef,
  photoUploaderRef,
  state,
  selection,
  actions,
  rotation,
}: GalleryPhotoSectionProps) => {
  const locale = useLocale();
  // Keep existing content available during refresh/upload/rotation revalidation.
  const shouldShowGridSkeleton = state.isLoadingPhotos && state.photoUrls.length === 0;
  const latestActions = React.useRef(actions);
  React.useLayoutEffect(() => {
    latestActions.current = actions;
  }, [actions]);
  // Page orchestration may create new closures (selection, dialogs, rotation).
  // Cards receive stable event handlers that call the latest committed actions.
  const cardActions = React.useMemo(
    () => ({
      onToggleSelection: (id: string, shift: boolean) =>
        latestActions.current.onTogglePhotoSelection(id, shift),
      onOpenPhoto: (index: number) => latestActions.current.onOpenPhoto(index),
      onSetCover: (id: string) => latestActions.current.onSetCover(id),
      onClearCover: () => latestActions.current.onClearCover(),
      onRenamePhoto: (id: string, name: string) => latestActions.current.onRenamePhoto(id, name),
      onDownloadPhoto: (id: string) => latestActions.current.onDownloadPhoto(id),
      onDeletePhoto: (id: string) => latestActions.current.onDeletePhoto(id),
      onRotatePhoto: (id: string, direction: -90 | 90 | 'reset' | 'retry') =>
        latestActions.current.onRotatePhoto?.(id, direction),
    }),
    [],
  );

  return (
    <section className="px-0 py-0" data-photos-section aria-label={t('Gallery photos')}>
      <div className="mb-4">
        {state.uploadError && (
          <div className="mt-3 text-danger bg-danger/10 dark:bg-danger/20 px-4 py-3 rounded-xl text-sm flex items-center gap-3 shadow-xs">
            {state.uploadError}
            <button
              type="button"
              onClick={actions.onDismissUploadError}
              className="ml-auto text-xs font-bold text-accent-foreground bg-danger/80 hover:bg-danger px-3 py-1.5 rounded-lg shadow-sm hover:shadow-md transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-danger focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
            >
              {t('Dismiss')}
            </button>
          </div>
        )}
        {state.actionInfo && (
          <div className="mt-3 text-amber-900 dark:text-amber-200 bg-amber-100/80 dark:bg-amber-900/40 px-4 py-3 rounded-xl text-sm flex items-center gap-3 shadow-xs border border-amber-200/80 dark:border-amber-700/60">
            {state.actionInfo}
            <button
              type="button"
              onClick={actions.onDismissActionInfo}
              className="ml-auto text-xs font-bold text-amber-900 dark:text-amber-100 bg-amber-200/80 dark:bg-amber-800/70 hover:bg-amber-300 dark:hover:bg-amber-700 px-3 py-1.5 rounded-lg shadow-sm hover:shadow-md transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-amber-500 focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
            >
              {t('Dismiss')}
            </button>
          </div>
        )}
        {state.error && (
          <div className="mt-3 text-danger bg-danger/10 dark:bg-danger/20 px-4 py-3 rounded-xl text-sm flex items-center gap-3 shadow-xs">
            {state.error}
            <button
              type="button"
              onClick={actions.onDismissError}
              className="ml-auto text-xs font-bold text-accent-foreground bg-danger/80 hover:bg-danger px-3 py-1.5 rounded-lg shadow-sm hover:shadow-md transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-danger focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
            >
              {t('Dismiss')}
            </button>
          </div>
        )}
      </div>

      <PhotoSelectionBar
        onRotateSelected={actions.onRotateSelected}
        rotatableCount={rotation?.rotatableCount}
        hasPendingRotations={rotation?.hasPendingSelected}
        isSelectionMode={state.isSelectionMode}
        hasSelection={selection.hasSelection}
        selectionCount={selection.selectionCount}
        selectedSizeLabel={formatFileSize(selection.selectedSizeBytes)}
        isDownloadingZip={state.isDownloadingZip}
        areAllOnPageSelected={selection.areAllOnPageSelected}
        onSelectAll={actions.onSelectAllPhotos}
        onCancel={actions.onCancelSelection}
        onDownloadSelected={actions.onDownloadSelectedPhotos}
        onDeleteMultiple={actions.onDeleteMultiplePhotos}
      />

      {pagination.totalPages > 1 && (
        <nav
          aria-label={t('Photo pagination above grid')}
          className="border-b border-border/35 dark:border-border/25"
        >
          <PaginationControls pagination={pagination} isLoading={state.isLoadingPhotos} />
        </nav>
      )}

      {shouldShowGridSkeleton ? (
        <GalleryPhotoGridSkeleton page={pagination.page} />
      ) : state.photoUrls.length > 0 ? (
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 pt-4 sm:gap-4"
          ref={gridRef}
        >
          {state.photoUrls.map((photo, index) => (
            <PhotoCard
              previewUrl={rotation?.getPreview(photo)}
              onRotatePhoto={actions.onRotatePhoto ? cardActions.onRotatePhoto : undefined}
              // These are fixed positions on a paginated grid. Reuse their DOM
              // while replacing all photo props; image state is URL-scoped.
              key={`photo-slot-${index}`}
              photo={photo}
              locale={locale}
              index={index}
              isSelectionMode={state.isSelectionMode}
              isSelected={selection.isPhotoSelected(photo.id)}
              isCover={selection.isCoverPhoto(photo.id)}
              onToggleSelection={cardActions.onToggleSelection}
              onOpenPhoto={cardActions.onOpenPhoto}
              onSetCover={cardActions.onSetCover}
              onClearCover={cardActions.onClearCover}
              onRenamePhoto={cardActions.onRenamePhoto}
              onDownloadPhoto={cardActions.onDownloadPhoto}
              onDeletePhoto={cardActions.onDeletePhoto}
            />
          ))}
        </div>
      ) : state.activeSearchTerm ? (
        <div className="flex min-h-96 flex-col items-center justify-center rounded-3xl border border-dashed border-border/40 bg-surface-1/50 px-6 py-16 text-center dark:border-border/30 dark:bg-surface-dark-1/50">
          <div className="flex h-16 w-16 items-center justify-center rounded-full border border-border/40 bg-surface text-muted dark:border-border/30 dark:bg-surface-dark-2">
            <SearchX className="h-8 w-8" />
          </div>
          <h3 className="mt-5 text-xl font-bold text-text">{t('No results found')}</h3>
          <p className="mt-2 max-w-md text-sm font-medium text-muted">
            {t('No photos found for "{search}".', { search: state.activeSearchTerm })}
          </p>
          <button
            type="button"
            onClick={actions.onClearSearch}
            className="mt-6 inline-flex h-11 items-center rounded-xl border border-border/50 bg-surface px-5 text-sm font-bold text-text transition-all duration-200 hover:border-accent/40 hover:text-accent hover:-translate-y-0.5 hover:shadow-sm focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:border-border/40 dark:bg-surface-dark-1"
          >
            {t('Clear search')}
          </button>
        </div>
      ) : (
        <div className="pt-4">
          <EmptyGalleryState onUploadClick={() => photoUploaderRef.current?.openFilePicker()} />
        </div>
      )}

      {pagination.totalPages > 1 && (
        <nav
          aria-label={t('Photo pagination below grid')}
          className="mt-6 border-t border-border/35 pt-4 dark:border-border/25"
        >
          <PaginationControls pagination={pagination} isLoading={state.isLoadingPhotos} />
        </nav>
      )}
    </section>
  );
};

export const GalleryPhotoSection = React.memo(GalleryPhotoSectionComponent);
