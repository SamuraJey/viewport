import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Project, ShareLink } from '../../types';
import type { AppearancePreview } from '../../types/appearance';
import { appearanceService } from '../../services/appearanceService';
import { projectService } from '../../services/projectService';
import { PENDING_ACTION_KEY } from '../../features/commands/commandActions';
import { changeLocale } from '../../i18n';
import { toast } from 'sonner';
import { ApiError } from '../../lib/errorHandling';
import { UploadWorkspaceContext } from '../../components/upload/UploadWorkspace';

vi.mock('../../components/project-page/ProjectOverview', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../components/project-page/ProjectOverview')>();
  return { ...actual, ProjectOverview: vi.fn(actual.ProjectOverview) };
});

vi.mock('../../components/dashboard/EnhancedGalleryCard', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../components/dashboard/EnhancedGalleryCard')>();
  return { ...actual, EnhancedGalleryCard: vi.fn(actual.EnhancedGalleryCard) };
});

vi.mock('../../components/ui/AppPopover', () => {
  return {
    AppPopover: ({
      buttonAriaLabel,
      buttonClassName,
      buttonContent,
      panelClassName,
      panel,
    }: {
      buttonAriaLabel?: string;
      buttonClassName?: string | ((open: boolean) => string);
      buttonContent: ReactNode | ((open: boolean) => ReactNode);
      panelClassName?: string;
      panel: ReactNode | ((close: () => void) => ReactNode);
    }) => {
      const [open, setOpen] = useState(false);

      return (
        <div className="relative">
          <button
            type="button"
            aria-label={buttonAriaLabel}
            className={typeof buttonClassName === 'function' ? buttonClassName(open) : buttonClassName}
            onClick={() => setOpen((prev) => !prev)}
          >
            {typeof buttonContent === 'function' ? buttonContent(open) : buttonContent}
          </button>
          {open ? (
            <div className={panelClassName}>
              {typeof panel === 'function' ? panel(() => setOpen(false)) : panel}
            </div>
          ) : null}
        </div>
      );
    },
  };
});

vi.mock('../../services/appearanceService', () => ({
  appearanceService: {
    getPreview: vi.fn(),
    listTemplates: vi.fn().mockResolvedValue([]),
  },
}));

import { ProjectPage } from '../../pages/ProjectPage';
import { consumePendingFiles } from '../../features/upload/pendingFilesQueue';

vi.mock('../../services/projectService', () => ({
  projectService: {
    getProject: vi.fn(),
    getProjects: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    createProjectGallery: vi.fn(),
    reorderProjectGalleries: vi.fn(),
    getProjectPhotos: vi.fn().mockResolvedValue({ photos: [], total: 0 }),
    requestProjectPublication: vi.fn(),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../../services/shareLinkService', () => ({
  shareLinkService: {
    getProjectShareLinks: vi.fn(),
    getProjectWarningShareLinks: vi.fn(),
    createProjectShareLink: vi.fn(),
    createShareLink: vi.fn(),
    updateProjectShareLink: vi.fn(),
    deleteProjectShareLink: vi.fn(),
    updateShareLinkSelectionConfig: vi.fn(),
  },
}));

vi.mock('../../services/galleryService', () => ({
  galleryService: {
    updateGallery: vi.fn(),
    deleteGallery: vi.fn(),
  },
}));

const renderProjectPage = () =>
  render(
    <MemoryRouter initialEntries={['/projects/project-1']}>
      <Routes>
        <Route path="/projects/:id" element={<ProjectPage />} />
      </Routes>
    </MemoryRouter>,
  );

const renderRoutedProjectPage = () => {
  const router = createMemoryRouter([{ path: '/projects/:id', element: <ProjectPage /> }], {
    initialEntries: ['/projects/project-1'],
  });

  return { router, ...render(<RouterProvider router={router} />) };
};

const projectSelectionSummary = {
  is_enabled: true,
  status: 'in_progress',
  total_sessions: 2,
  submitted_sessions: 1,
  in_progress_sessions: 1,
  closed_sessions: 0,
  selected_count: 6,
  latest_activity_at: '2026-04-18T00:00:00Z',
};

const projectProofingShareLink = (overrides: Partial<ShareLink> = {}): ShareLink => ({
  id: 'link-1',
  scope_type: 'project',
  project_id: 'project-1',
  label: 'Client proofing',
  is_active: true,
  expires_at: null,
  views: 0,
  zip_downloads: 0,
  single_downloads: 0,
  created_at: '2026-04-18T00:00:00Z',
  updated_at: '2026-04-18T00:00:00Z',
  selection_summary: projectSelectionSummary,
  ...overrides,
});

const preview: AppearancePreview = {
  title: 'Project preview',
  date: '18.04.2026',
  photographer: 'Project photographer',
  cover: null,
  automatic_cover: null,
  galleries: [],
  active_gallery_id: null,
  photos: [],
  total_photos: 0,
};

describe('ProjectPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(appearanceService.getPreview).mockResolvedValue(preview);

    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(projectService.getProject).mockResolvedValue({
      id: 'project-1',
      owner_id: 'user-1',
      name: 'Wedding Weekend',
      created_at: '2026-04-18T00:00:00Z',
      shooting_date: '2026-04-18',
      manual_order: 1,
      active_share_link_count: 1,
      latest_share_link_id: 'link-1',
      active_viewers_count: 0,
      last_activity_at: '2026-04-18T00:00:00Z',
      preview_thumbnail_urls: [],
      gallery_count: 2,
      visible_gallery_count: 1,
      total_photo_count: 12,
      total_size_bytes: 1024,
      has_active_share_links: true,
      cover_photo_thumbnail_url: null,
      cover_photo_id: null,
      cover_focal_x: 50,
      cover_focal_y: 50,
      cover_display_option: 'centered_title',
      title_font: 'pt_sans',
      title_position: 'auto',
      public_photo_spacing: 'medium',
      public_color_scheme: 'light',
      galleries: [
        {
          id: 'gallery-1',
          owner_id: 'user-1',
          project_id: 'project-1',
          project_name: 'Wedding Weekend',
          project_position: 0,
          project_visibility: 'listed',
          name: 'Photos',
          created_at: '2026-04-18T00:00:00Z',
          shooting_date: '2026-04-18',
          cover_photo_id: null,
          photo_count: 8,
          total_size_bytes: 512,
          has_active_share_links: true,
          cover_photo_thumbnail_url: null,
        },
        {
          id: 'gallery-2',
          owner_id: 'user-1',
          project_id: 'project-1',
          project_name: 'Wedding Weekend',
          project_position: 1,
          project_visibility: 'direct_only',
          name: '3eds',
          created_at: '2026-04-18T00:00:00Z',
          shooting_date: '2026-04-18',
          cover_photo_id: null,
          photo_count: 4,
          total_size_bytes: 512,
          has_active_share_links: false,
          cover_photo_thumbnail_url: null,
        },
      ],
    });

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValue([
      {
        id: 'link-1',
        scope_type: 'project',
        project_id: 'project-1',
        label: 'Client proofing',
        is_active: true,
        expires_at: null,
        views: 0,
        zip_downloads: 0,
        single_downloads: 0,
        created_at: '2026-04-18T00:00:00Z',
        updated_at: '2026-04-18T00:00:00Z',
      },
    ] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValue([
      {
        id: 'link-1',
        scope_type: 'project',
        project_id: 'project-1',
        label: 'Client proofing',
        is_active: true,
        expires_at: null,
        views: 0,
        zip_downloads: 0,
        single_downloads: 0,
        created_at: '2026-04-18T00:00:00Z',
        updated_at: '2026-04-18T00:00:00Z',
      },
    ] as any);
  });

  afterEach(async () => { await act(() => changeLocale('en-US')); });

  it('renders a single polite layout skeleton during the initial project request', async () => {
    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.getProject).mockReturnValueOnce(new Promise(() => undefined));

    const { container } = renderProjectPage();

    expect(screen.getByRole('status', { name: 'Loading project' })).toHaveAttribute(
      'aria-live',
      'polite',
    );
    expect(screen.getByTestId('project-page-skeleton')).toBeInTheDocument();
    expect(container.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(10);
    expect(screen.queryByText('Loading project…')).not.toBeInTheDocument();
  });

  it('reuses the gallery share-links section UI for project links', async () => {
    renderProjectPage();

    const headings = await screen.findAllByRole('heading', { level: 1, name: 'Wedding Weekend' });
    expect(headings.length).toBeGreaterThan(0);
    expect(headings[0]).toHaveClass('wrap-anywhere');
    expect(await screen.findByRole('heading', { name: /share links/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create new share link/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /all links/i })).toBeInTheDocument();
    expect(screen.getByText('Client proofing')).toBeInTheDocument();
  });

  it('keeps gallery-name keystrokes local without rerendering the overview or gallery cards', async () => {
    const user = userEvent.setup();
    const { ProjectOverview } = await import('../../components/project-page/ProjectOverview');
    const { EnhancedGalleryCard } = await import('../../components/dashboard/EnhancedGalleryCard');
    renderProjectPage();
    await user.click(await screen.findByRole('button', { name: 'Rename Photos' }));
    const overviewRenders = vi.mocked(ProjectOverview).mock.calls.length;
    const cardRenders = vi.mocked(EnhancedGalleryCard).mock.calls.length;
    const input = screen.getByRole('textbox', { name: 'Rename gallery input' });
    await user.type(input, 'abcdefghijkl');
    expect(input).toHaveValue('Photosabcdefghijkl');
    expect(vi.mocked(ProjectOverview).mock.calls).toHaveLength(overviewRenders);
    expect(vi.mocked(EnhancedGalleryCard).mock.calls).toHaveLength(cardRenders);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Rename gallery input' })).not.toBeInTheDocument();
  });

  it('opens the project studio from the cover and returns focus to Edit presentation', async () => {
    const user = userEvent.setup();
    renderProjectPage();
    const edit = await screen.findByRole('button', { name: 'Edit presentation' });
    expect(appearanceService.getPreview).not.toHaveBeenCalled();
    expect(projectService.getProjectPhotos).not.toHaveBeenCalled();
    await user.click(edit);
    const studio = await screen.findByRole('dialog', { name: 'Wedding Weekend' });
    expect(appearanceService.getPreview).toHaveBeenCalledWith('project', 'project-1', { offset: 0 });
    await user.click(within(studio).getByRole('button', { name: 'Apply to all galleries' }));
    const confirmation = await screen.findByRole('dialog', { name: 'Apply to 2 galleries?' });
    await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await user.click(within(studio).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(edit).toHaveFocus());
    expect(screen.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('aria-selected', 'true');
  });

  it('honors a pending project-settings action before project data arrives', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem(PENDING_ACTION_KEY, 'project-settings');
    renderProjectPage();
    const dialog = await screen.findByRole('dialog', { name: 'Wedding Weekend' });
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    const open = await screen.findByRole('button', { name: 'Open editor' });
    await waitFor(() => expect(open).toHaveFocus());
    expect(screen.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps preview and listed-only cover pages lazy when switching appearance tabs', async () => {
    const user = userEvent.setup();
    renderProjectPage();
    await user.click(await screen.findByRole('tab', { name: 'Appearance' }));
    expect(screen.getByText(/Project links use this design/)).toBeVisible();
    expect(appearanceService.getPreview).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Open editor' }));
    await user.click(await screen.findByRole('tab', { name: 'Cover' }));
    expect(projectService.getProjectPhotos).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Choose cover' }));
    expect(await screen.findByText('No photos or videos are ready yet.')).toBeInTheDocument();
    expect(projectService.getProjectPhotos).toHaveBeenCalledExactlyOnceWith('project-1', {
      limit: 100, offset: 0, listed_only: true,
    });
  });

  it('reflects the saved project style in the summary and on reopening', async () => {
    const user = userEvent.setup();
    renderProjectPage();
    await user.click(await screen.findByRole('button', { name: 'Edit presentation' }));
    const project = await vi.mocked(projectService.getProject).mock.results[0].value;
    vi.mocked(projectService.updateProject).mockResolvedValueOnce({
      ...project,
      title_font: 'pt_serif',
      title_position: 'bottom_left',
      cover_display_option: 'minimalist',
      public_photo_spacing: 'large',
    });
    await user.click(screen.getByRole('button', { name: 'Editorial' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(projectService.updateProject).toHaveBeenCalledExactlyOnceWith('project-1', {
      title_font: 'pt_serif',
      title_position: 'bottom_left',
      cover_display_option: 'minimalist',
      public_photo_spacing: 'large',
    });
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('heading', { name: 'Editorial' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open editor' }));
    expect(await screen.findByRole('button', { name: 'Editorial' })).toHaveAttribute('aria-pressed', 'true');
    expect(projectService.getProject).toHaveBeenCalledTimes(1);
  });

  it('only offers client preview for active, unexpired project links', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([
      projectProofingShareLink({ id: 'inactive', is_active: false }),
      projectProofingShareLink({ id: 'expired', expires_at: '2000-01-01T00:00:00Z' }),
      projectProofingShareLink({ id: 'current', is_active: true, expires_at: null }),
    ]);
    renderProjectPage();
    expect(await screen.findByRole('link', { name: /open client view/i })).toHaveAttribute(
      'href',
      '/share/current',
    );
    expect(screen.getByText('1 active project link')).toBeInTheDocument();
  });

  it('blocks the folder picker and gallery creation while an upload owns the workspace', async () => {
    Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', { configurable: true, value: '' });
    try {
      render(<UploadWorkspaceContext.Provider value={{ canStage: false, busy: true, visible: false, stage: vi.fn(), restore: vi.fn(), subscribe: () => () => {} }}>
        <MemoryRouter initialEntries={['/projects/project-1']}><Routes><Route path="/projects/:id" element={<ProjectPage />} /></Routes></MemoryRouter>
      </UploadWorkspaceContext.Provider>);
      await userEvent.click(await screen.findByRole('button', { name: 'Project options' }));
      const input = screen.getByLabelText('Choose a folder to upload into a new gallery');
      const click = vi.spyOn(input, 'click');
      await userEvent.click(screen.getByRole('button', { name: 'Upload folder' }));
      expect(click).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { files: [new File(['image'], 'photo.jpg', { type: 'image/jpeg' })] } });
      expect(projectService.createProjectGallery).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(HTMLInputElement.prototype, 'webkitdirectory'); }
  });

  it('uploads a folder into a new gallery when the project already has galleries', async () => {
    Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', {
      configurable: true,
      value: '',
    });
    try {
      const user = userEvent.setup();
      const { projectService } = await import('../../services/projectService');
      const project = await projectService.getProject('project-1');
      vi.mocked(projectService.createProjectGallery).mockResolvedValueOnce({
        ...project.galleries[0],
        id: 'folder-gallery',
        name: 'Reception',
        public_sort_by: 'uploaded_at',
        public_sort_order: 'asc',
        cover_focal_x: 50,
        cover_focal_y: 50,
        cover_display_option: 'centered_title',
        public_photo_spacing: 'medium',
        public_color_scheme: 'light',
      });
      const router = createMemoryRouter(
        [
          { path: '/projects/:id', element: <ProjectPage /> },
          { path: '/projects/:projectId/galleries/:galleryId', element: <p>New gallery</p> },
        ],
        { initialEntries: ['/projects/project-1'] },
      );
      render(<RouterProvider router={router} />);

      await user.click(await screen.findByRole('button', { name: 'Project options' }));
      const uploadButton = await screen.findByRole('button', { name: 'Upload folder' });
      const input = screen.getByLabelText('Choose a folder to upload into a new gallery');
      const clickSpy = vi.spyOn(input, 'click');
      await user.click(uploadButton);
      expect(clickSpy).toHaveBeenCalledOnce();

      const files = ['Reception/one.jpg', 'Reception/two.jpg', 'Reception/nested/skip.jpg'].map(
        (path) => {
          const file = new File(['image'], path.split('/').pop()!, { type: 'image/jpeg' });
          Object.defineProperty(file, 'webkitRelativePath', { value: path });
          return file;
        },
      );
      fireEvent.change(input, { target: { files } });

      await screen.findByText('New gallery');
      expect(projectService.createProjectGallery).toHaveBeenCalledExactlyOnceWith('project-1', {
        name: 'Reception',
        shooting_date: '2026-04-18',
        project_visibility: 'listed',
      });
      expect(router.state.location.pathname).toBe('/projects/project-1/galleries/folder-gallery');
      expect(consumePendingFiles('folder-gallery')).toEqual(files.slice(0, 2));
    } finally {
      consumePendingFiles('folder-gallery');
      delete (HTMLInputElement.prototype as unknown as Record<string, unknown>).webkitdirectory;
    }
  });

  it('requires confirmation before deleting a project share link', async () => {
    const user = userEvent.setup();
    const { shareLinkService } = await import('../../services/shareLinkService');

    renderProjectPage();

    await screen.findByText('Client proofing');
    await user.click(screen.getByRole('button', { name: /delete link/i }));

    expect(await screen.findByText('Delete share link')).toBeInTheDocument();
    expect(
      screen.getByText(/permanently remove the share link and its analytics data/i),
    ).toBeInTheDocument();
    expect(shareLinkService.deleteProjectShareLink).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      expect(shareLinkService.deleteProjectShareLink).toHaveBeenCalledWith('project-1', 'link-1');
    });
  });
  it('shows an error banner when deleting a project share link fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const { shareLinkService } = await import('../../services/shareLinkService');

      vi.mocked(shareLinkService.deleteProjectShareLink).mockRejectedValueOnce(
        new Error('Delete failed'),
      );

      renderProjectPage();

      await screen.findByText('Client proofing');
      await user.click(screen.getByRole('button', { name: /delete link/i }));
      await user.click(screen.getByRole('button', { name: /^delete$/i }));

      expect(await screen.findByText('Delete failed')).toBeInTheDocument();
      expect(errorLog).toHaveBeenCalledExactlyOnceWith(
        'Confirmation action failed:',
        expect.objectContaining({ message: 'Delete failed' }),
      );
    } finally {
      errorLog.mockRestore();
    }
  });
  it('lets project share creation expose selection settings', async () => {
    const user = userEvent.setup();

    renderProjectPage();

    await screen.findByRole('heading', { name: /share links/i });
    await user.click(screen.getByRole('button', { name: /create new share link/i }));

    const selectionTab = await screen.findByRole('tab', { name: /selection/i });
    expect(selectionTab).toBeInTheDocument();
    await user.click(selectionTab);
    expect(screen.getByText(/client photo selection/i)).toBeInTheDocument();
  });

  it('requests publication files for the project after confirmation and refreshes the project data', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    const { toast } = await import('sonner');

    vi.mocked(projectService.requestProjectPublication).mockResolvedValueOnce({
      requested_count: 9,
      skipped_count: 3,
    });

    renderProjectPage();
    await screen.findByRole('heading', { name: 'Wedding Weekend' });
    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('button', { name: /prepare publication files/i }));

    const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
    expect(projectService.requestProjectPublication).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));

    await waitFor(() =>
      expect(projectService.requestProjectPublication).toHaveBeenCalledWith('project-1'),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Preparing 9 photos for publishing; 3 already prepared',
      ),
    );
    expect(projectService.getProject).toHaveBeenCalledTimes(2);
    expect(projectService.getProjectPhotos).not.toHaveBeenCalled();
  });

  it.each([0, 12])(
    'uses the confirmed prepared count for an empty project response (%s)',
    async (skippedCount) => {
      const user = userEvent.setup();
      const { projectService } = await import('../../services/projectService');
      const { toast } = await import('sonner');

      vi.mocked(projectService.requestProjectPublication).mockResolvedValueOnce({
        requested_count: 0,
        skipped_count: skippedCount,
      });

      renderProjectPage();
      await screen.findByRole('heading', { name: 'Wedding Weekend' });
      await user.click(screen.getByRole('button', { name: 'Project options' }));
      await user.click(screen.getByRole('button', { name: /prepare publication files/i }));

      const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
      await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));

      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          skippedCount > 0
            ? 'All photos are already prepared for publishing'
            : 'No eligible photos are available for publishing',
        ),
      );
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.queryByText('No photos found')).not.toBeInTheDocument();
    },
  );

  it('reports no eligible photos on a publication 404 without fetching the picker', async () => {
    const user = userEvent.setup();
    vi.mocked(projectService.requestProjectPublication).mockRejectedValueOnce(
      new ApiError(404, 'No photos found'),
    );

    renderProjectPage();
    await screen.findByRole('heading', { name: 'Wedding Weekend' });
    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('button', { name: /prepare publication files/i }));
    const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
    await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('No eligible photos are available for publishing'),
    );
    expect(toast.info).not.toHaveBeenCalledWith('All photos are already prepared for publishing');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByText('No photos found')).not.toBeInTheDocument();
    expect(projectService.getProjectPhotos).not.toHaveBeenCalled();
  });

  it.each(['Project not found', 'Not Found'])(
    'preserves other publication 404 errors: %s',
    async (message) => {
      const user = userEvent.setup();
      const { projectService } = await import('../../services/projectService');
      const { toast } = await import('sonner');
      vi.mocked(projectService.requestProjectPublication).mockRejectedValueOnce(
        new ApiError(404, message),
      );

      renderProjectPage();
      await screen.findByRole('heading', { name: 'Wedding Weekend' });
      await user.click(screen.getByRole('button', { name: 'Project options' }));
      await user.click(screen.getByRole('button', { name: /prepare publication files/i }));
      const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
      await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(toast.info).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Project options' }));
      expect(screen.getByRole('button', { name: /prepare publication files/i })).toBeEnabled();
    },
  );

  it('renames the project from the project actions', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    vi.mocked(projectService.updateProject).mockResolvedValueOnce({
      id: 'project-1',
      owner_id: 'user-1',
      name: 'Renamed Weekend',
      created_at: '2026-04-18T00:00:00Z',
      shooting_date: '2026-04-18',
      gallery_count: 2,
      visible_gallery_count: 1,
      total_photo_count: 12,
      total_size_bytes: 1024,
      has_active_share_links: true,
      cover_photo_thumbnail_url: null,
    } as any);

    renderProjectPage();

    const pageHeadings = await screen.findAllByRole('heading', {
      level: 1,
      name: 'Wedding Weekend',
    });
    expect(pageHeadings.length).toBeGreaterThan(0);
    expect(pageHeadings[0]).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('button', { name: /rename project/i }));

    const nameInput = screen.getByLabelText(/project name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed Weekend');
    await user.click(screen.getByRole('button', { name: /save name/i }));

    await waitFor(() => {
      expect(projectService.updateProject).toHaveBeenCalledWith('project-1', {
        name: 'Renamed Weekend',
      });
    });
  });

  it('creates a project gallery when Enter is pressed in Add gallery to project', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    vi.mocked(projectService.createProjectGallery).mockResolvedValueOnce({} as any);

    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /add gallery/i }));
    expect(screen.getByLabelText(/shooting date/i)).toHaveTextContent(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date('2026-04-18')));
    await user.type(screen.getByLabelText(/gallery name/i), 'Highlights{Enter}');

    await waitFor(() => {
      expect(projectService.createProjectGallery).toHaveBeenCalledWith(
        'project-1',
        expect.objectContaining({
          name: 'Highlights',
          shooting_date: '2026-04-18',
          project_visibility: 'listed',
        }),
      );
    });
  });

  it('renders project galleries as full gallery cards instead of tab buttons', async () => {
    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '3eds' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Photos' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '3eds' })).not.toBeInTheDocument();
    expect(screen.getAllByText('Visible in project').length).toBeGreaterThan(0);
    expect(screen.getByText('Direct link only')).toBeInTheDocument();
    expect(screen.getByLabelText('Change project visibility for Photos')).toBeInTheDocument();
    expect(screen.getByLabelText('Change project visibility for 3eds')).toBeInTheDocument();
    const photosCard = screen.getByRole('article', {
      name: 'Photos. 8 photos, 512 Bytes, Apr 18, 2026.',
    });
    const secondaryCard = screen.getByRole('article', {
      name: '3eds. 4 photos, 512 Bytes, Apr 18, 2026.',
    });
    expect(within(photosCard).getByText('8')).toBeInTheDocument();
    expect(within(photosCard).getByText('512 Bytes')).toBeInTheDocument();
    expect(within(photosCard).getByText('Apr 18, 2026')).toBeInTheDocument();
    expect(within(secondaryCard).getByText('4')).toBeInTheDocument();
    expect(within(secondaryCard).getByText('512 Bytes')).toBeInTheDocument();
    expect(within(secondaryCard).getByText('Apr 18, 2026')).toBeInTheDocument();
  });

  it('ignores late preview and save responses after navigating to another project', async () => {
    const user = userEvent.setup();
    const previousPreview = Promise.withResolvers<AppearancePreview>();
    const previousSave = Promise.withResolvers<Project>();
    vi.mocked(appearanceService.getPreview).mockReturnValueOnce(previousPreview.promise);
    vi.mocked(projectService.updateProject).mockReturnValueOnce(previousSave.promise);
    const { router } = renderRoutedProjectPage();
    await user.click(await screen.findByRole('button', { name: 'Edit presentation' }));
    const first = await vi.mocked(projectService.getProject).mock.results[0].value;
    await user.click(screen.getByRole('button', { name: 'Cinema' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(projectService.updateProject).toHaveBeenCalledOnce();

    vi.mocked(projectService.getProject).mockResolvedValueOnce({
      ...first, id: 'project-2', name: 'Second Project',
    });
    await act(async () => {
      await router.navigate('/projects/project-2');
    });
    await screen.findByRole('heading', { level: 1, name: 'Second Project' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit presentation' }));
    const frame = await screen.findByTitle<HTMLIFrameElement>('Gallery preview');
    await waitFor(() => expect(frame.contentDocument?.body).toHaveTextContent('Project preview'));
    expect(appearanceService.getPreview).toHaveBeenLastCalledWith('project', 'project-2', { offset: 0 });

    await act(async () => {
      previousPreview.resolve({ ...preview, title: 'Old preview' });
      previousSave.resolve({ ...first, title_font: 'oswald', public_color_scheme: 'dark' });
      await Promise.all([previousPreview.promise, previousSave.promise]);
    });
    expect(frame.contentDocument?.body).toHaveTextContent('Project preview');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText(/PT Sans · auto · light theme/)).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Second Project' })).toBeInTheDocument();
  });

  it('shows persisted project gallery order on the cards', async () => {
    renderProjectPage();

    await screen.findByRole('heading', { name: 'Photos' });
    expect(screen.getByText('Position 1 of 2')).toBeInTheDocument();
    expect(screen.getByText('Position 2 of 2')).toBeInTheDocument();
  });

  it('shows project share rules from a compact info button', async () => {
    const user = userEvent.setup();

    renderProjectPage();

    await screen.findByRole('heading', { name: 'Photos' });

    expect(screen.queryByText('Project share logic')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /project share delivery rules/i }));

    expect(await screen.findByText('Project share logic')).toBeInTheDocument();
    expect(screen.getByText('Listed galleries show')).toBeInTheDocument();
  });

  it('updates an open gallery deletion warning without losing its proofing counts or gallery name', async () => {
    const user = userEvent.setup();
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);

    renderProjectPage();

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 project link/i),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText('Delete 3eds'));

    expect(
      await screen.findByText(/can remove photos that clients already selected/i),
    ).toBeInTheDocument();

    await act(() => changeLocale('ru-RU'));

    expect(screen.getByText(/Удалить галерею «3eds».*2 активных или отправленных сеанса отбора по 1 ссылке.*клиенты могут потерять уже отобранные фотографии/)).toBeInTheDocument();
    expect(projectService.getProject).toHaveBeenCalledOnce();
  });

  it('warns before hiding a gallery from the project when proofing sessions already exist', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);

    renderProjectPage();

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 project link/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Change project visibility for Photos'));
    const visibilityPanel = (await screen.findByText('Project visibility')).parentElement;
    expect(visibilityPanel).not.toBeNull();
    fireEvent.click(within(visibilityPanel!).getByRole('button', { name: /direct link only/i }));

    expect(await screen.findByText('Hide gallery from project share?')).toBeInTheDocument();
  });

  it('warns before reordering galleries when proofing sessions already exist', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);

    renderProjectPage();

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 project link/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Change project visibility for 3eds'));
    const visibilityPanel = (await screen.findByText('Project visibility')).parentElement;
    expect(visibilityPanel).not.toBeNull();
    fireEvent.click(within(visibilityPanel!).getByRole('button', { name: /move earlier/i }));

    expect(await screen.findByText('Reorder project galleries?')).toBeInTheDocument();
  });

  it('reorders galleries through the atomic project endpoint', async () => {
    const { projectService } = await import('../../services/projectService');

    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Change project visibility for 3eds'));
    });
    const visibilityPanel = (await screen.findByText('Project visibility')).parentElement;
    expect(visibilityPanel).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(visibilityPanel!).getByRole('button', { name: /move earlier/i }));
    });

    expect(projectService.reorderProjectGalleries).toHaveBeenCalledWith('project-1', [
      'gallery-2',
      'gallery-1',
    ]);
    expect(
      screen.getByText('Position 1 of 2').parentElement?.previousElementSibling,
    ).toHaveTextContent('3eds');
    expect(
      screen.getByText('Position 2 of 2').parentElement?.previousElementSibling,
    ).toHaveTextContent('Photos');
    expect(screen.getByText('3eds is now position 1 of 2.')).toBeInTheDocument();
  });

  it('restores the previous gallery order when persistence fails', async () => {
    const { projectService } = await import('../../services/projectService');

    vi.mocked(projectService.reorderProjectGalleries).mockRejectedValueOnce(
      new Error('Reorder failed'),
    );

    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Change project visibility for 3eds'));
    const visibilityPanel = (await screen.findByText('Project visibility')).parentElement;
    expect(visibilityPanel).not.toBeNull();
    fireEvent.click(within(visibilityPanel!).getByRole('button', { name: /move earlier/i }));

    expect(await screen.findByText('Reorder failed')).toBeInTheDocument();
    expect(
      screen.getByText('Position 1 of 2').parentElement?.previousElementSibling,
    ).toHaveTextContent('Photos');
    expect(
      screen.getByText('Position 2 of 2').parentElement?.previousElementSibling,
    ).toHaveTextContent('3eds');
    expect(
      screen.getByText('Could not move 3eds. The previous gallery order was restored.'),
    ).toBeInTheDocument();
  });

  it('reconciles a successful reorder without dropping a concurrently loaded gallery', async () => {
    const { projectService } = await import('../../services/projectService');

    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    const initialProject = await vi.mocked(projectService.getProject).mock.results[0].value;
    vi.mocked(projectService.getProject).mockResolvedValueOnce({
      ...initialProject,
      gallery_count: 3,
      visible_gallery_count: 2,
      galleries: [
        ...initialProject.galleries,
        {
          ...initialProject.galleries[0],
          id: 'gallery-3',
          name: 'After Party',
          project_position: 2,
        },
      ],
    });

    fireEvent.click(screen.getByLabelText('Change project visibility for 3eds'));
    const visibilityPanel = (await screen.findByText('Project visibility')).parentElement;
    expect(visibilityPanel).not.toBeNull();
    fireEvent.click(within(visibilityPanel!).getByRole('button', { name: /move earlier/i }));

    expect(await screen.findByRole('heading', { name: 'After Party' })).toBeInTheDocument();
    expect(
      screen.getByText('Position 1 of 3').parentElement?.previousElementSibling,
    ).toHaveTextContent('3eds');
    expect(
      screen.getByText('Position 2 of 3').parentElement?.previousElementSibling,
    ).toHaveTextContent('Photos');
    expect(
      screen.getByText('Position 3 of 3').parentElement?.previousElementSibling,
    ).toHaveTextContent('After Party');
  });

  it('refreshes project state after creating a gallery share link', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.createShareLink).mockResolvedValueOnce({
      id: 'gallery-link-1',
      gallery_id: 'gallery-1',
      scope_type: 'gallery',
      expires_at: null,
      views: 0,
      zip_downloads: 0,
      single_downloads: 0,
      created_at: '2026-04-18T00:00:00Z',
    } as any);

    renderProjectPage();

    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    vi.mocked(projectService.getProject).mockReturnValueOnce(new Promise(() => undefined));
    await user.click(screen.getByLabelText('Share Photos'));
    await user.click(await screen.findByRole('button', { name: /^Create link$/i }));

    expect(shareLinkService.createShareLink).toHaveBeenCalledWith('gallery-1', {
      label: null,
      is_active: true,
      expires_at: null,
    });
    expect(projectService.getProject).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('Photos').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('project-page-skeleton')).not.toBeInTheDocument();
  });

  it('warns before deleting the whole project when project proofing sessions already exist', async () => {
    const user = userEvent.setup();
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      projectProofingShareLink(),
    ] as any);

    renderProjectPage();

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 project link/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('button', { name: /delete project/i }));

    expect(await screen.findByText('Delete project?')).toBeInTheDocument();
    expect(
      screen.getByText(
        /can invalidate active proofing sessions and remove photos clients already selected/i,
      ),
    ).toBeInTheDocument();
  });

  it('warns before deleting a gallery when only a direct gallery share has active selection sessions', async () => {
    const user = userEvent.setup();
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      {
        id: 'gallery-link-1',
        scope_type: 'gallery',
        gallery_id: 'gallery-2',
        label: 'Direct 3eds proof',
        is_active: true,
        expires_at: null,
        views: 0,
        zip_downloads: 0,
        single_downloads: 0,
        created_at: '2026-04-18T00:00:00Z',
        updated_at: '2026-04-18T00:00:00Z',
        selection_summary: projectSelectionSummary,
      },
    ] as any);

    renderProjectPage();

    await screen.findByRole('heading', { name: 'Photos' });
    await user.click(screen.getByLabelText('Delete 3eds'));

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 share link/i),
    ).toBeInTheDocument();
  });

  it('warns before deleting the whole project when only a direct gallery share has active selection sessions', async () => {
    const user = userEvent.setup();
    const { shareLinkService } = await import('../../services/shareLinkService');

    vi.mocked(shareLinkService.getProjectShareLinks).mockResolvedValueOnce([] as any);
    vi.mocked(shareLinkService.getProjectWarningShareLinks).mockResolvedValueOnce([
      {
        id: 'gallery-link-1',
        scope_type: 'gallery',
        gallery_id: 'gallery-1',
        label: 'Direct Photos proof',
        is_active: true,
        expires_at: null,
        views: 0,
        zip_downloads: 0,
        single_downloads: 0,
        created_at: '2026-04-18T00:00:00Z',
        updated_at: '2026-04-18T00:00:00Z',
        selection_summary: projectSelectionSummary,
      },
    ] as any);

    renderProjectPage();

    await screen.findByRole('heading', { name: 'Photos' });
    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('button', { name: /delete project/i }));

    expect(
      await screen.findByText(/active\/submitted selection sessions across 1 share link/i),
    ).toBeInTheDocument();
  });
});
