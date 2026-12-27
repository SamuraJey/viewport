import { CalendarField } from '../components/ui/CalendarField';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { FolderPlus, ListChecks, LoaderCircle, PencilLine } from 'lucide-react';
import { ProjectOverview } from '../components/project-page/ProjectOverview';
import { ShareLinksSection } from '../components/gallery/ShareLinksSection';
import { AppDialog, AppDialogDescription, AppDialogTitle } from '../components/ui/AppDialog';
import { AppTabs } from '../components/ui/AppTabs';
import { GALLERY_NAME_MAX_LENGTH } from '../constants/gallery';
import { filterTopLevelFiles, isSupportedUploadFile } from '../features/upload/intake';
import { ShareLinkEditorModal } from '../components/share-links/ShareLinkEditorModal';
import { ShareLinkSettingsModal } from '../components/share-links/ShareLinkSettingsModal';
import { useConfirmation } from '../features/confirmation/useConfirmation';
import { handleApiError } from '../lib/errorHandling';
import { galleryService } from '../services/galleryService';
import { projectService } from '../services/projectService';
import { shareLinkService } from '../services/shareLinkService';
import type {
  Gallery,
  ProjectDetail,
  ProjectGallerySummary,
  ShareLink,
} from '../types';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useModal } from '../hooks/useModal';
import { toAppearanceDraft } from '../features/appearance/style';
import { usePendingAction } from '../features/commands/usePendingAction';
import { enqueuePendingFiles } from '../features/upload/pendingFilesQueue';
import { toast } from 'sonner';

import type { GalleryDraft } from '../components/project-page/types';
import { buildGalleryDraft, toDateInputValue } from '../components/project-page/utils';
import { ProjectGalleriesPanel } from '../components/project-page/components/ProjectGalleriesPanel';
import { applyProjectGalleryOrder } from '../components/project-page/projectGalleryDnd';
import { ProjectAppearanceSection } from '../components/appearance/ProjectAppearanceSection';
import { ProjectPageSkeleton } from '../components/project-page/ProjectPageSkeleton';
import { t } from '../i18n';

export const ProjectPage = () => {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  const navigate = useNavigate();
  const { openConfirm, ConfirmModal } = useConfirmation();
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [shareLinks, setShareLinks] = useState<ShareLink[]>([]);
  const [warningShareLinks, setWarningShareLinks] = useState<ShareLink[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [isGalleryDialogOpen, setIsGalleryDialogOpen] = useState(false);
  const [galleryDraft, setGalleryDraft] = useState<GalleryDraft>(() => buildGalleryDraft());
  const [isCreatingGallery, setIsCreatingGallery] = useState(false);
  const [isCreatingShareLink, setIsCreatingShareLink] = useState(false);
  const [isShareLinkCreateOpen, setIsShareLinkCreateOpen] = useState(false);
  const [editingShareLink, setEditingShareLink] = useState<ShareLink | null>(null);
  const [isUpdatingGallery, setIsUpdatingGallery] = useState<string | null>(null);
  const [isReorderingGallery, setIsReorderingGallery] = useState<string | null>(null);
  const [galleryOrderAnnouncement, setGalleryOrderAnnouncement] = useState('');
  const [sharingGallery, setSharingGallery] = useState<Gallery | null>(null);
  const [isProjectRenameDialogOpen, setIsProjectRenameDialogOpen] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState('');
  const [isRenamingProject, setIsRenamingProject] = useState(false);
  const [renameGalleryId, setRenameGalleryId] = useState<string | null>(null);
  const [isRenamingGallery, setIsRenamingGallery] = useState(false);
  const appearanceEditor = useModal<HTMLElement>();
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const [folderPickerSupported] = useState(() => {
    if (typeof document === 'undefined') return false;
    const input = document.createElement('input');
    return 'webkitdirectory' in input;
  });
  const [isUploadingFolder, setUploadingFolder] = useState(false);
  const [isPreparingPublication, setIsPreparingPublication] = useState(false);
  const projectNameInputRef = useRef<HTMLInputElement | null>(null);
  const activeProjectIdRef = useRef(projectId);
  const projectLoadRequestIdRef = useRef(0);
  const galleryReorderRequestIdRef = useRef(0);
  const activeGalleryOrderRef = useRef<string[] | null>(null);

  const [activeTab, setActiveTab] = useState<'galleries' | 'appearance'>('galleries');

  // Reset per-project state during render when navigating between projects,
  // so the stale project payload never flashes before effects run.
  const [lastProjectId, setLastProjectId] = useState(projectId);
  if (lastProjectId !== projectId) {
    setLastProjectId(projectId);
    setProject(null);
    setShareLinks([]);
    setWarningShareLinks([]);
    setError('');
    setIsLoading(true);
    appearanceEditor.close();
    setActiveTab('galleries');
    setIsReorderingGallery(null);
  }

  useEffect(() => {
    activeProjectIdRef.current = projectId;
    projectLoadRequestIdRef.current += 1;
    galleryReorderRequestIdRef.current += 1;
    activeGalleryOrderRef.current = null;
  }, [projectId]);

  const loadProject = useCallback(async () => {
    if (!projectId) return;
    const requestId = ++projectLoadRequestIdRef.current;
    setIsLoading(true);
    try {
      setError('');
      const [projectResponse, links, warningLinks] = await Promise.all([
        projectService.getProject(projectId),
        shareLinkService.getProjectShareLinks(projectId),
        shareLinkService.getProjectWarningShareLinks(projectId),
      ]);
      if (requestId !== projectLoadRequestIdRef.current) return;

      const preferredGalleryOrder = activeGalleryOrderRef.current;
      setProject(
        preferredGalleryOrder
          ? applyProjectGalleryOrder(projectResponse, preferredGalleryOrder)
          : projectResponse,
      );
      setShareLinks(links);
      setWarningShareLinks(warningLinks);
    } catch (err) {
      if (requestId === projectLoadRequestIdRef.current) {
        setError(t(handleApiError(err).message) || t('Failed to load project'));
      }
    } finally {
      if (requestId === projectLoadRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void loadProject();
    });
    return () => {
      cancelled = true;
    };
  }, [loadProject]);

  useDocumentTitle(project?.name ? t('{name} · Project · Viewport', { name: project.name }) : t('Project · Viewport'));

  const buildSelectionWarningSummary = useCallback((links: ShareLink[]) => {
    const affectedLinks = links.filter((link) => {
      const summary = link.selection_summary;
      return Boolean(
        summary && (summary.in_progress_sessions > 0 || summary.submitted_sessions > 0),
      );
    });

    const inProgressSessions = affectedLinks.reduce(
      (sum, link) => sum + (link.selection_summary?.in_progress_sessions ?? 0),
      0,
    );
    const submittedSessions = affectedLinks.reduce(
      (sum, link) => sum + (link.selection_summary?.submitted_sessions ?? 0),
      0,
    );

    return {
      affectedLinks,
      inProgressSessions,
      submittedSessions,
      totalSensitiveSessions: inProgressSessions + submittedSessions,
      hasSensitiveSessions: affectedLinks.length > 0,
    };
  }, []);

  const projectSelectionWarningSummary = useMemo(
    () => buildSelectionWarningSummary(shareLinks),
    [buildSelectionWarningSummary, shareLinks],
  );

  const deleteProjectSelectionWarningSummary = useMemo(
    () => buildSelectionWarningSummary(warningShareLinks),
    [buildSelectionWarningSummary, warningShareLinks],
  );

  const buildSelectionWarningLabel = useCallback(
    (
      summary: {
        affectedLinks: ShareLink[];
        totalSensitiveSessions: number;
        hasSensitiveSessions: boolean;
      },
      linkKind: 'project' | 'share',
    ) => {
      if (!summary.hasSensitiveSessions) {
        return '';
      }

      const sessionCount = summary.totalSensitiveSessions;
      const sessions = sessionCount === 1
        ? t('{count} active/submitted selection session', { count: sessionCount })
        : t('{count} active/submitted selection sessions', { count: sessionCount });
      const count = summary.affectedLinks.length;
      if (linkKind === 'project') {
        return count === 1
          ? t('{sessions} across {count} project link', { sessions, count })
          : t('{sessions} across {count} project links', { sessions, count });
      }
      return count === 1
        ? t('{sessions} across {count} share link', { sessions, count })
        : t('{sessions} across {count} share links', { sessions, count });
    },
    [],
  );

  const projectSelectionWarningLabel = useMemo(() => {
    if (!projectSelectionWarningSummary.hasSensitiveSessions) {
      return '';
    }

    return buildSelectionWarningLabel(projectSelectionWarningSummary, 'project');
  }, [buildSelectionWarningLabel, projectSelectionWarningSummary]);

  const deleteProjectSelectionWarningLabel = useMemo(
    () => buildSelectionWarningLabel(deleteProjectSelectionWarningSummary, 'share'),
    [buildSelectionWarningLabel, deleteProjectSelectionWarningSummary],
  );

  const handleCreateGallery = async () => {
    if (!galleryDraft.name.trim()) {
      return;
    }
    setIsCreatingGallery(true);
    try {
      await projectService.createProjectGallery(projectId, {
        name: galleryDraft.name.trim(),
        shooting_date: galleryDraft.shooting_date,
        project_visibility: galleryDraft.project_visibility,
      });
      setGalleryDraft(buildGalleryDraft(project));
      setIsGalleryDialogOpen(false);
      await loadProject();
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to create gallery'));
    } finally {
      setIsCreatingGallery(false);
    }
  };

  const handleCreateGallerySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleCreateGallery();
  };

  const handleUploadFolder = async (event: React.ChangeEvent<HTMLInputElement>) => {
    event.preventDefault();
    const input = folderInputRef.current;
    const fileList = input?.files;
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    // The webkitdirectory picker collects the whole tree natively; keep only
    // top-level files so folder intake stays consistent with directory drops.
    const supportedFiles = filterTopLevelFiles(files).filter(isSupportedUploadFile);
    if (supportedFiles.length === 0) {
      setError(t('No supported photos or videos in that folder. Use JPG, PNG, or a supported video.'));
      if (input) input.value = '';
      return;
    }

    const folderName =
      (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath?.split('/')[0] ||
      t('New gallery');
    const baseName = folderName.slice(0, GALLERY_NAME_MAX_LENGTH);

    setUploadingFolder(true);
    try {
      const created = await projectService.createProjectGallery(projectId, {
        name: baseName,
        shooting_date: toDateInputValue(project?.shooting_date),
        project_visibility: 'listed',
      });
      enqueuePendingFiles(created.id, supportedFiles);
      navigate(`/projects/${projectId}/galleries/${created.id}`);
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to create gallery'));
    } finally {
      setUploadingFolder(false);
      if (input) input.value = '';
    }
  };

  const handleRequestProjectPublication = useCallback(() => {
    if (!project) return;
    setError('');
    openConfirm({
      title: t('Prepare publication files?'),
      message: t('This will generate publishing JPEGs for every eligible photo across all galleries of "{value1}". Generation uses server processing time; photos that already have publication files are skipped.', { value1: project.name || t('this project') }),
      confirmText: t('Prepare files'),
      onConfirm: async () => {
        setIsPreparingPublication(true);
        try {
          const result = await projectService.requestProjectPublication(projectId);
          if (result.requested_count > 0) {
            toast.success(
              (result.requested_count === 1 ? t('Preparing {count} photo for publishing; {skipped} already prepared', { count: result.requested_count, skipped: result.skipped_count }) : t('Preparing {count} photos for publishing; {skipped} already prepared', { count: result.requested_count, skipped: result.skipped_count })),
            );
            await loadProject();
          } else if (result.skipped_count > 0) {
            toast.info(t('All photos are already prepared for publishing'));
          } else {
            toast.info(t('No eligible photos are available for publishing'));
          }
        } catch (err) {
          const apiError = handleApiError(err);
          if (apiError.statusCode === 404 && apiError.message === 'No photos found') {
            toast.info(t('No eligible photos are available for publishing'));
            return;
          }
          setError(t(apiError.message) || t('Failed to request publication files'));
        } finally {
          setIsPreparingPublication(false);
        }
      },
    });
  }, [openConfirm, project, projectId, loadProject]);

  const openGalleryDialog = () => {
    setGalleryDraft(buildGalleryDraft(project));
    setIsGalleryDialogOpen(true);
  };

  const closeGalleryDialog = () => {
    setIsGalleryDialogOpen(false);
    setGalleryDraft(buildGalleryDraft(project));
  };

  const openProjectRenameDialog = () => {
    if (!project) return;
    setError('');
    setProjectNameDraft(project.name);
    setIsProjectRenameDialogOpen(true);
  };

  const openAppearance = (trigger?: HTMLElement) => {
    setActiveTab('appearance');
    appearanceEditor.open(trigger);
  };

  usePendingAction((action) => {
    if (action === 'create-gallery') {
      openGalleryDialog();
    } else if (action === 'project-settings') {
      openAppearance();
    }
  });

  const closeProjectRenameDialog = () => {
    if (isRenamingProject) return;
    setIsProjectRenameDialogOpen(false);
    setProjectNameDraft('');
  };

  const handleRenameProject = async () => {
    if (!project) return;

    const normalizedName = projectNameDraft.trim();
    const currentName = project.name.trim();
    if (
      !normalizedName ||
      normalizedName === currentName ||
      projectNameDraft.length > GALLERY_NAME_MAX_LENGTH
    ) {
      return;
    }

    setIsRenamingProject(true);
    try {
      await projectService.updateProject(projectId, { name: normalizedName });
      setIsProjectRenameDialogOpen(false);
      setProjectNameDraft('');
      await loadProject();
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to rename project'));
    } finally {
      setIsRenamingProject(false);
    }
  };

  const handleRenameProjectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleRenameProject();
  };

  const beginInlineRename = (gallery: Gallery) => {
    setError('');
    setRenameGalleryId(gallery.id);
  };

  const cancelInlineRename = () => {
    setRenameGalleryId(null);
  };

  const handleConfirmRename = async (name: string) => {
    if (!renameGalleryId) return;
    const normalizedName = name.trim();
    const currentGallery = project?.galleries.find((gallery) => gallery.id === renameGalleryId);
    const currentName = currentGallery?.name?.trim() ?? '';

    if (!normalizedName || normalizedName === currentName) {
      cancelInlineRename();
      return;
    }

    try {
      setIsRenamingGallery(true);
      await galleryService.updateGallery(renameGalleryId, { name: normalizedName });
      cancelInlineRename();
      await loadProject();
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to rename gallery'));
    } finally {
      setIsRenamingGallery(false);
    }
  };

  const handleGalleryVisibilityChange = async (
    folder: ProjectGallerySummary,
    visibility: 'listed' | 'direct_only',
  ) => {
    setIsUpdatingGallery(folder.id);
    try {
      await galleryService.updateGallery(folder.id, { project_visibility: visibility });
      await loadProject();
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to update gallery visibility'));
    } finally {
      setIsUpdatingGallery(null);
    }
  };

  const requestGalleryVisibilityChange = (
    folder: ProjectGallerySummary,
    visibility: 'listed' | 'direct_only',
  ) => {
    if (visibility !== 'direct_only' || !projectSelectionWarningSummary.hasSensitiveSessions) {
      void handleGalleryVisibilityChange(folder, visibility);
      return;
    }

    openConfirm({
      title: t('Hide gallery from project share?'),
      message: t('This project currently has {projectSelectionWarningLabel}. Making "{name}" direct-link-only can hide its photos from active client favorites and project proofing views.', { projectSelectionWarningLabel, name: folder.name }),
      confirmText: t('Hide anyway'),
      onConfirm: async () => {
        await handleGalleryVisibilityChange(folder, visibility);
      },
    });
  };

  const handleDeleteGallery = (gallery: Gallery) => {
    const deleteGallerySelectionWarningSummary = buildSelectionWarningSummary(
      warningShareLinks.filter(
        (link) => link.scope_type === 'project' || link.gallery_id === gallery.id,
      ),
    );
    const deleteGallerySelectionWarningLabel = buildSelectionWarningLabel(
      deleteGallerySelectionWarningSummary,
      'share',
    );
    const warningMessage = deleteGallerySelectionWarningSummary.hasSensitiveSessions
      ? ` This project currently has ${deleteGallerySelectionWarningLabel}. Deleting "${gallery.name || t('Gallery #{id}', { id: gallery.id })}" can remove photos that clients already selected from live project proofing.`
      : '';

    openConfirm({
      title: t('Delete Gallery?'),
      message: t('Are you sure you want to delete "{value1}" and all its contents? This action cannot be undone.{warningMessage}', { value1: gallery.name || t('Gallery #{id}', { id: gallery.id }), warningMessage }),
      isDangerous: true,
      confirmText: t('Delete'),
      onConfirm: async () => {
        try {
          await galleryService.deleteGallery(gallery.id);
          await loadProject();
        } catch (err) {
          setError(t(handleApiError(err).message) || t('Failed to delete gallery'));
          throw err;
        }
      },
    });
  };

  const handleReorderGallery = async (galleryId: string, targetIndex: number) => {
    if (!project) {
      return;
    }

    const currentIndex = project.galleries.findIndex((gallery) => gallery.id === galleryId);
    if (currentIndex === -1) {
      return;
    }

    const boundedTargetIndex = Math.max(0, Math.min(targetIndex, project.galleries.length - 1));
    if (boundedTargetIndex === currentIndex) {
      return;
    }

    const reorderedGalleries = [...project.galleries];
    const [movedGallery] = reorderedGalleries.splice(currentIndex, 1);
    reorderedGalleries.splice(boundedTargetIndex, 0, movedGallery);

    const reorderedGalleryIds = reorderedGalleries.map((gallery) => gallery.id);
    const hasOrderChange = reorderedGalleryIds.some(
      (galleryId, index) => galleryId !== project.galleries[index]?.id,
    );
    if (!hasOrderChange) {
      return;
    }

    const previousOrder = project.galleries.map((gallery) => gallery.id);
    const reorderProjectId = projectId;
    const reorderRequestId = ++galleryReorderRequestIdRef.current;

    projectLoadRequestIdRef.current += 1;
    activeGalleryOrderRef.current = reorderedGalleryIds;
    setError('');
    setIsLoading(false);
    setIsReorderingGallery(galleryId);
    setGalleryOrderAnnouncement(
      t('Moving {name} to position {value2}.', { name: movedGallery.name, value2: boundedTargetIndex + 1 }),
    );
    setProject((previousProject) =>
      previousProject
        ? applyProjectGalleryOrder(previousProject, reorderedGalleryIds)
        : previousProject,
    );

    try {
      await projectService.reorderProjectGalleries(reorderProjectId, reorderedGalleryIds);
      if (
        activeProjectIdRef.current !== reorderProjectId ||
        galleryReorderRequestIdRef.current !== reorderRequestId
      ) {
        return;
      }

      const refreshRequestId = ++projectLoadRequestIdRef.current;
      try {
        const refreshedProject = await projectService.getProject(reorderProjectId);
        if (
          activeProjectIdRef.current === reorderProjectId &&
          galleryReorderRequestIdRef.current === reorderRequestId &&
          projectLoadRequestIdRef.current === refreshRequestId
        ) {
          setProject(applyProjectGalleryOrder(refreshedProject, reorderedGalleryIds));
        }
      } catch {
        // Persistence already succeeded; keep the optimistic project state.
      }

      activeGalleryOrderRef.current = null;
      setGalleryOrderAnnouncement(
        t('{name} is now position {value2} of {length}.', { name: movedGallery.name, value2: boundedTargetIndex + 1, length: reorderedGalleryIds.length }),
      );
    } catch (err) {
      if (
        activeProjectIdRef.current !== reorderProjectId ||
        galleryReorderRequestIdRef.current !== reorderRequestId
      ) {
        return;
      }

      projectLoadRequestIdRef.current += 1;
      activeGalleryOrderRef.current = null;
      setIsLoading(false);
      setProject((previousProject) =>
        previousProject
          ? applyProjectGalleryOrder(previousProject, previousOrder)
          : previousProject,
      );
      setError(t(handleApiError(err).message) || t('Failed to reorder galleries'));
      setGalleryOrderAnnouncement(
        t('Could not move {name}. The previous gallery order was restored.', { name: movedGallery.name }),
      );
    } finally {
      if (
        activeProjectIdRef.current === reorderProjectId &&
        galleryReorderRequestIdRef.current === reorderRequestId
      ) {
        setIsReorderingGallery(null);
      }
    }
  };

  const requestReorderGallery = (folder: ProjectGallerySummary, targetIndex: number) => {
    if (!project) {
      return;
    }

    const currentIndex = project.galleries.findIndex(
      (projectFolder) => projectFolder.id === folder.id,
    );
    if (currentIndex === -1 || currentIndex === targetIndex) {
      return;
    }

    if (!projectSelectionWarningSummary.hasSensitiveSessions) {
      void handleReorderGallery(folder.id, targetIndex);
      return;
    }

    openConfirm({
      title: t('Reorder project galleries?'),
      message: t('This project currently has {projectSelectionWarningLabel}. Reordering "{name}" can change the default gallery order, client navigation flow, and shared hero source while those proofing sessions are still in use.', { projectSelectionWarningLabel, name: folder.name }),
      confirmText: t('Reorder anyway'),
      onConfirm: async () => {
        await handleReorderGallery(folder.id, targetIndex);
      },
    });
  };

  const handleDeleteProject = async () => {
    try {
      await projectService.deleteProject(projectId);
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to delete project'));
    }
  };

  const requestDeleteProject = () => {
    const warningMessage = deleteProjectSelectionWarningSummary.hasSensitiveSessions
      ? ` This project currently has ${deleteProjectSelectionWarningLabel}. Deleting the whole project can invalidate active proofing sessions and remove photos clients already selected.`
      : '';

    openConfirm({
      title: t('Delete project?'),
      message: t('Are you sure you want to delete "{value1}" and all of its galleries? This action cannot be undone.{warningMessage}', { value1: project?.name || t('this project'), warningMessage }),
      isDangerous: true,
      confirmText: t('Delete'),
      onConfirm: async () => {
        await handleDeleteProject();
      },
    });
  };

  const handleCreateProjectShareLink = async (payload: {
    label?: string | null;
    is_active?: boolean;
    expires_at?: string | null;
  }) => {
    try {
      setIsCreatingShareLink(true);
      const created = await shareLinkService.createProjectShareLink(projectId, payload);
      await loadProject();
      return created;
    } finally {
      setIsCreatingShareLink(false);
    }
  };

  const handleUpdateProjectShareLink = async (payload: {
    label?: string | null;
    is_active?: boolean;
    expires_at?: string | null;
  }) => {
    if (!editingShareLink) return;
    await shareLinkService.updateProjectShareLink(projectId, editingShareLink.id, payload);
    setEditingShareLink(null);
    await loadProject();
  };

  const handleDeleteProjectShareLink = (shareLinkId: string) => {
    openConfirm({
      title: t('Delete share link'),
      message: t('This will permanently remove the share link and its analytics data. Continue?'),
      isDangerous: true,
      confirmText: t('Delete'),
      onConfirm: async () => {
        try {
          await shareLinkService.deleteProjectShareLink(projectId, shareLinkId);
          await loadProject();
        } catch (err) {
          setError(t(handleApiError(err).message) || t('Failed to delete share link'));
          throw err;
        }
      },
    });
  };

  const handleCreateGalleryShareLink = async (payload: {
    label?: string | null;
    is_active?: boolean;
    expires_at?: string | null;
  }) => {
    if (!sharingGallery) {
      throw new Error(t('Gallery not selected'));
    }

    const created = await shareLinkService.createShareLink(sharingGallery.id, payload);
    await loadProject();
    return created;
  };

  if ((isLoading && !project) || (project && project.id !== projectId)) {
    return <ProjectPageSkeleton />;
  }

  if (!project) {
    return (
      <div className="rounded-2xl border border-danger/30 bg-danger/10 p-6 text-sm text-danger">
        {error || t('Project not found')}
      </div>
    );
  }

  const contentTabClassName = ({ selected }: { selected: boolean }): string =>
    `inline-flex min-h-12 shrink-0 items-center justify-center whitespace-nowrap border-b-2 px-1 text-sm font-semibold transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent ${selected ? 'border-accent text-accent-text' : 'border-transparent text-muted hover:border-border hover:text-text'}`;

  const galleriesPanel = (
    <ProjectGalleriesPanel
      galleries={project.galleries}
      renameGalleryId={renameGalleryId}
      isRenamingGallery={isRenamingGallery}
      isUpdatingGallery={isUpdatingGallery}
      isReorderingGallery={isReorderingGallery}
      requiresReorderConfirmation={projectSelectionWarningSummary.hasSensitiveSessions}
      openGalleryDialog={openGalleryDialog}
      onUploadFolder={folderPickerSupported ? () => folderInputRef.current?.click() : undefined}
      isUploadingFolder={isUploadingFolder}
      handleConfirmRename={(name) => void handleConfirmRename(name)}
      cancelInlineRename={cancelInlineRename}
      beginInlineRename={beginInlineRename}
      handleDeleteGallery={handleDeleteGallery}
      setSharingGallery={setSharingGallery}
      handleGalleryVisibilityChange={handleGalleryVisibilityChange}
      requestGalleryVisibilityChange={requestGalleryVisibilityChange}
      requestReorderGallery={requestReorderGallery}
    />
  );

  const appearancePanel = (
    <ProjectAppearanceSection
      project={project}
      editor={appearanceEditor}
      onLoadCoverPhotos={({ limit, offset }) =>
        projectService.getProjectPhotos(projectId, { limit, offset, listed_only: true })
      }
      onSaveAppearance={async (payload) => {
        const updated = await projectService.updateProject(projectId, payload);
        const saved = toAppearanceDraft(updated);
        setProject((prev) =>
          prev?.id === projectId
            ? { ...prev, ...saved, cover_photo_thumbnail_url: updated.cover_photo_thumbnail_url }
            : prev,
        );
        return saved;
      }}
    />
  );

  const shareLinksPanel = (
    <ShareLinksSection
      shareLinks={shareLinks}
      isCreatingLink={isCreatingShareLink}
      onCreateLink={() => setIsShareLinkCreateOpen(true)}
      onDeleteLink={(linkId) => void handleDeleteProjectShareLink(linkId)}
      onEditLink={(link) => setEditingShareLink(link)}
      onOpenLinkAnalytics={(linkId) => navigate(`/share-links/${linkId}`)}
      onOpenDashboard={() => navigate('/share-links')}
      emptyStateNoun="project"
    />
  );

  const contentTabItems = [
    {
      key: 'galleries' as const,
      tabClassName: contentTabClassName,
      tab: t('Galleries'),
      panel: galleriesPanel,
    },
    {
      key: 'appearance' as const,
      tabClassName: contentTabClassName,
      tab: t('Appearance'),
      panel: appearancePanel,
    },
  ];

  return (
    <div className="space-y-5">
      {folderPickerSupported && (
        <input
          type="file"
          ref={folderInputRef}
          onChange={handleUploadFolder}
          multiple
          {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLElement>)}
          aria-label={t('Choose a folder to upload into a new gallery')}
          className="hidden"
        />
      )}
      <ProjectOverview
        project={project}
        shareLinks={shareLinks}
        onAddGallery={openGalleryDialog}
        onShare={() => setIsShareLinkCreateOpen(true)}
        onRename={openProjectRenameDialog}
        onDelete={requestDeleteProject}
        onUploadFolder={
          folderPickerSupported && project.galleries.length > 0
            ? () => folderInputRef.current?.click()
            : undefined
        }
        isUploadingFolder={isUploadingFolder}
        onPreparePublication={() => void handleRequestProjectPublication()}
        isPreparingPublication={isPreparingPublication}
        onEditAppearance={openAppearance}
      />
      <>
        {error ? (
          <div className="relative mt-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-2.5 text-sm text-danger">
            {error}
          </div>
        ) : null}
        {projectSelectionWarningSummary.hasSensitiveSessions ? (
          <div className="relative mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-800 dark:text-amber-200">
            {t('This project has {selection}. Gallery visibility, deletion, or order changes will ask for confirmation before changing the live proofing layout.', { selection: projectSelectionWarningLabel })}
          </div>
        ) : null}
      </>

      <section>
        <AppTabs
          items={contentTabItems}
          selectedKey={activeTab}
          onChange={setActiveTab}
          preserveInactivePanels
          listClassName="flex items-center gap-7 overflow-x-auto border-b border-border/40 dark:border-border/25"
          panelsClassName="mt-4"
        />
      </section>

      {shareLinksPanel}

      <AppDialog
        open={isProjectRenameDialogOpen}
        onClose={closeProjectRenameDialog}
        size="md"
        initialFocusRef={projectNameInputRef as React.RefObject<HTMLElement | null>}
        panelClassName="overflow-hidden rounded-[2rem] border border-border/50 bg-surface shadow-2xl dark:border-border/20 dark:bg-surface-dark"
      >
        <form onSubmit={handleRenameProjectSubmit}>
          <div className="mobile-dialog-intro bg-linear-to-br from-accent/12 via-surface to-surface px-4 py-3 sm:px-6 sm:py-5 dark:from-accent/15 dark:via-surface-dark dark:to-surface-dark">
            <div className="flex items-start gap-3">
              <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-accent/10 text-accent-text">
                <PencilLine className="h-6 w-6" />
              </span>
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.22em] text-accent-text">
                  {t('Project settings')}
                </p>
                <AppDialogTitle className="mt-1 font-oswald text-2xl font-bold uppercase tracking-wide text-text">
                  {t('Rename project')}
                </AppDialogTitle>
                <AppDialogDescription className="mobile-dialog-detail mt-1 text-sm leading-6 text-muted">
                  {t('Update the internal project name shown on the dashboard and this delivery hub.')}
                </AppDialogDescription>
              </div>
            </div>
          </div>

          <div className="space-y-3 p-4 sm:p-6">
            <label
              className="block text-xs font-bold uppercase tracking-[0.16em] text-muted"
              htmlFor="project-rename-name"
            >
              {t('Project name')}
            </label>
            <input
              id="project-rename-name"
              ref={projectNameInputRef}
              type="text"
              value={projectNameDraft}
              onChange={(event) => setProjectNameDraft(event.target.value)}
              maxLength={GALLERY_NAME_MAX_LENGTH}
              className="h-12 w-full rounded-2xl border border-border/45 bg-surface-1 px-4 text-sm font-semibold text-text outline-none transition-colors placeholder:text-muted/70 hover:border-accent/45 focus:border-accent dark:border-border/30 dark:bg-surface-dark-1"
              placeholder={t('Project name')}
            />
            <div className="mobile-dialog-detail flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <span>{t('Use a name you can recognize later in the dashboard.')}</span>
              <span>
                {projectNameDraft.length}/{GALLERY_NAME_MAX_LENGTH}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-3 border-t border-border/40 bg-surface-1/55 px-4 py-3 sm:px-6 sm:py-4 dark:border-border/30 dark:bg-surface-dark-1/55">
            <button
              type="button"
              onClick={closeProjectRenameDialog}
              disabled={isRenamingProject}
              className="rounded-xl border border-border/40 bg-surface px-4 py-2.5 text-sm font-semibold text-text transition-all duration-200 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-surface-dark dark:hover:bg-surface-dark-2"
            >
              {t('Cancel')}
            </button>
            <button
              type="submit"
              disabled={
                isRenamingProject ||
                !projectNameDraft.trim() ||
                projectNameDraft.trim() === project.name.trim() ||
                projectNameDraft.length > GALLERY_NAME_MAX_LENGTH
              }
              className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-accent-foreground transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0 disabled:hover:shadow-none"
            >
              {isRenamingProject ? (
                <>
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                  {t('Saving…')}
                </>
              ) : (
                t('Save name')
              )}
            </button>
          </div>
        </form>
      </AppDialog>

      <AppDialog
        open={isGalleryDialogOpen}
        onClose={closeGalleryDialog}
        size="md"
        initialFocusRef={galleryInputRef as React.RefObject<HTMLElement | null>}
        panelClassName="overflow-hidden rounded-[2rem] border border-border/50 bg-surface shadow-2xl dark:border-border/20 dark:bg-surface-dark"
      >
        <form onSubmit={handleCreateGallerySubmit}>
          <div className="mobile-dialog-intro bg-linear-to-br from-accent/12 via-surface to-surface px-4 py-3 sm:px-6 sm:py-5 dark:from-accent/15 dark:via-surface-dark dark:to-surface-dark">
            <div className="flex items-start gap-3">
              <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-accent/10 text-accent-text">
                <FolderPlus className="h-6 w-6" />
              </span>
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.22em] text-accent-text">
                  {t('Add gallery')}
                </p>
                <AppDialogTitle className="mt-1 font-oswald text-xl font-bold uppercase tracking-wide text-text sm:text-2xl">
                  {t('Add gallery')}
                </AppDialogTitle>
                <AppDialogDescription className="mobile-dialog-detail mt-1 text-sm leading-6 text-muted">
                  {t('Create a gallery for uploads, proofing, and delivery.')}
                </AppDialogDescription>
              </div>
            </div>
          </div>

          <div className="space-y-4 p-4 sm:space-y-5 sm:p-6">
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <div>
                <label
                  className="mb-1.5 block text-xs font-bold uppercase tracking-[0.16em] text-muted"
                  htmlFor="project-folder-name"
                >
                  {t('Gallery name')}
                </label>
                <input
                  id="project-folder-name"
                  ref={galleryInputRef}
                  type="text"
                  value={galleryDraft.name}
                  onChange={(event) =>
                    setGalleryDraft((prev) => ({ ...prev, name: event.target.value }))
                  }
                  className="h-12 w-full rounded-2xl border border-border/45 bg-surface-1 px-4 text-sm font-semibold text-text outline-none transition-colors placeholder:text-muted/70 hover:border-accent/45 focus:border-accent dark:border-border/30 dark:bg-surface-dark-1"
                  placeholder={t('Wedding day, ceremony, reception…')}
                />
              </div>
              <div>
                <label
                  className="mb-1.5 block text-xs font-bold uppercase tracking-[0.16em] text-muted"
                  htmlFor="project-folder-date"
                >
                  {t('Shooting date')}
                </label>
                <CalendarField
                  id="project-folder-date"
                  label={t('Shooting date')}
                  value={galleryDraft.shooting_date}
                  onChange={(date) => setGalleryDraft((prev) => ({ ...prev, shooting_date: date }))}
                />
              </div>
            </div>

            <div>
              <label
                className="mb-2 block text-xs font-bold uppercase tracking-[0.16em] text-muted"
                htmlFor="project-folder-visibility"
              >
                {t('Visibility in project share')}
              </label>
              <select
                id="project-folder-visibility"
                value={galleryDraft.project_visibility}
                onChange={(event) =>
                  setGalleryDraft((prev) => ({
                    ...prev,
                    project_visibility: event.target.value as 'listed' | 'direct_only',
                  }))
                }
                className="h-12 w-full rounded-2xl border border-border/45 bg-surface-1 px-4 text-sm font-semibold text-text outline-none transition-colors hover:border-accent/45 focus:border-accent dark:border-border/30 dark:bg-surface-dark-1"
              >
                <option value="listed">{t('Visible in project')}</option>
                <option value="direct_only">{t('Direct link only')}</option>
              </select>
              <div className="mobile-dialog-detail mt-3 rounded-2xl border border-border/35 bg-surface-1/70 p-3 text-sm leading-6 text-muted dark:border-border/25 dark:bg-white/[0.035]">
                <span className="inline-flex items-center gap-2 font-semibold text-text">
                  <ListChecks className="h-4 w-4 text-accent-text" />
                  {t('What this controls')}
                </span>
                <p className="mt-1">
                  {t('Listed galleries appear in project links. Direct-link-only galleries stay hidden there, but can still receive their own share link.')}
                </p>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-3 border-t border-border/40 bg-surface-1/55 px-4 py-3 sm:px-6 sm:py-4 dark:border-border/30 dark:bg-surface-dark-1/55">
            <button
              type="button"
              onClick={closeGalleryDialog}
              className="rounded-xl border border-border/40 bg-surface px-4 py-2.5 text-sm font-semibold text-text transition-all duration-200 hover:bg-surface-2 dark:bg-surface-dark dark:hover:bg-surface-dark-2"
            >
              {t('Cancel')}
            </button>
            <button
              type="submit"
              disabled={isCreatingGallery || !galleryDraft.name.trim()}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-accent-foreground transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0 disabled:hover:shadow-none"
            >
              {isCreatingGallery ? t('Creating…') : t('Create gallery')}
            </button>
          </div>
        </form>
      </AppDialog>

      <ShareLinkSettingsModal
        isOpen={isShareLinkCreateOpen}
        mode="create"
        galleryName={project.name}
        onClose={() => setIsShareLinkCreateOpen(false)}
        onCreate={handleCreateProjectShareLink}
        onSaveSelectionConfig={(shareLinkId, payload) =>
          shareLinkService.updateShareLinkSelectionConfig(shareLinkId, payload)
        }
        onManageCreated={(shareLinkId) => navigate(`/share-links/${shareLinkId}`)}
      />

      <ShareLinkEditorModal
        isOpen={Boolean(editingShareLink)}
        link={editingShareLink}
        onClose={() => setEditingShareLink(null)}
        onSave={handleUpdateProjectShareLink}
      />

      <ShareLinkSettingsModal
        isOpen={Boolean(sharingGallery)}
        mode="create"
        galleryName={sharingGallery?.name}
        onClose={() => setSharingGallery(null)}
        onCreate={handleCreateGalleryShareLink}
        onSaveSelectionConfig={(shareLinkId, payload) => {
          if (!sharingGallery) {
            throw new Error(t('Gallery not selected'));
          }
          return shareLinkService.updateOwnerSelectionConfig(
            sharingGallery.id,
            shareLinkId,
            payload,
          );
        }}
        onManageCreated={(shareLinkId) => navigate(`/share-links/${shareLinkId}`)}
      />

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {galleryOrderAnnouncement}
      </p>

      {ConfirmModal}
    </div>
  );
};
