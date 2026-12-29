import { locale, t } from '../../i18n';
import type {
  CSSProperties,
  KeyboardEvent,
  MutableRefObject,
  RefCallback,
  ReactNode,
  TouchEventHandler,
} from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  CircleAlert,
  CircleCheckBig,
  Heart,
  ImageOff,
  LoaderCircle,
  MessageSquare,
  Play,
  X,
} from 'lucide-react';
import type { PublicGridDensity, PublicGridLayout } from '../../features/public-gallery/publicPhotoGridLayout';
import { getAccessiblePhotoName } from '../../lib/accessibility';
import { formatDuration } from '../../lib/utils';
import type { PublicPhoto, SelectionSession } from '../../types';
import { LazyImage } from '../LazyImage';
import { AppBadge } from '../ui/AppBadge';
import { AppPopover } from '../ui/AppPopover';
import { PublicGalleryGridControls } from './PublicGalleryGridControls';

interface PublicGalleryPhotoSectionProps {
  photos: PublicPhoto[];
  totalPhotos: number;
  displayedPhotos: number;
  sectionTitle?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  gridClassNames: string;
  gridLayout: PublicGridLayout;
  gridDensity: PublicGridDensity;
  gridRef: RefCallback<HTMLDivElement>;
  getAspectRatioHint: (photo: PublicPhoto) => number;
  getItemStyle: (photo: PublicPhoto) => CSSProperties;
  observerTargetRef: MutableRefObject<HTMLDivElement | null>;
  isLoading?: boolean;
  showEmptyState?: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  onLayoutChange: (layout: PublicGridLayout) => void;
  onDensityChange: (density: PublicGridDensity) => void;
  onOpenPhoto: (index: number) => void;
  touchHandlers: {
    onTouchStart: TouchEventHandler<HTMLDivElement>;
    onTouchMove: TouchEventHandler<HTMLDivElement>;
    onTouchEnd: TouchEventHandler<HTMLDivElement>;
    onTouchCancel: TouchEventHandler<HTMLDivElement>;
  };
  selection?: {
    enabled: boolean;
    selectedIds: Set<string>;
    canMutate: boolean;
    allowPhotoComments: boolean;
    session: SelectionSession | null;
    commentsByPhotoId: Record<string, string | null>;
    onTogglePhoto: (photoId: string) => void;
    onUpdatePhotoComment: (photoId: string, comment: string) => void | Promise<void>;
  };
  showGridControls?: boolean;
}
type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

interface PhotoCommentPanelProps {
  photoId: string;
  accessiblePhotoName: string;
  photoComment: string;
  hasComment: boolean;
  disabled: boolean;
  onClose: () => void;
  onUpdatePhotoComment?: (photoId: string, comment: string) => void | Promise<void>;
}

const PhotoCommentPanel = ({
  photoId,
  accessiblePhotoName,
  photoComment,
  hasComment,
  disabled,
  onClose,
  onUpdatePhotoComment,
}: PhotoCommentPanelProps) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(photoComment);
  const savedDraftRef = useRef(photoComment);
  const disabledRef = useRef(disabled);
  const updateCommentRef = useRef(onUpdatePhotoComment);
  const textareaId = useId();
  const statusId = useId();
  const [draft, setDraft] = useState(photoComment);
  const [lastSavedDraft, setLastSavedDraft] = useState(photoComment);
  const [saveState, setSaveState] = useState<SaveState>('idle');

  useEffect(() => {
    if (disabled) {
      return;
    }

    textareaRef.current?.focus({ preventScroll: true });
  }, [disabled]);

  const [lastDraftKey, setLastDraftKey] = useState<string | null>(null);
  const draftKey = `${photoId}|${photoComment}`;
  if (lastDraftKey !== draftKey) {
    setLastDraftKey(draftKey);
    setDraft(photoComment);
    setLastSavedDraft(photoComment);
    setSaveState('idle');
  }

  useEffect(() => {
    draftRef.current = photoComment;
    savedDraftRef.current = photoComment;
  }, [photoId, photoComment]);

  useEffect(() => {
    disabledRef.current = disabled;
    updateCommentRef.current = onUpdatePhotoComment;
  }, [disabled, onUpdatePhotoComment]);

  useEffect(
    () => () => {
      if (disabledRef.current || draftRef.current === savedDraftRef.current) {
        return;
      }

      const updateComment = updateCommentRef.current;
      if (!updateComment) {
        return;
      }

      void Promise.resolve(updateComment(photoId, draftRef.current)).catch(() => undefined);
    },
    [photoId],
  );

  const hasUnsavedChanges = draft !== lastSavedDraft;
  const isSaving = saveState === 'saving';
  const isSaveDisabled = disabled || isSaving || !onUpdatePhotoComment || !hasUnsavedChanges;
  const statusText = (() => {
    if (disabled) return t('Selection is read-only');
    if (saveState === 'saving') return t('Saving note...');
    if (saveState === 'error') return t('Could not save. Please try again.');
    if (hasUnsavedChanges) return t('Unsaved changes');
    if (saveState === 'saved') return t('Saved');
    return hasComment ? t('Saved note') : t('No note saved yet');
  })();
  const statusTone: 'danger' | 'accent' | 'warning' | 'success' = (() => {
    if (saveState === 'error') return 'danger';
    if (saveState === 'saving') return 'accent';
    if (hasUnsavedChanges) return 'warning';
    return 'success';
  })();
  const statusIcon: ReactNode = (() => {
    if (saveState === 'error') return <CircleAlert className="h-3.5 w-3.5" />;
    if (saveState === 'saving') return <LoaderCircle className="h-3.5 w-3.5 animate-spin" />;
    return <CircleCheckBig className="h-3.5 w-3.5" />;
  })();

  const handleSave = useCallback(
    async ({ closeAfterSave = false }: { closeAfterSave?: boolean } = {}) => {
      if (disabled) {
        onClose();
        return;
      }

      if (!hasUnsavedChanges) {
        if (closeAfterSave) onClose();
        return;
      }

      if (!onUpdatePhotoComment) {
        return;
      }

      setSaveState('saving');
      try {
        await onUpdatePhotoComment(photoId, draft);
        savedDraftRef.current = draft;
        setLastSavedDraft(draft);
        setSaveState('saved');
        if (closeAfterSave) {
          onClose();
        }
      } catch {
        setSaveState('error');
      }
    },
    [disabled, draft, hasUnsavedChanges, onClose, onUpdatePhotoComment, photoId],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSave({ closeAfterSave: true });
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-muted">{t('Photo note')}</p>
          <p className="mt-1 text-xs text-muted">
            {hasComment
              ? t('Refine the note for the photographer.')
              : t('Add context for the photographer.')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            void handleSave({ closeAfterSave: true });
          }}
          disabled={isSaving}
          className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/50 bg-surface text-muted transition-colors hover:border-accent/40 hover:text-text focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent disabled:cursor-wait disabled:opacity-60"
          aria-label={hasUnsavedChanges ? t('Save note and close') : t('Close note editor')}
          title={hasUnsavedChanges ? t('Save note and close') : t('Close')}
        >
          {isSaving ? (
            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <X className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
      <label htmlFor={textareaId} className="sr-only">
        {t('Comment for {name}', { name: accessiblePhotoName })}
      </label>
      <textarea
        id={textareaId}
        ref={textareaRef}
        value={draft}
        placeholder={t('Comment for this photo')}
        disabled={disabled}
        aria-describedby={statusId}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          const nextDraft = event.currentTarget.value;
          draftRef.current = nextDraft;
          setDraft(nextDraft);
          setSaveState('dirty');
        }}
        onKeyDown={handleKeyDown}
        className="min-h-32 w-full resize-none rounded-xl border border-border/50 bg-surface px-3 py-2 text-sm text-text outline-none transition-colors placeholder:text-muted/70 focus:border-accent/60 focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-70"
      />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <span id={statusId} aria-live="polite" className="contents">
          <AppBadge tone={statusTone} variant="subtle" size="sm" icon={statusIcon}>
            {statusText}
          </AppBadge>
        </span>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              void handleSave();
            }}
            disabled={isSaveDisabled}
            className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-border/50 bg-surface px-3 py-2 text-xs font-semibold text-text transition-colors hover:border-accent/40 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-55"
          >
            {t('Save')}
          </button>
          <button
            type="button"
            onClick={() => {
              void handleSave({ closeAfterSave: true });
            }}
            disabled={isSaving}
            className="inline-flex cursor-pointer items-center justify-center rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent/90 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface disabled:cursor-wait disabled:opacity-70"
          >
            {hasUnsavedChanges ? t('Save & close') : t('Done')}
          </button>
        </div>
      </div>
      <p className="text-[11px] text-muted">{t('Tip: press Ctrl/⌘ + Enter to save and close.')}</p>
    </div>
  );
};

export const PublicGalleryPhotoSection = ({
  photos,
  totalPhotos,
  displayedPhotos,
  sectionTitle = t('Photos'),
  emptyTitle = t('No photos in this gallery'),
  emptyDescription = t('This gallery appears to be empty. Check back later for updates.'),
  gridClassNames,
  gridLayout,
  gridDensity,
  gridRef,
  getAspectRatioHint,
  getItemStyle,
  observerTargetRef,
  isLoading = false,
  isLoadingMore,
  hasMore,
  onLayoutChange,
  onDensityChange,
  onOpenPhoto,
  touchHandlers,
  selection,
  showGridControls = true,
  showEmptyState = true,
}: PublicGalleryPhotoSectionProps) => {
  const hasSelectionEnabled = selection?.enabled ?? false;
  const photoCountLabel =
    isLoading && photos.length > 0
      ? `(${displayedPhotos.toLocaleString(locale)})`
      : displayedPhotos === totalPhotos
        ? `(${displayedPhotos.toLocaleString(locale)})`
        : `(${displayedPhotos.toLocaleString(locale)} / ${totalPhotos.toLocaleString(locale)})`;

  return (
    <section
      id="gallery-content"
      tabIndex={-1}
      className="space-y-6 pt-1 sm:space-y-8"
      {...touchHandlers}
      style={{ touchAction: 'pan-y' }}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-4 sm:items-center">
        <h2 className="flex min-w-0 items-center gap-2 wrap-anywhere text-2xl font-bold text-text sm:text-3xl">
          {sectionTitle} <span className="text-lg font-medium text-muted">{photoCountLabel}</span>
        </h2>
        {showGridControls && (
          <PublicGalleryGridControls
            gridLayout={gridLayout}
            gridDensity={gridDensity}
            onLayoutChange={onLayoutChange}
            onDensityChange={onDensityChange}
          />
        )}
      </div>

      {isLoading && photos.length === 0 ? (
        <div className="flex min-h-80 items-center justify-center rounded-3xl border border-border/40 bg-surface-1/25 text-sm font-medium text-muted">
          <LoaderCircle className="mr-3 h-6 w-6 animate-spin text-accent" />
          {t('Loading gallery photos...')}
        </div>
      ) : photos.length > 0 ? (
        <>
          <div className="relative isolate">
            <div
              role={isLoading ? 'status' : undefined}
              aria-live={isLoading ? 'polite' : undefined}
              aria-label={isLoading ? t('Loading next gallery photos') : undefined}
              aria-hidden={isLoading ? undefined : true}
              className={`pointer-events-none absolute top-3 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-2 rounded-xl border border-border/50 bg-surface/92 px-3 py-2 text-sm font-medium text-text shadow-lg backdrop-blur-md transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:translate-y-0 motion-reduce:transition-none ${
                isLoading ? 'translate-y-0 opacity-100' : '-translate-y-1 opacity-0'
              }`}
            >
              <LoaderCircle className="h-4 w-4 animate-spin text-accent motion-reduce:animate-none" />
              {t('Loading gallery photos...')}
            </div>

            <div
              className={`${gridClassNames} transition-opacity duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
                isLoading ? 'pointer-events-none opacity-70' : 'opacity-100'
              }`}
              data-grid-layout={gridLayout}
              ref={gridRef}
              aria-busy={isLoading}
              inert={isLoading ? true : undefined}
            >
              {photos.map((photo, index) => {
                const accessiblePhotoName = getAccessiblePhotoName({
                  displayName: photo.filename,
                  filename: photo.filename,
                });
                const isUniformLayout = gridLayout === 'uniform';
                const photoComment = selection?.commentsByPhotoId[photo.photo_id] ?? '';
                const isSelected = selection?.selectedIds.has(photo.photo_id) ?? false;
                const hasComment = Boolean(photoComment.trim());
                const canMutateSelection = selection?.canMutate ?? false;
                const allowPhotoComments = selection?.allowPhotoComments ?? false;
                const selectionButtonLabel = isSelected
                  ? t('Remove {name} from favorites', { name: accessiblePhotoName })
                  : t('Add {name} to favorites', { name: accessiblePhotoName });
                const isSelectionLocked = Boolean(selection?.session && !selection.canMutate);
                const cardClassName = isSelected
                  ? 'ring-2 ring-accent/45 ring-offset-2 ring-offset-surface'
                  : 'hover:shadow-lg';
                const imageWrapperClassName = isUniformLayout ? 'pg-card--uniform' : '';
                const imageClassName = isUniformLayout ? 'pg-card__media--uniform' : '';

                return (
                  <div
                    key={photo.photo_id}
                    className={`pg-card group relative h-full overflow-visible transition-all duration-300 ${cardClassName}`}
                    style={getItemStyle(photo)}
                    data-testid="public-batch"
                    data-photo-id={photo.photo_id}
                  >
                    <div
                      className={`relative h-full overflow-hidden rounded-xl ${imageWrapperClassName}`}
                    >
                      {hasSelectionEnabled ? (
                        <div className="absolute right-3 top-3 z-20 flex flex-col items-end gap-2">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              selection?.onTogglePhoto(photo.photo_id);
                            }}
                            disabled={isSelectionLocked}
                            className={`inline-flex h-10 w-10 items-center justify-center rounded-full border backdrop-blur-sm transition-all duration-200 focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface ${
                              isSelected
                                ? 'border-accent/50 bg-accent text-accent-foreground opacity-100 shadow-lg'
                                : 'border-white/45 bg-black/20 text-white opacity-70 hover:bg-black/35 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100'
                            } ${isSelectionLocked ? 'cursor-not-allowed opacity-70' : ''}`}
                            aria-label={selectionButtonLabel}
                            aria-pressed={isSelected}
                            title={isSelected ? t('Remove from favorites') : t('Add to favorites')}
                          >
                            <Heart className={`h-4 w-4 ${isSelected ? 'fill-current' : ''}`} />
                          </button>

                          {allowPhotoComments && isSelected ? (
                            <AppPopover
                              className="relative"
                              buttonAriaLabel={hasComment
                          ? t('Edit a note for {name}', { name: accessiblePhotoName })
                          : t('Add a note for {name}', { name: accessiblePhotoName })}
                              buttonClassName={(open) =>
                                `inline-flex h-9 w-9 items-center justify-center rounded-full border border-white/45 bg-black/25 text-white backdrop-blur-sm transition-all duration-200 hover:bg-black/35 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface ${
                                  open || hasComment
                                    ? 'opacity-100 shadow-lg'
                                    : 'opacity-85 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100'
                                }`
                              }
                              buttonContent={(open) => (
                                <span className="relative inline-flex">
                                  <MessageSquare className="h-4 w-4" />
                                  {hasComment && !open ? (
                                    <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-accent" />
                                  ) : null}
                                </span>
                              )}
                              anchor={{ to: 'bottom end', gap: '10px' }}
                              panelClassName="w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-border/50 bg-surface/98 p-4 shadow-2xl backdrop-blur"
                              panel={(close) => (
                                <PhotoCommentPanel
                                  photoId={photo.photo_id}
                                  accessiblePhotoName={accessiblePhotoName}
                                  photoComment={photoComment}
                                  hasComment={hasComment}
                                  disabled={!canMutateSelection}
                                  onClose={close}
                                  onUpdatePhotoComment={selection?.onUpdatePhotoComment}
                                />
                              )}
                            />
                          ) : null}
                        </div>
                      ) : null}
                      {photo.media_type === 'video' && (
                        <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
                          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-black/50 backdrop-blur-sm">
                            <Play className="h-6 w-6 text-white fill-white" />
                          </div>
                          {typeof photo.duration_ms === 'number' && photo.duration_ms > 0 && (
                            <div className="absolute bottom-3 right-3 rounded-md bg-black/70 px-2 py-1 text-xs font-semibold text-white backdrop-blur-sm">
                              {formatDuration(photo.duration_ms)}
                            </div>
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenPhoto(index)}
                        className="block h-full w-full cursor-pointer border-0 bg-transparent p-0 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
                        aria-label={accessiblePhotoName}
                      >
                        <LazyImage
                          src={photo.thumbnail_url}
                          alt={accessiblePhotoName}
                          className={`pg-card__media ${isUniformLayout ? '' : 'transition-transform duration-300 group-hover:scale-[1.01]'} ${imageClassName}`}
                          imgClassName="pg-card__img"
                          aspectRatioHint={isUniformLayout ? undefined : getAspectRatioHint(photo)}
                          objectFit={isUniformLayout ? 'contain' : 'cover'}
                        />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div ref={observerTargetRef} className="mt-4 h-4" />

          {isLoadingMore && (
            <div className="flex items-center justify-center py-12">
              <LoaderCircle className="h-8 w-8 animate-spin text-accent" />
              <span className="ml-3 font-medium text-muted">{t('Loading more photos...')}</span>
            </div>
          )}

          {!hasMore && photos.length > 50 && (
            <div className="py-12 text-center text-sm font-medium text-muted">
              {t('All photos loaded ({count} total)', { count: photos.length })}
            </div>
          )}
        </>
      ) : showEmptyState ? (
        <div className="rounded-3xl border border-dashed border-border/50 bg-surface-1/20 py-20 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-surface-foreground/10">
            <ImageOff className="h-8 w-8 text-muted" />
          </div>
          <h3 className="text-xl font-semibold text-text">{emptyTitle}</h3>
          <p className="mx-auto mt-2 max-w-sm text-muted">{emptyDescription}</p>
        </div>
      ) : null}
    </section>
  );
};
