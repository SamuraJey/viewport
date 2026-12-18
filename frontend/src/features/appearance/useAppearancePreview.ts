import { useCallback, useEffect, useRef, useState } from 'react';
import { handleApiError } from '../../lib/errorHandling';
import { appearanceService } from '../../services/appearanceService';
import type { AppearancePreview, AppearanceScope } from '../../types/appearance';

interface PreviewPage {
  key: string;
  preview?: AppearancePreview;
  nextOffset: number;
  revision: number;
  failedRevision?: number;
}

export function useAppearancePreview(scope: AppearanceScope, id: string) {
  const [galleryId, setGalleryId] = useState<string>();
  const key = `${scope}:${id}:${galleryId ?? ''}`;
  const [page, setPage] = useState<PreviewPage>();
  const [revision, setRevision] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<Promise<AppearancePreview> | null>(null);
  const observerTargetRef = useRef<HTMLDivElement>(null);
  const current = page?.key === key ? page : undefined;
  const preview = current?.preview;
  const failed = current?.failedRevision === revision;
  const refreshing = revision !== (page?.revision ?? 0);
  const loading = !current || loadingMore || (refreshing && !failed);
  const hasMore = !!preview && current.nextOffset < preview.total_photos;

  const fetchPage = useCallback(
    async (offset: number) => {
      if (request.current) return;
      const pending = appearanceService.getPreview(scope, id, { gallery_id: galleryId, offset });
      request.current = pending;
      try {
        const result = await pending;
        if (request.current !== pending) return;
        setPage((previous) => ({
          key,
          nextOffset: offset + 100,
          revision,
          preview:
            offset && previous?.preview && previous.key === key
              ? { ...result, photos: previous.preview.photos.concat(result.photos) }
              : result,
        }));
      } catch (reason) {
        if (request.current === pending) {
          if (galleryId && handleApiError(reason).statusCode === 404) {
            setGalleryId(undefined);
            return;
          }
          setPage((previous) => ({
            key,
            nextOffset: offset,
            revision: previous?.revision ?? 0,
            failedRevision: revision,
            preview: previous?.key === key ? previous.preview : undefined,
          }));
        }
      } finally {
        if (request.current === pending) {
          request.current = null;
          setLoadingMore(false);
        }
      }
    },
    [scope, id, galleryId, key, revision],
  );

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchPage(0);
    });
    return () => {
      active = false;
      request.current = null;
    };
  }, [fetchPage]);

  function refresh() {
    // A request started before the save cannot validate the newly saved cover.
    request.current = null;
    setRevision((previous) => previous + 1);
  }

  const load = useCallback(() => {
    if (request.current) return;
    setLoadingMore(true);
    return fetchPage(refreshing ? 0 : current?.nextOffset ?? 0);
  }, [fetchPage, refreshing, current?.nextOffset]);

  const [frame, setFrame] = useState<Document | null>(null);
  useEffect(() => {
    const target = observerTargetRef.current;
    if (!frame || !target || !hasMore || loading || failed) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void load();
      },
      { root: frame, rootMargin: '500px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [frame, hasMore, loading, failed, load]);

  return {
    preview,
    refresh,
    refreshing,
    loading,
    failed,
    hasMore,
    load,
    setGalleryId,
    observerTargetRef,
    frame,
    setFrame,
  };
}
