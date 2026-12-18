import { useCallback, useEffect, useRef, useState } from 'react';
import { appearanceService } from '../../services/appearanceService';
import type { AppearancePreview, AppearanceScope } from '../../types/appearance';

interface PreviewPage {
  key: string;
  preview?: AppearancePreview;
  nextOffset: number;
  failed: boolean;
}

export function useAppearancePreview(scope: AppearanceScope, id: string) {
  const [galleryId, setGalleryId] = useState<string>();
  const key = `${scope}:${id}:${galleryId ?? ''}`;
  const [page, setPage] = useState<PreviewPage>();
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<Promise<AppearancePreview> | null>(null);
  const observerTargetRef = useRef<HTMLDivElement>(null);
  const current = page?.key === key ? page : undefined;
  const preview = current?.preview;
  const failed = current?.failed ?? false;
  const loading = !current || loadingMore;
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
          failed: false,
          preview:
            offset && previous?.preview && previous.key === key
              ? { ...result, photos: previous.preview.photos.concat(result.photos) }
              : result,
        }));
      } catch {
        if (request.current === pending) {
          setPage((previous) => ({
            key,
            nextOffset: offset,
            failed: true,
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
    [scope, id, galleryId, key],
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

  const load = useCallback(() => {
    setLoadingMore(true);
    return fetchPage(current?.nextOffset ?? 0);
  }, [fetchPage, current?.nextOffset]);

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
