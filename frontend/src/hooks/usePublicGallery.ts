import { ApiError, handleApiError } from '../lib/errorHandling';
import { useState, useCallback, useEffect, useRef } from 'react';
import { shareLinkService } from '../services/shareLinkService';
import type { PublicPhoto, SharedGallery } from '../types';

const GALLERY_ACCESS_STATUSES = new Set([401, 404, 410]);

interface UsePublicGalleryProps {
  shareId: string | undefined;
  galleryId?: string;
  photosPerPage?: number;
}

export const usePublicGallery = ({
  shareId,
  galleryId,
  photosPerPage = 100,
}: UsePublicGalleryProps) => {
  const [gallery, setGallery] = useState<SharedGallery | null>(null);
  const [photos, setPhotos] = useState<PublicPhoto[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [paginationError, setPaginationError] = useState<ApiError | null>(null);
  const [unlockError, setUnlockError] = useState<ApiError | null>(null);
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);
  const [passwordVersion, setPasswordVersion] = useState(0);
  const requestControllerRef = useRef<AbortController | null>(null);
  const unlockControllerRef = useRef<AbortController | null>(null);

  const startRequest = useCallback(() => {
    requestControllerRef.current?.abort();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    return controller;
  }, []);

  const fetchGalleryData = useCallback(async () => {
    if (!shareId) {
      setError(new ApiError(400, 'Invalid share link'));
      setHasMore(false);
      setIsLoading(false);
      return;
    }

    const controller = startRequest();
    try {
      setIsLoading(true);
      setError(null);
      setPaginationError(null);
      setIsLoadingMore(false);
      setHasMore(false);
      const data = await shareLinkService.getSharedGallery(
        shareId,
        {
          limit: photosPerPage,
          offset: 0,
          galleryId,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;

      setGallery(data);
      const loadedPhotos = data.scope_type === 'project' ? [] : data.photos || [];
      setPhotos(loadedPhotos);
      setHasMore(loadedPhotos.length === photosPerPage);
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }

      const apiError = handleApiError(err);
      if (!GALLERY_ACCESS_STATUSES.has(apiError.statusCode) && apiError.statusCode !== 429) {
        console.error('Failed to fetch shared gallery:', err);
      }
      setError(apiError);
    } finally {
      if (!controller.signal.aborted) {
        requestControllerRef.current = null;
        setIsLoading(false);
      }
    }
  }, [galleryId, shareId, photosPerPage, startRequest]);

  const loadMorePhotos = useCallback(async () => {
    if (requestControllerRef.current || !hasMore || !shareId) return;

    const controller = startRequest();
    setIsLoadingMore(true);
    setPaginationError(null);
    try {
      const currentOffset = photos.length;
      const moreData = await shareLinkService.getSharedGallery(
        shareId,
        {
          limit: photosPerPage,
          offset: currentOffset,
          galleryId,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;

      const newPhotos = moreData.scope_type === 'project' ? [] : moreData.photos || [];
      setPhotos((prev) => [...prev, ...newPhotos]);
      setHasMore(newPhotos.length === photosPerPage);
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }

      const apiError = handleApiError(err);
      if (GALLERY_ACCESS_STATUSES.has(apiError.statusCode)) {
        setError(apiError);
        setHasMore(false);
      } else {
        setPaginationError(apiError);
      }
    } finally {
      if (!controller.signal.aborted) {
        requestControllerRef.current = null;
        setIsLoadingMore(false);
      }
    }
  }, [
    galleryId,
    shareId,
    photos.length,
    hasMore,
    photosPerPage,
    startRequest,
  ]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setUnlockError(null);
      setIsVerifyingPassword(false);
      void fetchGalleryData();
    });
    return () => {
      cancelled = true;
      requestControllerRef.current?.abort();
      requestControllerRef.current = null;
      unlockControllerRef.current?.abort();
      unlockControllerRef.current = null;
    };
  }, [fetchGalleryData]);

  const submitPassword = useCallback(
    async (password: string) => {
      if (!shareId || unlockControllerRef.current) return false;
      const controller = new AbortController();
      unlockControllerRef.current = controller;
      setUnlockError(null);
      setIsVerifyingPassword(true);
      try {
        await shareLinkService.unlockSharedGallery(shareId, password);
        if (controller.signal.aborted) return false;
        setPasswordVersion((current) => current + 1);
        await fetchGalleryData();
        return !controller.signal.aborted;
      } catch (err) {
        if (controller.signal.aborted) return false;
        const apiError = handleApiError(err);
        if (apiError.statusCode === 404 || apiError.statusCode === 410) {
          setError(apiError);
          setHasMore(false);
        } else {
          setUnlockError(apiError);
        }
        return false;
      } finally {
        if (!controller.signal.aborted) {
          unlockControllerRef.current = null;
          setIsVerifyingPassword(false);
        }
      }
    },
    [fetchGalleryData, shareId],
  );

  return {
    gallery,
    photos,
    isLoading,
    isLoadingMore,
    hasMore,
    error,
    paginationError,
    unlockError,
    isVerifyingPassword,
    passwordVersion,
    submitPassword,
    loadMorePhotos,
    reloadGallery: fetchGalleryData,
  };
};
