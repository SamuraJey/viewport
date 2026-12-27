import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Plus } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router';

import { DashboardEmptyState } from '../components/dashboard/DashboardEmptyState';
import { CreateProjectModal } from '../components/dashboard/CreateProjectModal';
import { RenameProjectModal } from '../components/dashboard/RenameProjectModal';
import { ProjectList, ProjectListSkeleton } from '../components/dashboard/ProjectList';
import { SortableProjectGrid } from '../features/project-dashboard/SortableProjectGrid';
import { ErrorDisplay } from '../components/ErrorDisplay';
import { PaginationControls } from '../components/PaginationControls';
import { DashboardProjectToolbar } from '../components/dashboard/DashboardProjectToolbar';
import { Skeleton } from '../components/ui/Skeleton';
import { requestProjectAction } from '../features/commands/commandActions';
import { useConfirmation } from '../features/confirmation/useConfirmation';
import { useCreateProjectModal, useRenameProjectModal } from '../hooks/useDashboardProjectModals';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { usePagination } from '../hooks/usePagination';
import { usePendingAction } from '../features/commands/usePendingAction';
import { copyTextToClipboard } from '../lib/clipboard';
import { apiErrorFeedback, handleApiError, localizeApiError, localizeError, type ApiError, type ErrorFeedback } from '../lib/errorHandling';
import { projectService } from '../services/projectService';
import { shareLinkService } from '../services/shareLinkService';
import type { Project, ProjectListSortBy, SortOrder } from '../types';
import { t, useLocale } from '../i18n';

const PROJECT_POLL_INTERVAL_MS = 60_000;
const PROJECT_PAGE_SIZE = 18;
const DEFAULT_PROJECT_SORT_BY: ProjectListSortBy = 'manual_order';
const DEFAULT_PROJECT_SORT_ORDER: SortOrder = 'asc';

interface ProjectSortOption {
  value: `${ProjectListSortBy}:${SortOrder}`;
  label: string;
}

const getProjectSortOptions = (): ProjectSortOption[] => [
  { value: 'manual_order:asc', label: t('Manual order') },
  { value: 'created_at:desc', label: t('Date created (new to old)') },
  { value: 'created_at:asc', label: t('Date created (old to new)') },
  { value: 'shooting_date:desc', label: t('Shooting date (new to old)') },
  { value: 'shooting_date:asc', label: t('Shooting date (old to new)') },
  { value: 'name:asc', label: t('Name (A to Z)') },
  { value: 'name:desc', label: t('Name (Z to A)') },
  { value: 'photo_count:desc', label: t('Photo count (high to low)') },
  { value: 'photo_count:asc', label: t('Photo count (low to high)') },
  { value: 'total_size_bytes:desc', label: t('Size (large to small)') },
  { value: 'total_size_bytes:asc', label: t('Size (small to large)') },
];

const isProjectListSortBy = (value: string | null): value is ProjectListSortBy =>
  value === 'manual_order' ||
  value === 'created_at' ||
  value === 'shooting_date' ||
  value === 'name' ||
  value === 'photo_count' ||
  value === 'total_size_bytes';

const isSortOrder = (value: string | null): value is SortOrder =>
  value === 'asc' || value === 'desc';

const toProjectSortValue = (sortBy: ProjectListSortBy, order: SortOrder) =>
  `${sortBy}:${order}` as ProjectSortOption['value'];

const parseProjectSortValue = (value: string) => {
  const [sortBy, order] = value.split(':');
  if (!isProjectListSortBy(sortBy) || !isSortOrder(order)) {
    return { sortBy: DEFAULT_PROJECT_SORT_BY, order: DEFAULT_PROJECT_SORT_ORDER };
  }
  return { sortBy, order };
};


const projectResultLabel = (count: number, search: string) => {
  if (search) {
    return count === 1
      ? t('{count} project matching “{search}”', { count, search })
      : t('{count} projects matching “{search}”', { count, search });
  }
  return count === 1 ? t('{count} project', { count }) : t('{count} projects', { count });
};
const sharePath = (shareLinkId: string) => `/share/${shareLinkId}`;

const copyText = async (value: string): Promise<void> => {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  if (!(await copyTextToClipboard(value))) {
    throw new Error('Failed to copy text to clipboard');
  }
};

export const DashboardPage = () => {
  useLocale();
  useDocumentTitle(t('Projects · Viewport'));

  const navigate = useNavigate();
  const { openConfirm, ConfirmModal } = useConfirmation();
  const pagination = usePagination({ pageSize: PROJECT_PAGE_SIZE, syncWithUrl: true });
  const { page, pageSize, setTotal, total, goToPage } = pagination;
  const [searchParams, setSearchParams] = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadedView, setLoadedView] = useState<{ key: string; search: string } | null>(null);
  const [isCreatingShareLink, setIsCreatingShareLink] = useState(false);
  const [isReordering, setIsReordering] = useState(false);
  const [error, setError] = useState<ErrorFeedback | { copyError: ApiError } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [searchResetKey, setSearchResetKey] = useState(0);
  const fetchRequestIdRef = useRef(0);
  const isReorderingRef = useRef(false);
  const fetchProjectsRef = useRef<(showLoading?: boolean) => Promise<void>>(async () => undefined);

  const view = searchParams.get('view') === 'list' ? 'list' : 'grid';
  const ProjectCollection = view === 'list' ? ProjectList : SortableProjectGrid;
  const setView = (nextView: 'grid' | 'list') => {
    const params = new URLSearchParams(searchParams);
    if (nextView === 'list') params.set('view', 'list');
    else params.delete('view');
    setSearchParams(params);
  };

  const activeSearch = useMemo(() => searchParams.get('search')?.trim() ?? '', [searchParams]);
  const sortByParam = searchParams.get('sort_by');
  const orderParam = searchParams.get('order');
  const activeSortBy: ProjectListSortBy = isProjectListSortBy(sortByParam)
    ? sortByParam
    : DEFAULT_PROJECT_SORT_BY;
  const activeSortOrder: SortOrder = isSortOrder(orderParam)
    ? orderParam
    : DEFAULT_PROJECT_SORT_ORDER;
  const activeSortValue = toProjectSortValue(activeSortBy, activeSortOrder);
  const canReorder = activeSortBy === 'manual_order' && activeSortOrder === 'asc';
  const queryKey = JSON.stringify([activeSearch, activeSortBy, activeSortOrder, page, pageSize]);
  const hasLoaded = loadedView !== null;
  const hasCurrentResults = loadedView?.key === queryKey;

  const fetchProjects = useCallback(
    async (showLoading = true) => {
      if (!showLoading && isReorderingRef.current) return;
      const requestId = ++fetchRequestIdRef.current;
      if (showLoading) setIsLoading(true);
      setError(null);
      try {
        const response = await projectService.getProjects(page, pageSize, {
          search: activeSearch || undefined,
          sort_by: activeSortBy,
          order: activeSortOrder,
        });
        if (requestId !== fetchRequestIdRef.current || isReorderingRef.current) return;
        setProjects(response.projects);
        setTotal(response.total);
        setLoadedView({ key: queryKey, search: activeSearch });
      } catch (err: unknown) {
        if (requestId !== fetchRequestIdRef.current) return;
        setError(apiErrorFeedback(err, 'Failed to load projects'));
      } finally {
        if (requestId === fetchRequestIdRef.current) setIsLoading(false);
      }
    },
    [activeSearch, activeSortBy, activeSortOrder, page, pageSize, queryKey, setTotal],
  );

  useEffect(() => {
    fetchProjectsRef.current = fetchProjects;
  }, [fetchProjects]);

  const createProjectModal = useCreateProjectModal({
    onCreated: (project) => navigate(`/projects/${project.id}`),
  });
  const renameProjectModal = useRenameProjectModal({
    onError: setError,
    onSaved: () => fetchProjectsRef.current(false),
  });

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchProjects();
    });
    return () => {
      cancelled = true;
      fetchRequestIdRef.current += 1;
    };
  }, [fetchProjects]);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      void fetchProjects(false);
    }, PROJECT_POLL_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [fetchProjects]);

  const updateSearch = useCallback(
    (normalized: string) => {
      if (normalized === activeSearch) return;
      const nextParams = new URLSearchParams(searchParams);
      if (normalized) nextParams.set('search', normalized);
      else nextParams.delete('search');
      nextParams.delete('page');
      setSearchParams(nextParams);
    },
    [activeSearch, searchParams, setSearchParams],
  );

  usePendingAction((action) => {
    if (action === 'create-project') createProjectModal.open();
  });

  const updateSort = ({ sortBy, order }: { sortBy: ProjectListSortBy; order: SortOrder }) => {
    const nextParams = new URLSearchParams(searchParams);
    if (sortBy === DEFAULT_PROJECT_SORT_BY) nextParams.delete('sort_by');
    else nextParams.set('sort_by', sortBy);
    if (order === DEFAULT_PROJECT_SORT_ORDER) nextParams.delete('order');
    else nextParams.set('order', order);
    nextParams.delete('page');
    setSearchParams(nextParams);
  };

  const clearSearch = () => {
    setSearchResetKey((key) => key + 1);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('search');
    nextParams.delete('page');
    setSearchParams(nextParams);
  };

  const handleDeleteProject = (project: Project) => {
    openConfirm({
      copy: () => ({
        title: t('Delete project?'),
        message: t('Delete “{name}” and all of its galleries? This action cannot be undone.', { name: project.name }),
        confirmText: t('Delete'),
      }),
      isDangerous: true,
      onConfirm: async () => {
        await projectService.deleteProject(project.id);
        const nextTotal = Math.max(0, total - 1);
        const lastPage = Math.max(1, Math.ceil(nextTotal / pageSize));
        if (page > lastPage) goToPage(lastPage);
        else await fetchProjects(false);
      },
    });
  };

  const handleReorder = async (reordered: Project[]) => {
    if (isReorderingRef.current) return;
    isReorderingRef.current = true;
    setIsReordering(true);
    fetchRequestIdRef.current += 1;
    setProjects(reordered);
    let failure: ErrorFeedback | null = null;
    try {
      await projectService.reorderProjects(reordered.map((project) => project.id));
    } catch (err) {
      failure = apiErrorFeedback(err, 'Failed to save project order');
    } finally {
      isReorderingRef.current = false;
      setIsReordering(false);
      await fetchProjectsRef.current(false);
    }
    if (failure) {
      setAnnouncement(t('Project order could not be saved. The latest project list was reloaded.'));
      setError(failure);
    }
  };

  const handleCopyLink = async (project: Project) => {
    if (!project.latest_share_link_id) return;
    try {
      await copyText(`${window.location.origin}${sharePath(project.latest_share_link_id)}`);
      setAnnouncement(t('Latest share link for {name} copied.', { name: project.name }));
    } catch (err) {
      setAnnouncement('');
      setError(apiErrorFeedback(err, 'Failed to copy project share link'));
    }
  };

  const handleOpenShare = (project: Project) => {
    if (project.latest_share_link_id) navigate(sharePath(project.latest_share_link_id));
  };

  const handleCreateShareLink = async (project: Project) => {
    if (isCreatingShareLink) return;
    setIsCreatingShareLink(true);
    try {
      const link = await shareLinkService.createProjectShareLink(project.id, {
        expires_at: null,
      });
      let copyError: ApiError | undefined;
      try {
        await copyText(`${window.location.origin}${sharePath(link.id)}`);
        setAnnouncement(t('Share link for {name} created and copied.', { name: project.name }));
      } catch (err) {
        copyError = handleApiError(err);
        setAnnouncement(t('Share link for {name} was created, but could not be copied.', { name: project.name }));
      }
      await fetchProjects(false);
      if (copyError) setError({ copyError });
    } catch (err) {
      setError(apiErrorFeedback(err, 'Failed to create project share link'));
    } finally {
      setIsCreatingShareLink(false);
    }
  };

  const renderLoading = () => (
    <div
      className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3"
      role="status"
      aria-live="polite"
      aria-label={t('Loading projects')}
    >
      {Array.from({ length: 6 }).map((_, index) => (
        <div
          key={index}
          className="overflow-hidden rounded-2xl border border-card-border bg-surface shadow-sm dark:bg-surface-dark"
        >
          <Skeleton className="h-52 rounded-none" />
          <div className="min-h-28 space-y-3 p-4">
            <Skeleton className="h-6 w-2/3 rounded bg-muted/15" />
            <Skeleton className="h-4 w-1/2 rounded bg-muted/15" />
          </div>
          <div className="grid grid-cols-3 divide-x divide-border/40 border-t border-border/40">
            {Array.from({ length: 3 }).map((__, metricIndex) => (
              <Skeleton
                key={metricIndex}
                className="h-15 rounded-none bg-surface-1 dark:bg-surface-dark-1"
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5">
      <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
        <h1 data-title-font="oswald" className="text-4xl font-bold uppercase leading-tight text-text sm:text-5xl">
          {t('Projects')}
        </h1>
        <button
          type="button"
          onClick={createProjectModal.open}
          className="col-start-2 row-start-1 inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-accent px-3 text-sm font-bold text-accent-foreground transition-colors hover:bg-accent/90 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface sm:px-5 dark:focus-visible:ring-offset-surface-dark"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t('New project')}
        </button>
      </header>

      <DashboardProjectToolbar
        view={view}
        onViewChange={setView}
        search={activeSearch}
        searchResetKey={searchResetKey}
        onSearchChange={updateSearch}
        onClearSearch={clearSearch}
        sort={activeSortValue}
        onSortChange={(value) => updateSort(parseProjectSortValue(value))}
        options={getProjectSortOptions()}
        isUpdating={isLoading && hasLoaded}
        resultLabel={hasLoaded ? projectResultLabel(total, loadedView?.search ?? '') : ''}
      />

      {error ? (
        <ErrorDisplay
          error={typeof error !== 'string' && 'copyError' in error
            ? t('Share link created, but copy failed: {detail}', { detail: localizeApiError(error.copyError, 'An unexpected error occurred.') })
            : localizeError(error)}
          onRetry={() => void fetchProjects()}
          onDismiss={() => setError(null)}
          variant="banner"
        />
      ) : null}

      {hasLoaded && projects.length > 1 && view === 'grid' ? (
        <div className="-mt-4 flex flex-wrap items-center justify-end gap-3 text-xs text-muted">
          {canReorder ? (
            <p className="inline-flex items-center gap-2">
              <GripVertical className="h-4 w-4" aria-hidden="true" />
              {t('Drag the handle or use Space and arrow keys to reorder.')}
            </p>
          ) : (
            <button
              type="button"
              onClick={() =>
                updateSort({ sortBy: DEFAULT_PROJECT_SORT_BY, order: DEFAULT_PROJECT_SORT_ORDER })
              }
              className="font-semibold text-accent hover:underline focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent"
            >
              {t('Switch to manual order to drag projects')}
            </button>
          )}
        </div>
      ) : null}

      <section aria-label={t('Projects grid')} aria-busy={isLoading || isReordering}>
        {!hasLoaded && isLoading ? (
          view === 'list' ? (
            <ProjectListSkeleton />
          ) : (
            renderLoading()
          )
        ) : !hasLoaded ? null : projects.length === 0 ? (
          <DashboardEmptyState
            hasSearch={Boolean(loadedView?.search)}
            searchTerm={loadedView?.search}
            onCreateProject={createProjectModal.open}
            onClearSearch={clearSearch}
          />
        ) : (
          <>
            <ProjectCollection
              projects={projects}
              disabled={!canReorder || isReordering || isLoading || !hasCurrentResults}
              onReorder={(reordered) => void handleReorder(reordered)}
              onAnnouncement={setAnnouncement}
              onCopyLink={(project) => void handleCopyLink(project)}
              onOpenProject={(project) => navigate(`/projects/${project.id}`)}
              onOpenShare={handleOpenShare}
              onRename={renameProjectModal.open}
              onAddGallery={(project) =>
                requestProjectAction(navigate, project.id, 'create-gallery')
              }
              onCreateShareLink={(project) => void handleCreateShareLink(project)}
              onSettings={(project) =>
                requestProjectAction(navigate, project.id, 'project-settings')
              }
              onDelete={handleDeleteProject}
            />
            <PaginationControls pagination={pagination} isLoading={isLoading} />
          </>
        )}
      </section>

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      <CreateProjectModal
        isOpen={createProjectModal.isOpen}
        isCreating={createProjectModal.isCreating}
        error={localizeError(createProjectModal.error)}
        name={createProjectModal.name}
        shootingDate={createProjectModal.shootingDate}
        inputRef={createProjectModal.inputRef}
        onClose={createProjectModal.close}
        onConfirm={() => void createProjectModal.save()}
        onNameChange={createProjectModal.setName}
        onShootingDateChange={createProjectModal.setShootingDate}
      />
      <RenameProjectModal
        open={renameProjectModal.isOpen}
        projectName={renameProjectModal.project?.name ?? ''}
        value={renameProjectModal.value}
        isSaving={renameProjectModal.isSaving}
        onChange={renameProjectModal.setValue}
        onClose={renameProjectModal.close}
        onSave={() => void renameProjectModal.save()}
      />
      {ConfirmModal}
    </div>
  );
};
