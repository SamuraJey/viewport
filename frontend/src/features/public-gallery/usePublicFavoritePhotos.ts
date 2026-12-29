import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, handleApiError } from '../../lib/errorHandling';
import { shareLinkService } from '../../services/shareLinkService';
import type { PublicPhoto } from '../../types';

export interface FavoritePhotosOptions {
  enabled: boolean;
  shareId: string | undefined;
  sessionId: string | undefined;
  selectedPhotoIds: readonly string[];
  loadedPhotos: readonly PublicPhoto[];
  accessVersion: number;
}

export interface FavoritePhotosResult {
  photos: PublicPhoto[];
  isLoading: boolean;
  error: ApiError | null;
  retry: () => void;
}

type Entry = PublicPhoto | ApiError;
type Entries = ReadonlyMap<string, Entry>;

interface LoadScope {
  reconcile(ids: readonly string[], loadedPhotos: readonly PublicPhoto[]): void;
  retry(): void;
  abort(): void;
}

interface Batch {
  controller: AbortController;
  needed: Set<string>;
}

const BATCH_SIZE = 100;
const MAX_IN_FLIGHT = 2;

function createLoadScope(shareId: string, publish: (entries: Entries) => void): LoadScope {
  let closed = false;
  let selected = new Set<string>();
  let entries = new Map<string, Entry>();
  const pending = new Set<string>();
  const activeBatches = new Set<Batch>();

  // Published maps are immutable. Copy only on the first actual change in an update.
  const update = (edit: (write: (id: string, entry?: Entry) => void) => void) => {
    const previous = entries;
    edit((id, entry) => {
      if (entries.get(id) === entry) return;
      if (entries === previous) entries = new Map(entries);
      if (entry) entries.set(id, entry);
      else entries.delete(id);
    });
    if (entries !== previous) publish(entries);
  };

  async function load(ids: string[]) {
    const batch: Batch = { controller: new AbortController(), needed: new Set(ids) };
    activeBatches.add(batch);
    for (const id of ids) pending.add(id);

    let photos: PublicPhoto[] | undefined;
    let error: ApiError | undefined;
    try {
      photos = await shareLinkService.getPublicPhotosByIds(shareId, ids, batch.controller.signal);
    } catch (cause) {
      if (activeBatches.has(batch)) error = handleApiError(cause);
    }
    if (!activeBatches.delete(batch)) return;

    update((write) => {
      if (photos) {
        for (const photo of photos) {
          const id = photo.photo_id;
          if (batch.needed.has(id)) write(id, photo);
        }
      }
      for (const id of batch.needed) {
        pending.delete(id);
        if (!entries.has(id)) {
          // A short success can mean an unavailable photo, not an empty selection.
          error ??= new ApiError(500, 'Failed to load selected photos');
          write(id, error);
        }
      }
    });
    pump();
  }

  function pump() {
    if (closed) return;

    while (activeBatches.size < MAX_IN_FLIGHT) {
      const ids: string[] = [];
      for (const id of selected) {
        if (!entries.has(id) && !pending.has(id)) ids.push(id);
        if (ids.length === BATCH_SIZE) break;
      }
      if (!ids.length) return;
      void load(ids);
    }
  }

  return {
    reconcile(ids: readonly string[], loadedPhotos: readonly PublicPhoto[]) {
      selected = new Set(ids);
      update((write) => {
        for (const id of entries.keys()) {
          if (!selected.has(id)) write(id);
        }
        if (selected.size) {
          for (const photo of loadedPhotos) {
            if (selected.has(photo.photo_id)) write(photo.photo_id, photo);
          }
        }
      });
      for (const batch of activeBatches) {
        for (const id of batch.needed) {
          if (!selected.has(id) || entries.has(id)) {
            batch.needed.delete(id);
            pending.delete(id);
          }
        }
        if (!batch.needed.size) {
          activeBatches.delete(batch);
          batch.controller.abort();
        }
      }
      // Cleanup can abort a scope before it starts any requests (including StrictMode replay).
      queueMicrotask(pump);
    },
    retry() {
      update((write) => {
        for (const [id, entry] of entries) {
          if (entry instanceof ApiError) write(id);
        }
      });
      pump();
    },
    abort() {
      closed = true;
      for (const batch of activeBatches) batch.controller.abort();
      activeBatches.clear();
      selected.clear();
      pending.clear();
      entries = new Map();
    },
  };
}

export function usePublicFavoritePhotos({
  enabled,
  shareId,
  sessionId,
  selectedPhotoIds,
  loadedPhotos,
  accessVersion,
}: FavoritePhotosOptions): FavoritePhotosResult {
  const key = useMemo(
    () => (enabled && shareId && sessionId ? JSON.stringify([shareId, sessionId, accessVersion]) : null),
    [enabled, shareId, sessionId, accessVersion],
  );
  const scope = useRef<LoadScope | null>(null);
  const [snapshot, setSnapshot] = useState<{ key: string | null; entries?: Entries }>({ key });
  if (snapshot.key !== key) setSnapshot({ key });

  useLayoutEffect(() => {
    if (!key || !shareId) return;

    const current = createLoadScope(shareId, (entries) => setSnapshot({ key, entries }));
    scope.current = current;
    return () => {
      current.abort();
      scope.current = null;
    };
  }, [key, shareId]);

  useLayoutEffect(() => {
    scope.current?.reconcile(selectedPhotoIds, loadedPhotos);
  }, [key, selectedPhotoIds, loadedPhotos]);

  const retry = useCallback(() => scope.current?.retry(), []);
  const entries = snapshot.key === key ? snapshot.entries : undefined;

  return useMemo(() => {
    const photos: PublicPhoto[] = [];
    let isLoading = false;
    let error: ApiError | null = null;
    if (key) {
      for (const id of selectedPhotoIds) {
        const entry = entries?.get(id);
        if (!entry) isLoading = true;
        else if (!(entry instanceof ApiError)) photos.push(entry);
        else if (!error || (!ACCESS_STATUSES.has(error.statusCode) && ACCESS_STATUSES.has(entry.statusCode))) {
          error = entry;
        }
      }
    }
    return { photos, isLoading, error, retry };
  }, [key, entries, selectedPhotoIds, retry]);
}

const ACCESS_STATUSES = new Set([401, 404, 410]);
