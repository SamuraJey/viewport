import {
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useCallback,
  useDeferredValue,
  useTransition,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { AnimatePresence } from 'framer-motion';
import { PhotoRenameModal } from '../components/PhotoRenameModal';
import { ShareLinkEditorModal } from '../components/share-links/ShareLinkEditorModal';
import { ShareLinkSettingsModal } from '../components/share-links/ShareLinkSettingsModal';
import { usePhotoLightbox } from '../features/lightbox/usePhotoLightbox';
import { useModal } from '../hooks/useModal';
import { DownloadOptionsDialog } from '../components/download/DownloadOptionsDialog';
import { photoService } from '../services/photoService';
import { isDemoModeEnabled } from '../lib/demoMode';
import type { DownloadOptions, ZipWait } from '../types/download';
import { usePhotoRotation } from '../hooks/usePhotoRotation';
import { useRotationPreviews } from '../hooks/useRotationPreviews';
import { canRotatePhoto, isRotationPending, normalizeRotation } from '../lib/photoRotation';
import { GalleryHeader } from '../components/gallery/GalleryHeader';
import { ShareLinksSection } from '../components/gallery/ShareLinksSection';
import { GallerySelectionSessionsPanel } from '../components/gallery/GallerySelectionSessionsPanel';
import { GalleryDropZone } from '../components/gallery/GalleryDropZone';
import { GalleryPhotoSection } from '../components/gallery/GalleryPhotoSection';
import { GalleryAppearanceSection } from '../components/gallery-appearance/GalleryAppearanceSection';
import { toAppearanceDraft } from '../features/appearance/style';
import { AppTabs } from '../components/ui/AppTabs';
import {
  GalleryInitialLoadingState,
  GalleryLoadErrorState,
  GalleryNotFoundState,
} from '../components/gallery/GalleryPageStates';
import { PhotoUploader, type PhotoUploaderHandle } from '../components/PhotoUploader';
import { useGalleryActions } from '../hooks/useGalleryActions';
import { usePagination } from '../hooks/usePagination';
import { useSelection } from '../hooks/useSelection';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { galleryService } from '../services/galleryService';
import { projectService } from '../services/projectService';
import { shareLinkService } from '../services/shareLinkService';
import { apiErrorFeedback, localizeError, type ErrorFeedback } from '../lib/errorHandling';
import { consumePendingFiles, clearPendingFiles } from '../features/upload/pendingFilesQueue';
import type {
  GalleryPhotoSortBy,
  ProjectDetail,
  SelectionSession,
  ShareLink,
  SortOrder,
} from '../types';
import { t, useLocale } from '../i18n';

const DEFAULT_SORT_BY: GalleryPhotoSortBy = 'original_filename';
const DEFAULT_SORT_ORDER: SortOrder = 'asc';
const DEFAULT_PUBLIC_SORT_BY: GalleryPhotoSortBy = 'original_filename';
const DEFAULT_PUBLIC_SORT_ORDER: SortOrder = 'asc';
const SEARCH_DEBOUNCE_MS = 400;
const SEARCH_INPUT_ID = 'gallery-photo-search';

type OwnerDownloadTarget =
  | { kind: 'all'; galleryId: string }
  | { kind: 'selected'; galleryId: string; photoIds: readonly string[] }
  | { kind: 'photo'; galleryId: string; photoId: string; fromLightbox: boolean };

interface FavoritesUserTab {
  key: string;
  shareLinkId: string;
  sessionId: string;
  clientName: string;
  status: string;
  selectedCount: number;
  sessionCount: number;
  shareLinkLabel: string | null;
  updatedAt: string;
}

const createSelectionSessionCacheKey = (shareLinkId: string, sessionId: string): string =>
  `${shareLinkId}:${sessionId}`;

const hashFavoriteIdentityKey = (value: string): string => {
  let hash = 0x811c9dc5;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(36);
};

const createFavoritesUserTabKey = (identityKey: string): string =>
  `favorites-user-${hashFavoriteIdentityKey(identityKey)}`;

const isGalleryPhotoSortBy = (value: string | null): value is GalleryPhotoSortBy =>
  value === 'uploaded_at' || value === 'original_filename' || value === 'file_size';

const normalizeSortByParam = (value: string | null): GalleryPhotoSortBy | null => {
  if (value === 'created_at') {
    return 'uploaded_at';
  }

  return isGalleryPhotoSortBy(value) ? value : null;
};

const isSortOrder = (value: string | null): value is SortOrder =>
  value === 'asc' || value === 'desc';

export const GalleryPage = () => {
  useLocale();
  const navigate = useNavigate();
  const {
    id,
    projectId: routeProjectId,
    galleryId: routeGalleryId,
  } = useParams<{
    id?: string;
    projectId?: string;
    galleryId?: string;
  }>();
  const galleryId = routeGalleryId ?? id!;
  const [searchParams, setSearchParams] = useSearchParams();

  const urlSearch = searchParams.get('search') ?? '';
  const activeSearch = urlSearch.trim();
  const sortByParam = searchParams.get('sort_by');
  const orderParam = searchParams.get('order');
  const sortBy: GalleryPhotoSortBy = normalizeSortByParam(sortByParam) ?? DEFAULT_SORT_BY;
  const sortOrder: SortOrder = isSortOrder(orderParam) ? orderParam : DEFAULT_SORT_ORDER;

  const [searchInput, setSearchInput] = useState(urlSearch);
  const [searchOpen, setSearchOpen] = useState(false);
  const [publicSortByInput, setPublicSortByInput] =
    useState<GalleryPhotoSortBy>(DEFAULT_PUBLIC_SORT_BY);
  const [publicSortOrderInput, setPublicSortOrderInput] =
    useState<SortOrder>(DEFAULT_PUBLIC_SORT_ORDER);
  const [activeContentTab, setActiveContentTab] = useState<'project' | 'appearance' | 'favorites'>(
    'project',
  );
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [showInitialLoadingState, setShowInitialLoadingState] = useState(false);
  const [isShareLinkCreateOpen, setIsShareLinkCreateOpen] = useState(false);
  const [editingShareLink, setEditingShareLink] = useState<ShareLink | null>(null);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [folderPickerSupported, setFolderPickerSupported] = useState(false);
  const [photoSizeById, setPhotoSizeById] = useState<Record<string, number>>({});
  const [favoritesTabs, setFavoritesTabs] = useState<FavoritesUserTab[]>([]);
  const [selectedFavoritesTabKey, setSelectedFavoritesTabKey] = useState<string | null>(null);
  const [selectedFavoritesSessionDetail, setSelectedFavoritesSessionDetail] =
    useState<SelectionSession | null>(null);
  const [hasLoadedFavorites, setHasLoadedFavorites] = useState(false);
  const [isLoadingSelectionRows, setIsLoadingSelectionRows] = useState(false);
  const [isLoadingSelectionDetail, setIsLoadingSelectionDetail] = useState(false);
  const [isMutatingSelectionSession, setIsMutatingSelectionSession] = useState(false);
  const [selectionSessionsError, setSelectionSessionsError] = useState<ErrorFeedback | null>(null);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [, startTabTransition] = useTransition();
  const gridRef = useRef<HTMLDivElement | null>(null);
  const photoUploaderRef = useRef<PhotoUploaderHandle | null>(null);
  const lastFailedShootingDateSaveRef = useRef<string | null>(null);
  const lastFailedPublicSortSaveRef = useRef<string | null>(null);
  const selectionSessionCacheRef = useRef<Map<string, SelectionSession>>(new Map());
  const selectionSessionInFlightRef = useRef<Map<string, Promise<SelectionSession>>>(new Map());

  // Use new hooks
  const pagination = usePagination({ pageSize: 100, syncWithUrl: true });
  const selection = useSelection<string>();

  const updateFilterQueryParams = useCallback(
    (updates: {
      search?: string | null;
      sortBy?: GalleryPhotoSortBy;
      order?: SortOrder;
      resetPage?: boolean;
    }) => {
      const nextParams = new URLSearchParams(searchParams);

      if (updates.search !== undefined) {
        if (updates.search) {
          nextParams.set('search', updates.search);
        } else {
          nextParams.delete('search');
        }
      }

      if (updates.sortBy !== undefined) {
        if (updates.sortBy === DEFAULT_SORT_BY) {
          nextParams.delete('sort_by');
        } else {
          nextParams.set('sort_by', updates.sortBy);
        }
      }

      if (updates.order !== undefined) {
        if (updates.order === DEFAULT_SORT_ORDER) {
          nextParams.delete('order');
        } else {
          nextParams.set('order', updates.order);
        }
      }

      if (updates.resetPage) {
        nextParams.set('page', '1');
      }

      if (nextParams.toString() !== searchParams.toString()) {
        setSearchParams(nextParams);
      }
    },
    [searchParams, setSearchParams],
  );

  useEffect(() => {
    setSearchInput(urlSearch);
  }, [urlSearch]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const input = document.createElement('input');
    input.type = 'file';
    setFolderPickerSupported('webkitdirectory' in input);
  }, []);

  const deferredSearchInput = useDeferredValue(searchInput);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      const normalizedSearch = deferredSearchInput.trim();
      if (normalizedSearch !== activeSearch) {
        updateFilterQueryParams({
          search: normalizedSearch || null,
          resetPage: true,
        });
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [deferredSearchInput, activeSearch, updateFilterQueryParams]);

  const {
    gallery,
    applyRotationResponse,
    refreshAfterRotation,
    photoUrls,
    shareLinks,
    isInitialLoading,
    isLoadingPhotos,
    isLoadingShareLinks,
    shareLinksError,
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
    handleDeleteGallery,
    handleDownloadGallery,
    handleDownloadSelectedPhotos,
    handleDownloadPhoto,
    handleRequestPublication,
    isPreparingPublication,
    handleSetCover,
    handleClearCover,
    handleCreateShareLink,
    handleUpdateShareLink,
    handleDeleteShareLink,
    handleRenamePhoto,
    handleRenameConfirm,
    handleDeletePhoto,
    handleSaveAppearanceSettings,
    handleDeleteMultiplePhotos: handleDeletePhotos, // Renamed to avoid name clash
  } = useGalleryActions({
    galleryId,
    parentProjectId: routeProjectId,
    filters: {
      search: activeSearch || undefined,
      sort_by: sortBy,
      order: sortOrder,
    },
    pagination,
  });

  const rotation = usePhotoRotation({
    galleryId,
    photos: photoUrls,
    pendingCount: gallery?.pending_rotation_count ?? 0,
    onUpdate: applyRotationResponse,
    onSaved: refreshAfterRotation,
  });
  const getRotationPreview = useRotationPreviews(rotation.photos);
  const rotatableSelection = [...selection.selectedIds].filter((id) => {
    const photo = rotation.getPhoto(id);
    return photo && canRotatePhoto(photo);
  });
  const hasPendingSelected = [...selection.selectedIds].some((id) => {
    const photo = rotation.getPhoto(id);
    return photo && isRotationPending(photo);
  });
  const hasPendingRotations = rotation.hasLocalEdits || (gallery?.pending_rotation_count ?? 0) > 0;

  const activeProjectId = gallery?.project_id ?? routeProjectId ?? null;

  const loadCoverPickerPhotos = useCallback(
    async ({ limit, offset }: { limit: number; offset: number }) => {
      const galleryData = await galleryService.getGallery(galleryId, {
        limit,
        offset,
        sort_by: DEFAULT_SORT_BY,
        order: DEFAULT_SORT_ORDER,
      });

      return {
        photos: galleryData.photos ?? [],
        total: galleryData.total_photos,
      };
    },
    [galleryId],
  );

  const loadProjectDetail = useCallback(async () => {
    if (!activeProjectId) {
      setProject(null);
      return;
    }

    try {
      const loadedProject = await projectService.getProject(activeProjectId);
      setProject(loadedProject);
    } catch (err) {
      console.error('Failed to load project detail for gallery page', err);
      setProject(null);
    }
  }, [activeProjectId]);

  useEffect(() => {
    void loadProjectDetail();
  }, [loadProjectDetail]);

  useEffect(() => {
    if (!gallery?.project_id) {
      return;
    }

    const canonicalProjectId = gallery.project_id;
    const canonicalPath = `/projects/${canonicalProjectId}/galleries/${gallery.id}`;
    const queryString = searchParams.toString();
    const canonicalUrl = queryString ? `${canonicalPath}?${queryString}` : canonicalPath;

    if (!routeProjectId) {
      navigate(canonicalUrl, { replace: true });
      return;
    }

    if (routeProjectId !== canonicalProjectId) {
      navigate(canonicalUrl, { replace: true });
    }
  }, [gallery?.id, gallery?.project_id, navigate, routeProjectId, searchParams]);

  const projectGalleries = useMemo(
    () =>
      [...(project?.galleries ?? [])].sort(
        (left, right) => (left.project_position ?? 0) - (right.project_position ?? 0),
      ),
    [project?.galleries],
  );

  const projectNavigation =
    project && projectGalleries.length > 1 ? (
      <div className="overflow-x-auto">
        <div className="flex min-w-max gap-1.5">
          {projectGalleries.map((projectGallery) => {
            const isActive = projectGallery.id === galleryId;
            return (
              <Link
                key={projectGallery.id}
                to={`/projects/${project.id}/galleries/${projectGallery.id}`}
                className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors ${
                  isActive
                    ? 'border-accent/50 bg-accent/10 text-accent'
                    : 'border-border/40 bg-surface text-text hover:border-accent/30'
                }`}
              >
                {projectGallery.name}
              </Link>
            );
          })}
        </div>
      </div>
    ) : null;

  const galleryHeaderSubtitle = project ? (
    <div className="flex min-w-0 items-center gap-2 text-sm text-muted">
      <span className="truncate">{gallery?.name || t('Untitled Gallery')}</span>
      <span aria-hidden>•</span>
      <span>{t('{count} galleries', { count: projectGalleries.length })}</span>
    </div>
  ) : null;

  useDocumentTitle(
    project?.name?.trim()
      ? t('{name} · Viewport', { name: project.name })
      : gallery?.name?.trim()
        ? t('{name} · Viewport', { name: gallery.name })
        : t('Gallery · Viewport'),
  );

  useEffect(() => {
    if (!gallery) {
      return;
    }

    setPublicSortByInput(gallery.public_sort_by ?? DEFAULT_PUBLIC_SORT_BY);
    setPublicSortOrderInput(gallery.public_sort_order ?? DEFAULT_PUBLIC_SORT_ORDER);
  }, [gallery]);

  const currentGalleryShootingDate = gallery?.shooting_date?.slice(0, 10) ?? '';
  const currentPublicSortBy = gallery?.public_sort_by ?? DEFAULT_PUBLIC_SORT_BY;
  const currentPublicSortOrder = gallery?.public_sort_order ?? DEFAULT_PUBLIC_SORT_ORDER;

  useEffect(() => {
    if (!gallery || isSavingShootingDate) {
      return;
    }

    if (shootingDateInput === currentGalleryShootingDate) {
      lastFailedShootingDateSaveRef.current = null;
      return;
    }

    const pendingShootingDate = shootingDateInput.trim();
    if (lastFailedShootingDateSaveRef.current === pendingShootingDate) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void (async () => {
        const isSaved = await handleSaveShootingDate(shootingDateInput);
        if (isSaved) {
          lastFailedShootingDateSaveRef.current = null;
          return;
        }

        lastFailedShootingDateSaveRef.current = pendingShootingDate;
      })();
    }, 350);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    gallery,
    isSavingShootingDate,
    shootingDateInput,
    currentGalleryShootingDate,
    handleSaveShootingDate,
  ]);

  useEffect(() => {
    if (!gallery || isSavingPublicSortSettings) {
      return;
    }

    if (
      publicSortByInput === currentPublicSortBy &&
      publicSortOrderInput === currentPublicSortOrder
    ) {
      lastFailedPublicSortSaveRef.current = null;
      return;
    }

    const pendingPublicSortKey = `${publicSortByInput}:${publicSortOrderInput}`;
    if (lastFailedPublicSortSaveRef.current === pendingPublicSortKey) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void (async () => {
        const isSaved = await handleSavePublicSortSettings(publicSortByInput, publicSortOrderInput);
        if (isSaved) {
          lastFailedPublicSortSaveRef.current = null;
          return;
        }

        lastFailedPublicSortSaveRef.current = pendingPublicSortKey;
      })();
    }, 250);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    gallery,
    isSavingPublicSortSettings,
    publicSortByInput,
    publicSortOrderInput,
    currentPublicSortBy,
    currentPublicSortOrder,
    handleSavePublicSortSettings,
  ]);

  const appearanceEditor = useModal<HTMLElement>();
  const closeAppearance = appearanceEditor.close;
  const downloadModal = useModal<OwnerDownloadTarget>();
  const downloadTarget = downloadModal.data;
  const openDownloadModal = downloadModal.open;
  const closeDownloadModal = downloadModal.close;
  const pendingLightboxDownload = useRef<OwnerDownloadTarget | null>(null);
  const currentGalleryId = useRef(galleryId);
  useLayoutEffect(() => {
    currentGalleryId.current = galleryId;
  }, [galleryId]);

  const { lightboxOpen, openLightbox, closeLightbox, renderLightbox } = usePhotoLightbox({
    onRotatePhoto: (index, direction) => rotation.rotate([photoUrls[index].id], direction),
    photoCardSelector: '[data-photo-card]',
    gridRef,
    onExited: () => {
      const target = pendingLightboxDownload.current;
      pendingLightboxDownload.current = null;
      if (target?.galleryId === currentGalleryId.current) openDownloadModal(target);
    },
  });

  useEffect(() => {
    closeAppearance();
  }, [galleryId, closeAppearance]);

  useEffect(() => {
    pendingLightboxDownload.current = null;
    closeDownloadModal();
    closeLightbox();
  }, [galleryId, routeProjectId, closeDownloadModal, closeLightbox]);

  const closeDownload = useCallback(() => {
    closeDownloadModal();
    if (downloadTarget?.kind !== 'photo' || !downloadTarget.fromLightbox ||
        downloadTarget.galleryId !== currentGalleryId.current) return;
    const index = photoUrls.findIndex((photo) => photo.id === downloadTarget.photoId);
    if (index !== -1) openLightbox(index);
  }, [closeDownloadModal, downloadTarget, openLightbox, photoUrls]);

  const requestPhotoDownload = useCallback((photoId: string, fromLightbox = false) => {
    const photo = photoUrls.find((item) => item.id === photoId);
    if (!photo) return;
    if (photo.media_type === 'video') {
      // The action already reports errors; a direct video click must not reject unhandled.
      void handleDownloadPhoto(photoId, { quality: 'original', includeVideos: true }).catch(() => {});
      return;
    }
    const target: OwnerDownloadTarget = { kind: 'photo', galleryId, photoId, fromLightbox };
    if (fromLightbox) {
      pendingLightboxDownload.current = target;
      closeLightbox();
    } else {
      openDownloadModal(target);
    }
  }, [photoUrls, galleryId, handleDownloadPhoto, closeLightbox, openDownloadModal]);

  const loadDownloadEstimate = useCallback((includeVideos: boolean) => {
    if (!downloadTarget || downloadTarget.galleryId !== galleryId)
      return Promise.reject(new Error('Download target is no longer available'));
    if (downloadTarget.kind === 'photo')
      return photoService.estimatePhotoDownload(galleryId, downloadTarget.photoId);
    if (downloadTarget.kind === 'selected')
      return photoService.estimateSelectedDownload(galleryId, [...downloadTarget.photoIds], includeVideos);
    return photoService.estimateGalleryDownload(galleryId, includeVideos);
  }, [downloadTarget, galleryId]);

  const executeDownload = useCallback(async (options: DownloadOptions, wait: ZipWait) => {
    if (!downloadTarget || downloadTarget.galleryId !== currentGalleryId.current)
      throw new Error('Download target is no longer available');
    if (downloadTarget.kind === 'photo') return handleDownloadPhoto(downloadTarget.photoId, options);
    if (downloadTarget.kind === 'selected')
      return handleDownloadSelectedPhotos(new Set(downloadTarget.photoIds), options, wait);
    return handleDownloadGallery(options, wait);
  }, [downloadTarget, handleDownloadPhoto, handleDownloadSelectedPhotos, handleDownloadGallery]);

  // Derived state
  const isPageModalOpen =
    appearanceEditor.isOpen ||
    lightboxOpen ||
    downloadModal.isOpen ||
    renameModal.isOpen ||
    isShareLinkCreateOpen ||
    Boolean(editingShareLink) ||
    isConfirmationOpen ||
    isUploadModalOpen;

  const handleDropZoneFilesAccepted = useCallback((files: File[]) => {
    if (!photoUploaderRef.current) {
      return 0;
    }

    return photoUploaderRef.current.handleExternalFiles(files);
  }, []);

  // Consume files queued by the Project page's "Upload folder" flow once the
  // uploader is ready. The queue is cleared on first read, so the StrictMode
  // double-invocation (and any later re-run) is a no-op. The uploader ref may
  // not be attached on the very first pass, so poll briefly before giving up.
  useEffect(() => {
    if (!gallery) return;
    const pending = consumePendingFiles(galleryId);
    if (pending.length === 0) return;

    let attempts = 0;
    const interval = window.setInterval(() => {
      attempts += 1;
      if (photoUploaderRef.current) {
        window.clearInterval(interval);
        photoUploaderRef.current.handleExternalFiles(pending);
        return;
      }
      if (attempts >= 50) {
        window.clearInterval(interval);
        clearPendingFiles(galleryId);
      }
    }, 100);
    return () => window.clearInterval(interval);
  }, [gallery, galleryId]);

  const areAllOnPageSelected =
    photoUrls.length > 0 && photoUrls.every((p) => selection.isSelected(p.id));

  useEffect(() => {
    if (photoUrls.length === 0) {
      return;
    }

    setPhotoSizeById((prev) => {
      const next = { ...prev };
      for (const photo of photoUrls) {
        next[photo.id] = photo.file_size || 0;
      }
      return next;
    });
  }, [photoUrls]);

  const selectedSizeBytes = useMemo(() => {
    if (selection.selectedIds.size === 0) {
      return 0;
    }

    return Array.from(selection.selectedIds).reduce(
      (total, photoId) => total + (photoSizeById[photoId] || 0),
      0,
    );
  }, [photoSizeById, selection.selectedIds]);

  const photoThumbnailById = useMemo(
    () =>
      Object.fromEntries(
        photoUrls.map((photo) => [photo.id, photo.thumbnail_url] as const),
      ) as Record<string, string>,
    [photoUrls],
  );

  const favoritesSessionCount = favoritesTabs.reduce((sum, tab) => sum + tab.sessionCount, 0);
  const isFavoritesTabVisible = useMemo(
    () => shareLinks.some((shareLink) => shareLink.selection_summary?.is_enabled),
    [shareLinks],
  );
  const favoritesSummarySessionCount = useMemo(
    () =>
      shareLinks.reduce(
        (sum, shareLink) => sum + (shareLink.selection_summary?.total_sessions ?? 0),
        0,
      ),
    [shareLinks],
  );
  const favoritesTabSessionCount = hasLoadedFavorites
    ? favoritesSessionCount
    : favoritesSummarySessionCount;
  const selectedFavoritesTab = useMemo(
    () => favoritesTabs.find((tab) => tab.key === selectedFavoritesTabKey) ?? null,
    [favoritesTabs, selectedFavoritesTabKey],
  );

  useEffect(() => {
    if (!isFavoritesTabVisible && activeContentTab === 'favorites') {
      setActiveContentTab('project');
    }
  }, [activeContentTab, isFavoritesTabVisible]);

  const fetchSelectionRows = useCallback(async () => {
    if (!galleryId) return;
    setIsLoadingSelectionRows(true);
    setSelectionSessionsError(null);
    try {
      const rows = await shareLinkService.getGallerySelections(galleryId);
      const shareLinksById = new Map(shareLinks.map((shareLink) => [shareLink.id, shareLink]));
      const detailResponses = await Promise.all(
        rows
          .filter((row) => row.selected_count > 0)
          .map(async (row) => {
            const detail = await shareLinkService.getOwnerSelectionDetail(row.sharelink_id);
            return { row, detail };
          }),
      );

      const tabByUserKey = new Map<string, FavoritesUserTab>();
      for (const { row, detail } of detailResponses) {
        for (const session of detail.sessions) {
          if (session.selected_count <= 0) {
            continue;
          }
          const identityParts = [
            (session.client_name || '').trim().toLowerCase(),
            session.client_email?.trim().toLowerCase() || '',
            session.client_phone?.trim() || '',
          ];
          const identityKey = identityParts.some(Boolean) ? identityParts.join('|') : null;
          const userIdentityKey = identityKey ?? `${row.sharelink_id}:${session.id}`;
          const userTabKey = createFavoritesUserTabKey(userIdentityKey);
          const shareLink = shareLinksById.get(row.sharelink_id);
          const nextTab: FavoritesUserTab = {
            key: userTabKey,
            shareLinkId: row.sharelink_id,
            sessionId: session.id,
            clientName: session.client_name || t('Unnamed client'),
            status: session.status,
            selectedCount: session.selected_count,
            sessionCount: 1,
            shareLinkLabel: shareLink?.label || row.sharelink_label || null,
            updatedAt: session.updated_at,
          };
          const existing = tabByUserKey.get(userIdentityKey);
          if (!existing) {
            tabByUserKey.set(userIdentityKey, nextTab);
            continue;
          }
          const isNewer = Date.parse(nextTab.updatedAt) > Date.parse(existing.updatedAt);
          tabByUserKey.set(
            userIdentityKey,
            isNewer
              ? { ...nextTab, sessionCount: existing.sessionCount + 1 }
              : { ...existing, sessionCount: existing.sessionCount + 1 },
          );
        }
      }
      const tabs = Array.from(tabByUserKey.values()).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );

      setFavoritesTabs(tabs);
      setSelectedFavoritesTabKey((current) => {
        if (current && tabs.some((tab) => tab.key === current)) return current;
        return tabs[0]?.key ?? null;
      });
    } catch (err) {
      setSelectionSessionsError(apiErrorFeedback(err, 'Failed to load favorites'));
    } finally {
      setIsLoadingSelectionRows(false);
    }
  }, [galleryId, shareLinks]);

  const getSelectionSessionDetail = useCallback(
    async (shareLinkId: string, sessionId: string, force = false): Promise<SelectionSession> => {
      const cacheKey = createSelectionSessionCacheKey(shareLinkId, sessionId);

      if (!force) {
        const cached = selectionSessionCacheRef.current.get(cacheKey);
        if (cached) {
          return cached;
        }
      }

      const inFlight = selectionSessionInFlightRef.current.get(cacheKey);
      if (inFlight && !force) {
        return inFlight;
      }

      const request = shareLinkService
        .getOwnerSelectionSessionDetail(shareLinkId, sessionId)
        .then((detail) => {
          selectionSessionCacheRef.current.set(cacheKey, detail);
          return detail;
        })
        .finally(() => {
          selectionSessionInFlightRef.current.delete(cacheKey);
        });

      selectionSessionInFlightRef.current.set(cacheKey, request);
      return request;
    },
    [],
  );

  const fetchSelectionSessionDetail = useCallback(
    async (
      shareLinkId: string,
      sessionId: string,
      options?: { silent?: boolean; force?: boolean },
    ) => {
      const { silent = false, force = false } = options ?? {};
      const cacheKey = createSelectionSessionCacheKey(shareLinkId, sessionId);
      const cached = !force ? selectionSessionCacheRef.current.get(cacheKey) : null;

      if (cached) {
        if (!silent) {
          setSelectedFavoritesSessionDetail(cached);
          setSelectionSessionsError(null);
        }
        return cached;
      }

      if (!silent) {
        setIsLoadingSelectionDetail(true);
        setSelectionSessionsError(null);
      }

      try {
        const detail = await getSelectionSessionDetail(shareLinkId, sessionId, force);
        if (!silent) {
          setSelectedFavoritesSessionDetail(detail);
        }
        return detail;
      } catch (err) {
        if (!silent) {
          setSelectedFavoritesSessionDetail(null);
          setSelectionSessionsError(apiErrorFeedback(err, 'Failed to load favorites session'));
        }
        return null;
      } finally {
        if (!silent) {
          setIsLoadingSelectionDetail(false);
        }
      }
    },
    [getSelectionSessionDetail],
  );

  useEffect(() => {
    // Determine if this is the initial load (no gallery data yet)
    const isInitial = gallery === null;
    fetchGalleryDetails(pagination.page, isInitial, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagination.page, galleryId, activeSearch, sortBy, sortOrder]);

  useEffect(() => {
    setFavoritesTabs([]);
    setSelectedFavoritesTabKey(null);
    setSelectedFavoritesSessionDetail(null);
    setSelectionSessionsError(null);
    setHasLoadedFavorites(false);
    selectionSessionCacheRef.current.clear();
    selectionSessionInFlightRef.current.clear();
  }, [shareLinks]);

  useEffect(() => {
    if (activeContentTab !== 'favorites') {
      return;
    }
    if (
      !isFavoritesTabVisible ||
      shareLinks.length === 0 ||
      hasLoadedFavorites ||
      isLoadingSelectionRows
    ) {
      return;
    }
    setHasLoadedFavorites(true);
    void fetchSelectionRows();
  }, [
    activeContentTab,
    fetchSelectionRows,
    hasLoadedFavorites,
    isFavoritesTabVisible,
    isLoadingSelectionRows,
    shareLinks.length,
  ]);

  useEffect(() => {
    if (activeContentTab !== 'favorites' || !selectedFavoritesTab) {
      setSelectedFavoritesSessionDetail(null);
      return;
    }
    void fetchSelectionSessionDetail(
      selectedFavoritesTab.shareLinkId,
      selectedFavoritesTab.sessionId,
    );
  }, [activeContentTab, fetchSelectionSessionDetail, selectedFavoritesTab]);

  useEffect(() => {
    if (activeContentTab !== 'favorites' || !selectedFavoritesTab || favoritesTabs.length < 2) {
      return;
    }

    const currentIndex = favoritesTabs.findIndex((tab) => tab.key === selectedFavoritesTab.key);
    if (currentIndex === -1) {
      return;
    }

    const prefetchCandidate = favoritesTabs[currentIndex + 1] ?? favoritesTabs[currentIndex - 1];
    if (!prefetchCandidate) {
      return;
    }

    void fetchSelectionSessionDetail(prefetchCandidate.shareLinkId, prefetchCandidate.sessionId, {
      silent: true,
    });
  }, [activeContentTab, favoritesTabs, fetchSelectionSessionDetail, selectedFavoritesTab]);

  const handleSelectContentTab = useCallback(
    (tab: 'project' | 'appearance' | 'favorites') => {
      startTabTransition(() => {
        setActiveContentTab(tab);
      });
    },
    [startTabTransition],
  );

  const handleSelectFavoritesTab = useCallback(
    (key: string) => {
      startTabTransition(() => {
        setSelectedFavoritesTabKey(key);
      });
    },
    [startTabTransition],
  );

  const handleCloseSelectionSession = useCallback(async () => {
    if (!selectedFavoritesTab) return;
    setIsMutatingSelectionSession(true);
    setSelectionSessionsError(null);
    try {
      await shareLinkService.closeOwnerSelectionSession(
        selectedFavoritesTab.shareLinkId,
        selectedFavoritesTab.sessionId,
      );
      await fetchSelectionRows();
      await fetchSelectionSessionDetail(
        selectedFavoritesTab.shareLinkId,
        selectedFavoritesTab.sessionId,
        { force: true },
      );
    } catch (err) {
      setSelectionSessionsError(apiErrorFeedback(err, 'Failed to close favorites list'));
    } finally {
      setIsMutatingSelectionSession(false);
    }
  }, [fetchSelectionRows, fetchSelectionSessionDetail, selectedFavoritesTab]);

  const handleReopenSelectionSession = useCallback(async () => {
    if (!selectedFavoritesTab) return;
    setIsMutatingSelectionSession(true);
    setSelectionSessionsError(null);
    try {
      await shareLinkService.reopenOwnerSelectionSession(
        selectedFavoritesTab.shareLinkId,
        selectedFavoritesTab.sessionId,
      );
      await fetchSelectionRows();
      await fetchSelectionSessionDetail(
        selectedFavoritesTab.shareLinkId,
        selectedFavoritesTab.sessionId,
        { force: true },
      );
    } catch (err) {
      setSelectionSessionsError(apiErrorFeedback(err, 'Failed to reopen favorites list'));
    } finally {
      setIsMutatingSelectionSession(false);
    }
  }, [fetchSelectionRows, fetchSelectionSessionDetail, selectedFavoritesTab]);

  useEffect(() => {
    if (!isInitialLoading) {
      setShowInitialLoadingState(false);
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setShowInitialLoadingState(true);
    }, 220);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [isInitialLoading]);

  // Handler for toggling photo selection
  const handleTogglePhotoSelection = (photoId: string, isShiftKey: boolean = false) => {
    if (isShiftKey) {
      const photoIds = photoUrls.map((p) => p.id);
      selection.selectRange(photoId, photoIds);
    } else {
      selection.toggle(photoId);
    }
  };

  // Handler for selecting all photos on current page
  const handleSelectAllPhotos = useCallback(() => {
    if (areAllOnPageSelected) {
      const pagePhotoIds = photoUrls.map((p) => p.id);
      pagePhotoIds.forEach((id) => selection.deselect(id));
    } else {
      selection.selectMultiple(photoUrls.map((p) => p.id));
    }
  }, [areAllOnPageSelected, photoUrls, selection]);

  useEffect(() => {
    if (appearanceEditor.isOpen) return;
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }

      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName;
      const isTypingTarget =
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT' ||
        Boolean(target?.isContentEditable);

      const searchElement = document.getElementById(SEARCH_INPUT_ID) as HTMLInputElement | null;
      const isSearchFocused = searchElement === document.activeElement;

      if (
        !isTypingTarget &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key === '/'
      ) {
        event.preventDefault();
        setSearchOpen(true);
        searchElement?.focus();
        searchElement?.select();
        return;
      }

      if (
        !isTypingTarget &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'f'
      ) {
        event.preventDefault();
        window.dispatchEvent(new Event('gallery:open-public-sort'));
        return;
      }

      if (event.key === 'Escape' && !isSelectionMode && searchInput.trim().length > 0) {
        if (!isTypingTarget || isSearchFocused) {
          event.preventDefault();
          setSearchInput('');
          updateFilterQueryParams({ search: null, resetPage: true });
          if (isSearchFocused) {
            searchElement?.blur();
          }
        }
      }
    };

    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [appearanceEditor.isOpen, isSelectionMode, searchInput, updateFilterQueryParams]);

  useEffect(() => {
    if (appearanceEditor.isOpen || !isSelectionMode) {
      return;
    }

    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }

      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName;
      const isTypingTarget =
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (isTypingTarget) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        selection.clear();
        setIsSelectionMode(false);
        return;
      }

      const isSelectAllShortcut =
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'a';

      if (isSelectAllShortcut) {
        event.preventDefault();
        handleSelectAllPhotos();
      }
    };

    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [appearanceEditor.isOpen, isSelectionMode, handleSelectAllPhotos, selection]);

  // Handler for deleting multiple photos
  const handleDeleteMultiplePhotosWrapper = () => {
    handleDeletePhotos(selection.selectedIds, () => {
      selection.clear();
      setIsSelectionMode(false);
    });
  };

  const handleDownloadSelectedPhotosWrapper = () => {
    if (selection.selectedIds.size > 0)
      openDownloadModal({ kind: 'selected', galleryId, photoIds: [...selection.selectedIds] });
  };

  const handleToggleSelectionMode = () => {
    if (isSelectionMode) {
      selection.clear();
      setIsSelectionMode(false);
    } else {
      setIsSelectionMode(true);
    }
  };

  // Photo modal handlers
  const openPhoto = (index: number) => {
    if (!isSelectionMode) {
      openLightbox(index);
    } else {
      // In selection mode, clicking a photo toggles selection
      const photo = photoUrls[index];
      if (photo) {
        handleTogglePhotoSelection(photo.id);
      }
    }
  };

  if (isInitialLoading && showInitialLoadingState) {
    return <GalleryInitialLoadingState />;
  }

  if (isInitialLoading) {
    return null;
  }

  if (error && !gallery) {
    return (
      <GalleryLoadErrorState
        error={error}
        onRetry={() => fetchGalleryDetails(pagination.page, true)}
      />
    );
  }

  if (!gallery) {
    return <GalleryNotFoundState />;
  }

  const contentTabClassName = ({ selected }: { selected: boolean }): string =>
    `inline-flex h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-2xl border px-5 text-sm font-semibold transition-all duration-200 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface ${
      selected
        ? 'border-accent/60 bg-accent/12 text-accent shadow-[0_0_0_1px_rgba(56,189,248,0.08),0_12px_24px_-18px_rgba(56,189,248,0.9)]'
        : 'border-border/70 bg-surface/70 text-text hover:border-accent/35 hover:text-text'
    }`;

  const contentTabItems = [
    {
      key: 'project' as const,
      tabClassName: contentTabClassName,
      tab: t('Photos'),
      panel: (
        <div className="space-y-8">
          <GalleryPhotoSection
            rotation={{
              rotatableCount: rotatableSelection.length,
              hasPendingSelected,
              getPreview: getRotationPreview,
            }}
            pagination={pagination}
            gridRef={gridRef}
            photoUploaderRef={photoUploaderRef}
            state={{
              photoUrls: rotation.photos,
              isLoadingPhotos,
              activeSearchTerm: activeSearch || undefined,
              uploadError,
              actionInfo,
              error,
              isSelectionMode,
              isDownloadingZip,
            }}
            selection={{
              areAllOnPageSelected,
              selectionCount: selection.count,
              selectedSizeBytes,
              hasSelection: selection.hasSelection,
              isPhotoSelected: (id: string) => selection.isSelected(id),
              isCoverPhoto: (photoId: string | null | undefined) =>
                gallery.cover_photo_id === photoId,
            }}
            actions={{
              onDismissUploadError: () => setUploadError(''),
              onDismissActionInfo: () => setActionInfo(''),
              onDismissError: clearError,
              onTogglePhotoSelection: handleTogglePhotoSelection,
              onOpenPhoto: openPhoto,
              onSetCover: handleSetCover,
              onClearCover: handleClearCover,
              onRenamePhoto: handleRenamePhoto,
              onDownloadPhoto: (photoId) => requestPhotoDownload(photoId),
              onDeletePhoto: handleDeletePhoto,
              onDownloadSelectedPhotos: handleDownloadSelectedPhotosWrapper,
              onClearSearch: () => {
                setSearchInput('');
                updateFilterQueryParams({ search: null, resetPage: true });
              },
              onSelectAllPhotos: handleSelectAllPhotos,
              onCancelSelection: () => {
                selection.clear();
                setIsSelectionMode(false);
              },
              onDeleteMultiplePhotos: handleDeleteMultiplePhotosWrapper,
              onRotatePhoto: (id, direction) => rotation.rotate([id], direction),
              onRotateSelected: (direction) => rotation.rotate(rotatableSelection, direction),
            }}
          />

          <ShareLinksSection
            shareLinks={shareLinks}
            isLoading={isLoadingShareLinks}
            error={shareLinksError}
            onRetry={fetchShareLinks}
            isCreatingLink={isCreatingLink}
            onCreateLink={() => setIsShareLinkCreateOpen(true)}
            onEditLink={(link) => setEditingShareLink(link)}
            onOpenLinkAnalytics={(linkId) => navigate(`/share-links/${linkId}`)}
            onOpenDashboard={() => navigate('/share-links')}
            onDeleteLink={handleDeleteShareLink}
          />
        </div>
      ),
    },
    {
      key: 'appearance' as const,
      tabClassName: contentTabClassName,
      tab: t('Appearance'),
      panel: gallery.id === galleryId && (
        <GalleryAppearanceSection
          gallery={gallery}
          editor={appearanceEditor}
          onLoadCoverPhotos={loadCoverPickerPhotos}
          onSaveAppearance={async patch => toAppearanceDraft(await handleSaveAppearanceSettings(patch))}
        />
      ),
    },
    {
      key: 'favorites' as const,
      tabClassName: contentTabClassName,
      tab: t('Favorites ({favoritesTabSessionCount})', { favoritesTabSessionCount }),
      panel: (
        <GallerySelectionSessionsPanel
          userTabs={favoritesTabs}
          selectedUserTabKey={selectedFavoritesTabKey}
          selectedSession={selectedFavoritesSessionDetail}
          thumbnailByPhotoId={photoThumbnailById}
          isLoadingRows={isLoadingSelectionRows}
          isLoadingDetail={isLoadingSelectionDetail}
          isMutating={isMutatingSelectionSession}
          error={localizeError(selectionSessionsError)}
          onSelectUserTab={handleSelectFavoritesTab}
          onCloseSession={() => {
            void handleCloseSelectionSession();
          }}
          onReopenSession={() => {
            void handleReopenSelectionSession();
          }}
          onRefresh={() => {
            void fetchSelectionRows();
          }}
        />
      ),
    },
  ];

  return (
    <GalleryDropZone onFilesAccepted={handleDropZoneFilesAccepted} disabled={isPageModalOpen}>
      <PhotoUploader
        ref={photoUploaderRef}
        galleryId={galleryId}
        projectId={gallery.project_id}
        galleryName={gallery.name || galleryId}
        onUploadComplete={handleUploadComplete}
        existingFilenames={photoUrls.map((photo) => photo.filename)}
        showDropzone={false}
        onModalStateChange={setIsUploadModalOpen}
      />
      <div
        className="relative min-h-screen"
        aria-label={isSelectionMode ? t('Selection mode active') : undefined}
      >
        <div className="space-y-4">
          {/* Gallery Header */}
          <GalleryHeader
            gallery={gallery}
            title={gallery.name || undefined}
            subtitle={galleryHeaderSubtitle}
            backTo={project ? `/projects/${project.id}` : undefined}
            backLabel={project ? t('Back to Project') : undefined}
            projectNavigation={projectNavigation}
            settingsHref={project ? `/projects/${project.id}` : undefined}
            visiblePhotoCount={photoUrls.length}
            totalPhotoCount={pagination.total}
            isLoadingPhotos={isLoadingPhotos}
            shootingDateInput={shootingDateInput}
            onShootingDateChange={setShootingDateInput}
            isSavingShootingDate={isSavingShootingDate}
            publicSortBy={publicSortByInput}
            publicSortOrder={publicSortOrderInput}
            onPublicSortChange={({
              sortBy: nextSortBy,
              sortOrder: nextSortOrder,
            }: {
              sortBy: GalleryPhotoSortBy;
              sortOrder: SortOrder;
            }) => {
              setPublicSortByInput(nextSortBy);
              setPublicSortOrderInput(nextSortOrder);
            }}
            isSavingPublicSortSettings={isSavingPublicSortSettings}
            searchValue={searchInput}
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onDeleteGallery={handleDeleteGallery}
            onAddPhotos={() => photoUploaderRef.current?.openFilePicker()}
            onAddFolder={
              folderPickerSupported ? () => photoUploaderRef.current?.openFolderPicker() : undefined
            }
            onDownloadGallery={gallery.photo_count > 0 ? () => openDownloadModal({ kind: 'all', galleryId }) : undefined}
            onPreparePublication={
              gallery.photo_count > 0 ? () => void handleRequestPublication() : undefined
            }
            isPreparingPublication={isPreparingPublication}
            onToggleSelectionMode={photoUrls.length > 0 ? handleToggleSelectionMode : undefined}
            isSelectionMode={isSelectionMode}
            isDownloadingZip={isDownloadingZip}
            hasPendingRotations={hasPendingRotations}
            onCreateShareLink={() => setIsShareLinkCreateOpen(true)}
            isCreatingShareLink={isCreatingLink}
            shareLinkCount={shareLinks.length}
            onSearchChange={setSearchInput}
            onSortChange={({
              sortBy: nextSortBy,
              sortOrder: nextSortOrder,
            }: {
              sortBy: GalleryPhotoSortBy;
              sortOrder: SortOrder;
            }) => {
              updateFilterQueryParams({
                sortBy: nextSortBy,
                order: nextSortOrder,
                resetPage: true,
              });
            }}
          />

          <AppTabs
            items={
              isFavoritesTabVisible
                ? contentTabItems
                : contentTabItems.filter((item) => item.key !== 'favorites')
            }
            selectedKey={activeContentTab}
            onChange={handleSelectContentTab}
            listClassName="flex items-center gap-2 overflow-x-auto px-1 pt-1"
            panelsClassName="mt-3"
          />
        </div>

        {/* Lightbox */}
        {renderLightbox(
          rotation.photos.map((photo) => {
            const preview = getRotationPreview(photo);
            const swapDimensions =
              preview &&
              normalizeRotation((photo.requested_rotation ?? 0) - (photo.rotation ?? 0)) % 180 !==
                0;
            return {
              src: preview ?? (isRotationPending(photo) ? photo.thumbnail_url : photo.url),
              thumbnailSrc: preview ?? photo.thumbnail_url,
              width: swapDimensions ? photo.height : photo.width,
              height: swapDimensions ? photo.width : photo.height,
              canRotate: canRotatePhoto(photo),
              publicationReady:
                photo.media_type !== 'video' && photo.publication_state === 'ready',
              rotationPending: isRotationPending(photo),
              previewRotation:
                isRotationPending(photo) && !preview
                  ? normalizeRotation((photo.requested_rotation ?? 0) - (photo.rotation ?? 0))
                  : 0,
              alt: photo.filename,
              download: !isRotationPending(photo),
              downloadFilename: photo.filename,
              media_type: photo.media_type,
              playback_url: photo.playback_url,
              duration_ms: photo.duration_ms,
              onDownload: () => {
                requestPhotoDownload(photo.id, true);
              },
            };
          }),
          pagination.total,
        )}

        <DownloadOptionsDialog
          key={`${routeProjectId}|${galleryId}`}
          open={downloadModal.isOpen && downloadTarget?.galleryId === galleryId}
          title={downloadTarget?.kind === 'photo' ? t('Download photo') : t('Download photos')}
          isArchive={downloadTarget?.kind !== 'photo'}
          onClose={closeDownload}
          loadEstimate={loadDownloadEstimate}
          onDownload={executeDownload}
          isDemo={isDemoModeEnabled()}
        />

        {/* Photo Rename Modal */}
        <AnimatePresence>
          {renameModal.isOpen && (
            <PhotoRenameModal
              isOpen={renameModal.isOpen}
              onClose={renameModal.close}
              currentFilename={renameModal.data?.filename || ''}
              onRename={handleRenameConfirm}
            />
          )}
        </AnimatePresence>

        <AnimatePresence>
          {gallery ? (
            <ShareLinkSettingsModal
              isOpen={isShareLinkCreateOpen}
              mode="create"
              galleryName={gallery.name}
              onClose={() => setIsShareLinkCreateOpen(false)}
              onCreate={handleCreateShareLink}
              onSaveSelectionConfig={(shareLinkId, payload) =>
                shareLinkService.updateOwnerSelectionConfig(galleryId, shareLinkId, payload)
              }
              onManageCreated={(shareLinkId) => navigate(`/share-links/${shareLinkId}`)}
            />
          ) : null}
        </AnimatePresence>

        <AnimatePresence>
          {editingShareLink ? (
            <ShareLinkEditorModal
              isOpen={Boolean(editingShareLink)}
              link={editingShareLink}
              onClose={() => setEditingShareLink(null)}
              onSave={(payload) => handleUpdateShareLink(editingShareLink.id, payload)}
            />
          ) : null}
        </AnimatePresence>

        {/* Confirmation Modal */}
        {ConfirmModal}
      </div>
    </GalleryDropZone>
  );
};
