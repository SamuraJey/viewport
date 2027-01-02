import { useState, useCallback, useRef, useMemo, useEffect, useLayoutEffect, startTransition } from 'react';
import { useNavigate } from 'react-router';
import { galleryService } from '../services/galleryService';
import { photoService } from '../services/photoService';
import { shareLinkService } from '../services/shareLinkService';
import { useConfirmation } from '../features/confirmation/useConfirmation';
import { useErrorHandler } from './useErrorHandler';
import { useModal } from './useModal';
import { isDemoModeEnabled } from '../lib/demoMode';
import { apiErrorFeedback, handleApiError, localizeError, type ErrorFeedback } from '../lib/errorHandling';
import { toast } from 'sonner';
import { OwnerGalleryPageCache } from '../features/gallery-management/ownerGalleryPageCache';
import type { AppearanceDraft } from '../types/appearance';
import type { PhotoRotationResponse } from '../types/photo';
import type { DownloadOptions, ZipWait } from '../types/download';
import type {
  GalleryDetail,
  GalleryPhotoSortBy,
  PhotoUploadResponse,
  ShareLink,
  ShareLinkCreateRequest,
  ShareLinkUpdateRequest,
  SortOrder,
} from '../types';
import { t, translateKnownMessage } from '../i18n';

interface UseGalleryActionsProps {
  galleryId: string;
  parentProjectId?: string;
  filters: {
    search?: string;
    sort_by: GalleryPhotoSortBy;
    order: SortOrder;
  };
  pagination: {
    page: number;
    pageSize: number;
    setTotal: (total: number) => void;
  };
}

export const useGalleryActions = ({
  galleryId,
  parentProjectId,
  filters,
  pagination,
}: UseGalleryActionsProps) => {
  const navigate = useNavigate();
  const [gallery, setGallery] = useState<GalleryDetail | null>(null);
  const [photoUrls, setPhotoUrls] = useState<GalleryDetail['photos']>([]);
  const [shareLinks, setShareLinks] = useState<ShareLink[]>([]);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isLoadingPhotos, setIsLoadingPhotos] = useState(false);
  const [isLoadingShareLinks, setIsLoadingShareLinks] = useState(false);
  const [shareLinksError, setShareLinksError] = useState<ErrorFeedback | null>(null);
  const [uploadError, setUploadError] = useState('');
  const [actionInfo, setActionInfo] = useState('');
  const [isCreatingLink, setIsCreatingLink] = useState(false);
  const [isDownloadingZip, setIsDownloadingZip] = useState(false);
  const [isPreparingPublication, setIsPreparingPublication] = useState(false);
  const [shootingDateInput, setShootingDateInput] = useState('');
  const [isSavingShootingDate, setIsSavingShootingDate] = useState(false);
  const [isSavingPublicSortSettings, setIsSavingPublicSortSettings] = useState(false);
  const activeGalleryId = useRef(galleryId);
  useLayoutEffect(() => {
    activeGalleryId.current = galleryId;
  }, [galleryId]);

  const { error, clearError, handleError } = useErrorHandler();
  const { openConfirm, ConfirmModal, isConfirmationOpen } = useConfirmation();
  const renameModal = useModal<{ id: string; filename: string }>();

  const { page, pageSize, setTotal } = pagination;
  const requestSequence = useRef(0);
  const pageCache = useMemo(
    () =>
      new OwnerGalleryPageCache((requestedPage) =>
        galleryService.getGallery(galleryId, {
          limit: pageSize,
          offset: (requestedPage - 1) * pageSize,
          search: filters.search,
          sort_by: filters.sort_by,
          order: filters.order,
        }),
      ),
    [galleryId, pageSize, filters.search, filters.sort_by, filters.order],
  );
  useEffect(
    () => () => {
      requestSequence.current++;
      pageCache.clear();
    },
    [pageCache],
  );

  const isNotFoundError = useCallback(
    (error: unknown): boolean => handleApiError(error).statusCode === 404,
    [],
  );

  const currentGalleryId = gallery?.id ?? null;
  const loadCurrentPage = useCallback(
    async (page: number, request: number) => {
      // A write may invalidate a read that is already on the wire. Retry that
      // page instead of publishing a response from before the mutation.
      while (request === requestSequence.current) {
        const revision = pageCache.revision;
        const data = await pageCache.get(page);
        if (request !== requestSequence.current) return null;
        if (revision === pageCache.revision) return data;
      }
      return null;
    },
    [pageCache],
  );

  const applyRotationResponse = useCallback(
    (response: PhotoRotationResponse) => {
      pageCache.clear();
      const updates = new Map(
        response.results
          .filter((result) => result.photo)
          .map((result) => [result.photo_id, result.photo!]),
      );
      setPhotoUrls((prev) => prev.map((photo) => updates.get(photo.id) ?? photo));
      setGallery((prev) =>
        prev ? { ...prev, pending_rotation_count: response.pending_rotation_count } : prev,
      );
    },
    [pageCache],
  );

  const fetchShareLinks = useCallback(
    async (isInitial = true) => {
      if (isInitial) {
        setIsLoadingShareLinks(true);
      }
      setShareLinksError(null);
      try {
        const links = await shareLinkService.getShareLinks(galleryId);
        setShareLinks(links);
      } catch (err) {
        setShareLinksError(apiErrorFeedback(err, 'Failed to load share links'));
      } finally {
        if (isInitial) {
          setIsLoadingShareLinks(false);
        }
      }
    },
    [galleryId],
  );

  const removePhotoLocally = useCallback(
    (photoId: string) => {
      pageCache.clear();
      setPhotoUrls((prev) => prev.filter((photo) => photo.id !== photoId));
      setGallery((prev: GalleryDetail | null) => {
        if (!prev || prev.cover_photo_id !== photoId) return prev;
        return { ...prev, cover_photo_id: null, cover_photo_thumbnail_url: null };
      });
    },
    [pageCache],
  );

  const fetchGalleryDetails = useCallback(
    async (page: number, isInitial = false, useCache = false, { silent = false } = {}) => {
      if (!useCache) pageCache.clear();
      const request = ++requestSequence.current;
      if (!silent) {
        if (isInitial) {
          setIsInitialLoading(true);
        } else {
          setIsLoadingPhotos(true);
        }
      }
      if (!silent) clearError();
      try {
        const galleryData = await loadCurrentPage(page, request);
        if (!galleryData) return;
        const shouldRefreshShareLinks = currentGalleryId !== galleryData.id;
        const fallbackDate = galleryData.shooting_date || galleryData.created_at || '';
        startTransition(() => {
          setGallery(galleryData);
          setPhotoUrls(galleryData.photos || []);
          setTotal(galleryData.total_photos);
          setShootingDateInput(fallbackDate.slice(0, 10));
          setIsInitialLoading(false);
          setIsLoadingPhotos(false);
        });
        pageCache.prefetchNext(page, pageSize, galleryData);
        if (shouldRefreshShareLinks) {
          void fetchShareLinks(false);
        }
      } catch (err) {
        if (request !== requestSequence.current) return;
        if (!silent) handleError(err);
        setIsInitialLoading(false);
        setIsLoadingPhotos(false);
      }
    },
    [
      currentGalleryId,
      pageCache,
      pageSize,
      setTotal,
      clearError,
      handleError,
      fetchShareLinks,
      loadCurrentPage,
    ],
  );

  const refreshAfterRotation = useCallback(
    () => fetchGalleryDetails(page, false, false, { silent: true }),
    [page, fetchGalleryDetails],
  );

  const handleUploadComplete = async (result: PhotoUploadResponse) => {
    pageCache.clear();
    setUploadError('');

    if (result.successful_uploads > 0) {
      setActionInfo('');
      await fetchGalleryDetails(page);
    }

    if (result.failed_uploads > 0) {
      setUploadError(t('{failedCount} of {totalCount} photos failed to upload', {
        failedCount: result.failed_uploads,
        totalCount: result.total_files,
      }));
    }
  };

  const handleSaveShootingDate = useCallback(
    async (dateValue?: string): Promise<boolean> => {
      pageCache.clear();
      const normalizedDate = (dateValue ?? shootingDateInput).trim();

      if (!normalizedDate) {
        const fallbackDate = gallery?.shooting_date?.slice(0, 10) ?? '';
        if (shootingDateInput !== fallbackDate) {
          setShootingDateInput(fallbackDate);
        }
        return false;
      }

      setIsSavingShootingDate(true);
      clearError();
      try {
        const updated = await galleryService.updateGallery(galleryId, {
          shooting_date: normalizedDate,
        });
        pageCache.clear();
        setGallery((prev: GalleryDetail | null) =>
          prev ? { ...prev, shooting_date: updated.shooting_date } : prev,
        );
        setShootingDateInput(updated.shooting_date?.slice(0, 10) ?? '');
        return true;
      } catch (err) {
        handleError(err);
        const fallbackDate = gallery?.shooting_date?.slice(0, 10) ?? '';
        if (shootingDateInput !== fallbackDate) {
          setShootingDateInput(fallbackDate);
        }
        return false;
      } finally {
        setIsSavingShootingDate(false);
      }
    },
    [pageCache, clearError, gallery?.shooting_date, galleryId, handleError, shootingDateInput],
  );

  const handleSavePublicSortSettings = useCallback(
    async (publicSortBy: GalleryPhotoSortBy, publicSortOrder: SortOrder): Promise<boolean> => {
      pageCache.clear();
      setIsSavingPublicSortSettings(true);
      clearError();
      try {
        const updated = await galleryService.updateGallery(galleryId, {
          public_sort_by: publicSortBy,
          public_sort_order: publicSortOrder,
        });
        pageCache.clear();
        setGallery((prev: GalleryDetail | null) =>
          prev
            ? {
                ...prev,
                public_sort_by: updated.public_sort_by,
                public_sort_order: updated.public_sort_order,
              }
            : prev,
        );
        return true;
      } catch (err) {
        handleError(err);
        return false;
      } finally {
        setIsSavingPublicSortSettings(false);
      }
    },
    [pageCache, clearError, galleryId, handleError],
  );

  const handleSaveAppearanceSettings = useCallback(
    async (payload: Partial<AppearanceDraft>) => {
      try {
        const updated = await galleryService.updateGallery(galleryId, payload);
        pageCache.clear();
        setGallery((prev) =>
          prev?.id === galleryId
            ? {
                ...prev,
                cover_photo_id: updated.cover_photo_id,
                cover_photo_thumbnail_url: updated.cover_photo_thumbnail_url,
                cover_focal_x: updated.cover_focal_x,
                cover_focal_y: updated.cover_focal_y,
                cover_display_option: updated.cover_display_option,
                title_font: updated.title_font,
                title_position: updated.title_position,
                public_photo_spacing: updated.public_photo_spacing,
                public_color_scheme: updated.public_color_scheme,
              }
            : prev,
        );
        return updated;
      } catch (err) {
        if (activeGalleryId.current === galleryId && payload.cover_photo_id && isNotFoundError(err)) {
          removePhotoLocally(payload.cover_photo_id);
        }
        throw err;
      }
    },
    [galleryId, pageCache, removePhotoLocally, isNotFoundError],
  );

  const handleDeleteGallery = () => {
    openConfirm({
      copy: () => ({
        title: t('Delete Gallery'),
        message: t('Are you sure you want to delete this gallery and all its contents? This action cannot be undone.'),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        try {
          await galleryService.deleteGallery(galleryId);
          navigate(parentProjectId ? `/projects/${parentProjectId}` : '/dashboard', {
            replace: true,
          });
          toast.success(t('Gallery deleted'));
        } catch (err) {
          handleError(err);
          toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
          throw err;
        }
      },
    });
  };

  const releaseZipDownloadLock = useCallback(() => {
    window.setTimeout(() => {
      setIsDownloadingZip(false);
    }, 400);
  }, []);

  const handleDownloadGallery = useCallback(async (options: DownloadOptions, wait: ZipWait) => {
    setIsDownloadingZip(true);
    clearError();
    setActionInfo('');

    try {
      await photoService.downloadGalleryZip(galleryId, options, wait);
      toast.success(t('Download started'));
    } catch (err) {
      if (!isDemoModeEnabled()) throw err; // The chooser owns feedback for queued downloads.
      handleError(err, { redirect: false });
      toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
      throw err;
    } finally {
      releaseZipDownloadLock();
    }
  }, [clearError, galleryId, handleError, releaseZipDownloadLock]);

  const requestPublicationConfirmRef = useRef<(() => Promise<void>) | null>(null);

  const handleRequestPublication = useCallback(() => {
    clearError();
    setActionInfo('');
    openConfirm({
      copy: () => ({
        title: t('Prepare publication files?'),
        message: t('This will generate publishing JPEGs for every eligible photo in this gallery. Generation uses server processing time; photos that already have publication files are skipped.'),
        confirmText: t('Prepare files'),
      }),
      onConfirm: async () => {
        await requestPublicationConfirmRef.current?.();
      },
    });
  }, [clearError, openConfirm]);

  const handleRequestPublicationConfirm = useCallback(async () => {
    clearError();
    setActionInfo('');
    setIsPreparingPublication(true);
    try {
      const result = await photoService.requestPublicationPhotos(galleryId);
      if (result.requested_count > 0) {
        toast.success(
          (result.requested_count === 1 ? t('Preparing {count} photo for publishing; {skipped} already prepared', { count: result.requested_count, skipped: result.skipped_count }) : t('Preparing {count} photos for publishing; {skipped} already prepared', { count: result.requested_count, skipped: result.skipped_count })),
        );
        pageCache.clear();
        await fetchGalleryDetails(page, false, false, { silent: true });
      } else if (result.skipped_count > 0) {
        toast.info(t('All photos are already prepared for publishing'));
      } else {
        toast.info(t('No eligible photos are available for publishing'));
      }
    } catch (err) {
      if (handleApiError(err).statusCode === 404) {
        toast.info(t('No eligible photos are available for publishing'));
        return;
      }
      handleError(err, { redirect: false });
      toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
      throw err;
    } finally {
      setIsPreparingPublication(false);
    }
  }, [clearError, galleryId, handleError, pageCache, fetchGalleryDetails, page]);

  useEffect(() => {
    requestPublicationConfirmRef.current = handleRequestPublicationConfirm;
  }, [handleRequestPublicationConfirm]);

  const handleDownloadSelectedPhotos = useCallback(async (selectedIds: Set<string>, options: DownloadOptions, wait: ZipWait) => {
    if (selectedIds.size === 0) {
      return;
    }

    setIsDownloadingZip(true);
    clearError();
    setActionInfo('');

    try {
      await photoService.downloadSelectedPhotosZip(galleryId, Array.from(selectedIds), options, wait);
      toast.success(t('Download started'));
    } catch (err) {
      if (!isDemoModeEnabled()) throw err;
      handleError(err, { redirect: false });
      toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
      throw err;
    } finally {
      releaseZipDownloadLock();
    }
  }, [clearError, galleryId, handleError, releaseZipDownloadLock]);

  const handleDownloadPhoto = useCallback(
    async (photoId: string, options: DownloadOptions) => {
      clearError();
      setActionInfo('');

      try {
        await photoService.downloadPhoto(galleryId, photoId, options);
        toast.success(t('Download started'));
      } catch (err) {
        handleError(err, { redirect: false });
        toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
        throw err;
      }
    },
    [clearError, galleryId, handleError],
  );

  const handleSetCover = async (photoId: string) => {
    pageCache.clear();
    try {
      const updatedGallery = await galleryService.setCoverPhoto(galleryId, photoId);
      pageCache.clear();
      setGallery((prev: GalleryDetail | null) => {
        if (!prev) return null;
        return {
          ...prev,
          ...updatedGallery,
          photos: prev.photos,
          total_photos: prev.total_photos,
        };
      });
      setActionInfo('');
      toast.success(t('Cover photo updated'));
    } catch (err) {
      if (isNotFoundError(err)) {
        removePhotoLocally(photoId);
        setActionInfo(t('This photo was already deleted.'));
        toast.info(t('Photo was already deleted'));
        return;
      }
      handleError(err);
      toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
    }
  };

  const handleClearCover = async () => {
    pageCache.clear();
    try {
      await galleryService.clearCoverPhoto(galleryId);
      pageCache.clear();
      setGallery((prev: GalleryDetail | null) => {
        if (!prev) return null;
        return { ...prev, cover_photo_id: null };
      });
      toast.success(t('Cover photo removed'));
    } catch (err) {
      handleError(err);
      toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
    }
  };

  const handleCreateShareLink = async (payload: ShareLinkCreateRequest): Promise<ShareLink> => {
    setIsCreatingLink(true);
    clearError();
    try {
      const created = await shareLinkService.createShareLink(galleryId, payload);
      await fetchShareLinks(false);
      toast.success(t('Share link created'));
      return created;
    } finally {
      setIsCreatingLink(false);
    }
  };
  const handleDeleteShareLink = (linkId: string) => {
    openConfirm({
      copy: () => ({
        title: t('Delete Share Link'),
        message: t('Are you sure you want to delete this share link?'),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        try {
          await shareLinkService.deleteShareLink(galleryId, linkId);
          await fetchShareLinks(false);
          toast.success(t('Share link deleted'));
        } catch (err) {
          handleError(err);
          toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
          throw err;
        }
      },
    });
  };

  const handleUpdateShareLink = async (
    linkId: string,
    payload: ShareLinkUpdateRequest,
  ): Promise<void> => {
    clearError();
    await shareLinkService.updateShareLink(galleryId, linkId, payload);
    await fetchShareLinks(false);
    toast.success(t('Share link updated'));
  };

  const handleRenamePhoto = (photoId: string, currentFilename: string) => {
    renameModal.open({ id: photoId, filename: currentFilename });
  };

  const handleRenameConfirm = async (newFilename: string) => {
    pageCache.clear();
    if (!renameModal.data) return;

    try {
      const renamedPhoto = await photoService.renamePhoto(
        galleryId,
        renameModal.data.id,
        newFilename,
      );
      pageCache.clear();
      setPhotoUrls((prev) =>
        prev.map((photo) =>
          photo.id === renameModal.data!.id
            ? {
                ...photo,
                filename: renamedPhoto.filename,
                url: renamedPhoto.url,
                thumbnail_url: renamedPhoto.thumbnail_url,
              }
            : photo,
        ),
      );
    } catch (err) {
      // handleError surfaces the page-level error banner; the toast is shown
      // by PhotoRenameModal which catches the re-thrown error.
      handleError(err);
      throw err;
    }
  };

  const handleDeletePhoto = (photoId: string) => {
    openConfirm({
      copy: () => ({
        title: t('Delete Photo'),
        message: t('Are you sure you want to delete this photo? This action cannot be undone.'),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        try {
          await photoService.deletePhoto(galleryId, photoId);
          removePhotoLocally(photoId);
          setActionInfo('');
          toast.success(t('Photo deleted'));
        } catch (err) {
          if (isNotFoundError(err)) {
            removePhotoLocally(photoId);
            setActionInfo(t('This photo was already deleted.'));
            toast.info(t('Photo was already deleted'));
            return;
          }
          handleError(err);
          toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
          throw err;
        }
      },
    });
  };

  const handleDeleteMultiplePhotos = (selectedIds: Set<string>, clearSelection: () => void) => {
    const count = selectedIds.size;
    openConfirm({
      copy: () => ({
        title: t('Delete Photos'),
        message: count === 1
          ? t('Are you sure you want to delete {count} photo? This action cannot be undone.', { count })
          : t('Are you sure you want to delete {count} photos? This action cannot be undone.', { count }),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        const selectedPhotoIds = Array.from(selectedIds);
        let result: Awaited<ReturnType<typeof photoService.deletePhotos>>;
        try {
          result = await photoService.deletePhotos(galleryId, selectedPhotoIds);
        } catch (err) {
          handleError(err);
          toast.error(translateKnownMessage(handleApiError(err).message, 'An unexpected error occurred.'));
          throw err;
        }

        pageCache.clear();
        const deletedOrMissingIds = [...result.deleted_ids, ...result.not_found_ids];
        const notFoundCount = result.not_found_ids.length;

        if (deletedOrMissingIds.length > 0) {
          const deletedOrMissingSet = new Set(deletedOrMissingIds);
          setPhotoUrls((prev) => prev.filter((photo) => !deletedOrMissingSet.has(photo.id)));
          setGallery((prev: GalleryDetail | null) =>
            prev && prev.cover_photo_id && deletedOrMissingSet.has(prev.cover_photo_id)
              ? { ...prev, cover_photo_id: null }
              : prev,
          );
          if (notFoundCount > 0) {
            setActionInfo(
              notFoundCount === 1
                ? t('1 photo was already deleted.')
                : t('{notFoundCount} photos were already deleted.', { notFoundCount }),
            );
          } else {
            setActionInfo('');
          }
          clearSelection();
          toast.success(
            (deletedOrMissingIds.length === 1 ? t('{count} photo deleted', { count: deletedOrMissingIds.length }) : t('{count} photos deleted', { count: deletedOrMissingIds.length })),
          );
        }

        if (result.failed_ids.length > 0) {
          const enqueueError = new Error(
            (result.failed_ids.length === 1 ? t('Failed to enqueue deletion for {count} photo.', { count: result.failed_ids.length }) : t('Failed to enqueue deletion for {count} photos.', { count: result.failed_ids.length })),
          );
          handleError(enqueueError);
          toast.error(enqueueError.message);
          throw enqueueError;
        }
      },
    });
  };

  return {
    applyRotationResponse,
    refreshAfterRotation,
    gallery,
    photoUrls,
    shareLinks,
    isInitialLoading,
    isLoadingPhotos,
    isLoadingShareLinks,
    shareLinksError: localizeError(shareLinksError),
    uploadError,
    setUploadError,
    actionInfo,
    setActionInfo,
    isCreatingLink,
    isDownloadingZip,
    shootingDateInput,
    setShootingDateInput,
    isSavingShootingDate,
    isSavingPublicSortSettings,
    error,
    clearError,
    ConfirmModal,
    isConfirmationOpen,
    renameModal,
    fetchGalleryDetails,
    fetchShareLinks,
    handleUploadComplete,
    handleSaveShootingDate,
    handleSavePublicSortSettings,
    handleSaveAppearanceSettings,
    handleDeleteGallery,
    handleDownloadGallery,
    handleDownloadSelectedPhotos,
    handleDownloadPhoto,
    handleRequestPublication,
    handleRequestPublicationConfirm,
    isPreparingPublication,
    handleSetCover,
    handleClearCover,
    handleCreateShareLink,
    handleUpdateShareLink,
    handleDeleteShareLink,
    handleRenamePhoto,
    handleRenameConfirm,
    handleDeletePhoto,
    handleDeleteMultiplePhotos,
  };
};
