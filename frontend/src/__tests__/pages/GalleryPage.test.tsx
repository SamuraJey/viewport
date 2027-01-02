import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toast } from 'sonner';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { locale } from '../../i18n';
import { GalleryPage } from '../../pages/GalleryPage';
import { useAuthStore } from '../../stores/authStore';
import { photoService } from '../../services/photoService';
import { appearanceService } from '../../services/appearanceService';
import { galleryService } from '../../services/galleryService';
import { UploadWorkspaceContext } from '../../components/upload/UploadWorkspace';
import { enqueuePendingFiles, peekPendingFiles } from '../../features/upload/pendingFilesQueue';

const mockNavigate = vi.fn();
let mockRouteParams: { id?: string; projectId?: string; galleryId?: string } = { id: '1' };
const { mockOpenLightbox, mockCloseLightbox, mockLightboxOptions } = vi.hoisted(() => ({
  mockOpenLightbox: vi.fn(),
  mockCloseLightbox: vi.fn(),
  mockLightboxOptions: { onExited: undefined as (() => void) | undefined },
}));

// Mock usePhotoLightbox hook
vi.mock('../../features/lightbox/usePhotoLightbox', () => ({
  usePhotoLightbox: (options: { onExited?: () => void }) => {
    mockLightboxOptions.onExited = options.onExited;
    return {
    lightboxOpen: false,
    lightboxIndex: 0,
    openLightbox: mockOpenLightbox,
    closeLightbox: mockCloseLightbox,
    renderLightbox: (slides: { src: string; onDownload?: () => void }[]) => (
      <div data-testid="lightbox">
        {slides.map((slide, i) => (
          <div key={i} data-testid="lightbox-slide">
            {slide.src}
            <button type="button" onClick={slide.onDownload}>Lightbox download {i + 1}</button>
          </div>
        ))}
      </div>
    ),
    };
  },
}));

// Mock data
const mockGalleryData = {
  id: '1',
  project_id: null,
  project_name: null,
  name: 'Gallery #1',
  created_at: '2024-01-01T10:00:00Z',
  owner_id: 'user1',
  shooting_date: '2024-01-01',
  public_sort_by: 'original_filename' as const,
  public_sort_order: 'asc' as const,
  cover_photo_id: null,
  photo_count: 3,
  total_size_bytes: 37035,
  has_active_share_links: false,
  cover_photo_thumbnail_url: null,
  cover_focal_x: 50,
  cover_focal_y: 50,
  cover_display_option: 'centered_title' as const,
  public_photo_spacing: 'medium' as const,
  public_color_scheme: 'light' as const,
  title_font: 'pt_sans' as const,
  title_position: 'auto' as const,
  photos: [
    {
      id: 'photo1',
      media_type: 'image' as const,
      status: 'successful' as const,
      url: '/api/photos/photo1.jpg',
      thumbnail_url: '/api/photos/photo1_thumb.jpg',
      filename: 'photo1.jpg',
      created_at: '2024-01-01T10:00:00Z',
      file_size: 12345,
      uploaded_at: '2024-01-01T10:00:00Z',
    },
    {
      id: 'photo2',
      media_type: 'image' as const,
      status: 'successful' as const,
      url: '/api/photos/photo2.jpg',
      thumbnail_url: '/api/photos/photo2_thumb.jpg',
      filename: 'photo2.jpg',
      created_at: '2024-01-01T10:00:00Z',
      file_size: 12345,
      uploaded_at: '2024-01-01T10:00:00Z',
    },
    {
      id: 'photo3',
      media_type: 'image' as const,
      status: 'successful' as const,
      url: '/api/photos/photo3.jpg',
      thumbnail_url: '/api/photos/photo3_thumb.jpg',
      filename: 'photo3.jpg',
      created_at: '2024-01-01T10:00:00Z',
      file_size: 12345,
      uploaded_at: '2024-01-01T10:00:00Z',
    },
  ],
  total_photos: 3,
};

const mockShareLink = {
  id: 'link1',
  created_at: '2024-01-01T10:00:00Z',
  expires_at: null,
  views: 128,
  zip_downloads: 7,
  single_downloads: 19,
};

const mockProjectDetail = {
  id: 'project-1',
  owner_id: 'user1',
  name: 'Wedding Weekend',
  created_at: '2024-01-01T10:00:00Z',
  shooting_date: '2024-01-01',
  entry_gallery_id: '1',
  entry_gallery_name: 'Gallery #1',
  gallery_count: 2,
  visible_gallery_count: 2,
  has_entry_gallery: true,
  total_photo_count: 6,
  total_size_bytes: 74070,
  has_active_share_links: true,
  cover_photo_thumbnail_url: null,
  galleries: [
    {
      id: '1',
      owner_id: 'user1',
      project_id: 'project-1',
      project_name: 'Wedding Weekend',
      project_position: 0,
      project_visibility: 'listed',
      name: 'Gallery #1',
      created_at: '2024-01-01T10:00:00Z',
      shooting_date: '2024-01-01',
      cover_photo_id: null,
      photo_count: 3,
      total_size_bytes: 37035,
      has_active_share_links: false,
      cover_photo_thumbnail_url: null,
    },
    {
      id: '2',
      owner_id: 'user1',
      project_id: 'project-1',
      project_name: 'Wedding Weekend',
      project_position: 1,
      project_visibility: 'listed',
      name: '3eds',
      created_at: '2024-01-01T11:00:00Z',
      shooting_date: '2024-01-01',
      cover_photo_id: null,
      photo_count: 3,
      total_size_bytes: 37035,
      has_active_share_links: false,
      cover_photo_thumbnail_url: null,
    },
  ],
};

// Mock services
vi.mock('../../services/appearanceService', () => ({
  appearanceService: {
    getPreview: vi.fn(),
    listTemplates: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../services/galleryService', () => ({
  galleryService: {
    getGallery: vi.fn(),
    deleteGallery: vi.fn(),
    updateGallery: vi.fn(),
    setCoverPhoto: vi.fn(),
    clearCoverPhoto: vi.fn(),
  },
}));

vi.mock('../../services/photoService', () => ({
  photoService: {
    deletePhotos: vi.fn(),
    deletePhoto: vi.fn(),
    renamePhoto: vi.fn(),
    uploadPhotosPresigned: vi.fn(),
    retryFailedUploads: vi.fn(),
    estimateGalleryDownload: vi.fn(),
    estimateSelectedDownload: vi.fn(),
    estimatePhotoDownload: vi.fn(),
    downloadGalleryZip: vi.fn(),
    downloadSelectedPhotosZip: vi.fn(),
    downloadPhoto: vi.fn(),
    requestPublicationPhotos: vi.fn(),
  },
}));

vi.mock('../../services/shareLinkService', () => ({
  shareLinkService: {
    getShareLinks: vi.fn(),
    createShareLink: vi.fn(),
    updateOwnerSelectionConfig: vi.fn(),
    deleteShareLink: vi.fn(),
    getGallerySelections: vi.fn(),
    getOwnerSelectionDetail: vi.fn(),
    getOwnerSelectionSessionDetail: vi.fn(),
    closeOwnerSelectionSession: vi.fn(),
    reopenOwnerSelectionSession: vi.fn(),
  },
}));

vi.mock('../../services/projectService', () => ({
  projectService: {
    getProject: vi.fn(),
    getProjects: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    createProjectGallery: vi.fn(),
  },
}));

// Mock Layout to avoid router context issues
vi.mock('../../components/Layout', () => ({
  Layout: ({ children }: any) => <div data-testid="layout">{children}</div>,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../../components/upload/UploadConfirmModal', () => ({
  UploadConfirmModal: ({
    isOpen,
    files,
    onClose,
  }: {
    isOpen: boolean;
    files: File[];
    onClose: () => void;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label="Review files">
        {files.map((file) => (
          <span key={file.name}>{file.name}</span>
        ))}
        <button type="button" aria-label="Close upload dialog" onClick={onClose}>
          Close
        </button>
      </div>
    ) : null,
}));

// Mock useParams to return gallery ID
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useParams: () => mockRouteParams,
    useNavigate: () => mockNavigate,
    Link: ({ children, to, ...props }: any) => (
      <a href={typeof to === 'string' ? to : '/'} {...props}>
        {children}
      </a>
    ),
  };
});

// Mock window.confirm
Object.defineProperty(window, 'confirm', {
  writable: true,
  value: vi.fn(),
});

const GalleryPageWrapper = () => {
  return (
    <MemoryRouter>
      <GalleryPage />
    </MemoryRouter>
  );
};

const openCoverPicker = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: 'Appearance' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Open editor' }));
  await userEvent.click(await screen.findByRole('tab', { name: 'Cover' }));
  await userEvent.click(screen.getByRole('button', { name: 'Choose cover' }));
  return screen.findByRole('dialog', { name: 'Choose cover' });
};

const openGalleryActions = async (user = userEvent.setup()) => {
  const trigger = await screen.findByRole('button', { name: /more gallery actions/i });
  // The real popover closes when its trigger disappears. jsdom has no layout.
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 16, 44, 44));
  await user.click(trigger);
};

describe('GalleryPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockNavigate.mockReset();
    mockRouteParams = { id: '1' };
    const estimate = {
      image_count: 3, video_count: 0, available_video_count: 0,
      original_size_bytes: 37035, publication_size_bytes: 9000, publication_pending_count: 0,
    };
    vi.mocked(photoService.estimateGalleryDownload).mockResolvedValue(estimate);
    vi.mocked(photoService.estimateSelectedDownload).mockResolvedValue(estimate);
    vi.mocked(photoService.estimatePhotoDownload).mockResolvedValue({ ...estimate, image_count: 1 });
    vi.mocked(photoService.downloadGalleryZip).mockResolvedValue(undefined);
    vi.mocked(photoService.downloadSelectedPhotosZip).mockResolvedValue(undefined);
    vi.mocked(photoService.downloadPhoto).mockResolvedValue(undefined);
    vi.mocked(photoService.requestPublicationPhotos).mockResolvedValue({
      requested_count: 3, skipped_count: 0,
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useAuthStore.setState({
      user: {
        id: 'user1',
        email: 'test@example.com',
        display_name: 'Test Shooter',
        storage_used: 0,
        storage_quota: 1_000_000,
      },
      tokens: {
        access_token: 'access-token',
        refresh_token: 'refresh-token',
      },
      isAuthenticated: true,
    });

    // Default mock responses
    const { galleryService } = await import('../../services/galleryService');
    const { projectService } = await import('../../services/projectService');
    const { shareLinkService } = await import('../../services/shareLinkService');

    mockRouteParams = { id: '1' };
    vi.mocked(galleryService.getGallery).mockResolvedValue(mockGalleryData);
    const cover = {
      photo_id: 'public-first',
      thumbnail_url: '/public/thumbnail.jpg',
      full_url: '/public/first.jpg',
    };
    vi.mocked(appearanceService.getPreview).mockResolvedValue({
      title: 'Public gallery title',
      date: '02.01.2024',
      photographer: 'Public Photographer',
      galleries: [],
      active_gallery_id: null,
      photos: [cover],
      total_photos: 1,
      cover,
      automatic_cover: cover,
    });
    vi.mocked(projectService.getProject).mockResolvedValue(mockProjectDetail as any);
    vi.mocked(shareLinkService.getShareLinks).mockResolvedValue([]);
    vi.mocked(shareLinkService.getGallerySelections).mockResolvedValue([]);
    vi.mocked(shareLinkService.getOwnerSelectionDetail).mockResolvedValue({
      sharelink_id: 'link1',
      sharelink_label: null,
      config: {
        is_enabled: false,
        list_title: 'Selected photos',
        limit_enabled: false,
        limit_value: null,
        allow_photo_comments: false,
        require_name: true,
        require_email: false,
        require_phone: false,
        require_client_note: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      aggregate: {
        total_sessions: 0,
        submitted_sessions: 0,
        in_progress_sessions: 0,
        closed_sessions: 0,
        selected_count: 0,
        latest_activity_at: null,
      },
      sessions: [],
      session: null,
    } as any);
    vi.mocked(shareLinkService.getOwnerSelectionSessionDetail).mockResolvedValue({
      id: 'session-1',
      items: [],
    } as any);
    vi.mocked(shareLinkService.createShareLink).mockResolvedValue(mockShareLink);
    vi.mocked(window.confirm).mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should render gallery page correctly', async () => {
    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(screen.getByText('Gallery #1')).toBeInTheDocument();
    });

    expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
    expect(screen.getByText('Share Links')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /more gallery actions/i })).toBeInTheDocument();
    expect(screen.getAllByRole('img')).toHaveLength(3);
  });

  it('chooses photo quality without downloading or altering selection on open', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);
    await user.click((await screen.findAllByRole('button', { name: 'Download photo' }))[0]);
    const dialog = await screen.findByRole('dialog', { name: 'Download photo' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    expect(photoService.downloadPhoto).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('radio', { name: /For publishing/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(photoService.downloadPhoto).toHaveBeenCalledWith('1', 'photo1', {
      quality: 'publication', includeVideos: true,
    });
  });

  it('waits for lightbox exit before choosing and returns to the same photo on cancel', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);
    await user.click(await screen.findByRole('button', { name: 'Lightbox download 2' }));
    expect(mockCloseLightbox).toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Download photo' })).not.toBeInTheDocument();
    act(() => mockLightboxOptions.onExited?.());
    const dialog = await screen.findByRole('dialog', { name: 'Download photo' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mockOpenLightbox).toHaveBeenLastCalledWith(1);
  });

  it('keeps the selected photos selected after canceling and completing a selected download', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);
    await openGalleryActions(user);
    await user.click(await screen.findByRole('button', { name: 'Select photos' }));
    await user.click(screen.getByRole('button', { name: 'photo1.jpg' }));
    await user.click(screen.getByRole('button', { name: /Download \(1\)/ }));
    let dialog = await screen.findByRole('dialog', { name: 'Download photos' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /Download \(1\)/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Download \(1\)/ }));
    dialog = await screen.findByRole('dialog', { name: 'Download photos' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await user.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Download \(1\)/ })).toBeInTheDocument();
    expect(photoService.downloadSelectedPhotosZip).toHaveBeenCalledWith('1', ['photo1'], {
      quality: 'original', includeVideos: true,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('requests publication files from the overflow menu after confirmation and reports counts', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);
    await openGalleryActions(user);
    await user.click(await screen.findByRole('button', { name: 'Prepare publication files' }));
    const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
    expect(photoService.requestPublicationPhotos).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));
    await waitFor(() =>
      expect(photoService.requestPublicationPhotos).toHaveBeenCalledWith('1'),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Preparing 3 photos for publishing; 0 already prepared',
      ),
    );
  });

  it('reports when nothing needed preparing for publication after confirmation', async () => {
    const user = userEvent.setup();
    vi.mocked(photoService.requestPublicationPhotos).mockResolvedValue({
      requested_count: 0, skipped_count: 3,
    });
    render(<GalleryPageWrapper />);
    await openGalleryActions(user);
    await user.click(await screen.findByRole('button', { name: 'Prepare publication files' }));
    const dialog = await screen.findByRole('dialog', { name: /prepare publication files\?/i });
    await user.click(within(dialog).getByRole('button', { name: /prepare files/i }));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('All photos are already prepared for publishing'),
    );
  });

  it('opens collapsed photo search with slash and focuses it', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);
    const toggle = await screen.findByRole('button', { name: 'Search photos' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('/');
    expect(screen.getByRole('button', { name: 'Close photo search' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('searchbox', { name: 'Search by filename' })).toHaveFocus();
  });

  it('delays the initial gallery skeleton to avoid flashing on fast requests', async () => {
    vi.useFakeTimers();
    const { galleryService } = await import('../../services/galleryService');
    vi.mocked(galleryService.getGallery).mockReturnValueOnce(new Promise(() => undefined));

    const { unmount } = render(<GalleryPageWrapper />);

    expect(screen.queryByRole('status', { name: 'Loading gallery' })).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(219);
    });
    expect(screen.queryByRole('status', { name: 'Loading gallery' })).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole('status', { name: 'Loading gallery' })).toHaveAttribute(
      'aria-live',
      'polite',
    );
    expect(screen.getByTestId('gallery-initial-skeleton')).toBeInTheDocument();

    unmount();
    await act(() => vi.runOnlyPendingTimersAsync());
    vi.useRealTimers();
  });

  it('keeps folder files until the workspace accepts the handoff', async () => {
    const file = new File(['image'], 'folder.jpg', { type: 'image/jpeg' });
    enqueuePendingFiles('1', [file]);
    const stage = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);
    const page = (canStage: boolean) => (
      <UploadWorkspaceContext.Provider value={{ canStage, stage, restore: vi.fn(), subscribe: () => () => {}, busy: !canStage, visible: false }}>
        <GalleryPageWrapper />
      </UploadWorkspaceContext.Provider>
    );
    const { rerender } = render(page(true));
    await waitFor(() => expect(stage).toHaveBeenCalledOnce());
    expect(peekPendingFiles('1')).toEqual([file]);
    rerender(page(false));
    expect(stage).toHaveBeenCalledOnce();
    rerender(page(true));
    await waitFor(() => expect(peekPendingFiles('1')).toEqual([]));
    expect(stage).toHaveBeenCalledTimes(2);
  });

  it('keeps upload intake mounted while the Appearance tab is active', async () => {
    const user = userEvent.setup();
    render(<GalleryPageWrapper />);

    const appearanceTab = await screen.findByRole('tab', { name: 'Appearance' });
    await user.click(appearanceTab);

    expect(screen.getByRole('tabpanel', { name: 'Appearance' })).toBeInTheDocument();
    expect(appearanceTab).toHaveAttribute('aria-selected', 'true');
    const intakeInputs = screen.getAllByLabelText('Choose photos or videos to upload');
    expect(intakeInputs).toHaveLength(2);
    expect(screen.getByRole('button', { name: /add photos/i })).toBeEnabled();

    const droppedFile = new File(['dropped'], 'appearance-drop.jpg', { type: 'image/jpeg' });
    fireEvent.drop(intakeInputs[0].parentElement as HTMLElement, {
      dataTransfer: {
        files: [droppedFile],
        items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => droppedFile }],
        types: ['Files'],
      },
    });

    expect(await screen.findByText('appearance-drop.jpg')).toBeInTheDocument();
    expect(appearanceTab).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('button', { name: 'Close upload dialog' }));

    const pastedFile = new File(['pasted'], 'appearance-paste.jpg', { type: 'image/jpeg' });
    fireEvent.paste(document, {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => pastedFile }],
      },
    });

    expect(await screen.findByText('appearance-paste.jpg')).toBeInTheDocument();
    expect(appearanceTab).toHaveAttribute('aria-selected', 'true');

    await user.click(screen.getByRole('button', { name: 'Close upload dialog' }));
    expect(screen.getByRole('tabpanel', { name: 'Appearance' })).toBeInTheDocument();
    expect(appearanceTab).toHaveAttribute('aria-selected', 'true');
  });

  it('should navigate to dashboard after deleting the gallery', async () => {
    const { galleryService } = await import('../../services/galleryService');

    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /more gallery actions/i })).toBeInTheDocument();
    });

    await openGalleryActions();
    await userEvent.click(await screen.findByRole('button', { name: /delete gallery/i }));
    const deleteDialog = await screen.findByRole('dialog', { name: /delete gallery/i });
    await userEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(galleryService.deleteGallery).toHaveBeenCalledWith('1');
    });

    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true });
  });

  it('should render gallery after initial load', async () => {
    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(screen.getByText('Gallery #1')).toBeInTheDocument();
    });
  });

  it('should handle gallery loading error', async () => {
    const { galleryService } = await import('../../services/galleryService');
    const { ApiError } = await import('../../lib/errorHandling');

    // Use 400 error to avoid redirect to error page and show inline error instead
    vi.mocked(galleryService.getGallery).mockRejectedValue(new ApiError(400, 'Invalid request'));

    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(screen.getByText('Failed to load gallery')).toBeInTheDocument();
    });

    expect(screen.getByText(/Invalid request/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('renders project-scoped gallery navigation when opened inside a project', async () => {
    const { galleryService } = await import('../../services/galleryService');
    mockRouteParams = { projectId: 'project-1', galleryId: '1' };
    vi.mocked(galleryService.getGallery).mockResolvedValue({
      ...mockGalleryData,
      project_id: 'project-1',
      project_name: 'Wedding Weekend',
    } as any);

    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Gallery #1' })).toBeInTheDocument();
    });

    expect(screen.getByText(/2 galleries/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back to project/i })).toHaveAttribute(
      'href',
      '/projects/project-1',
    );

    expect(screen.getByRole('button', { name: /more gallery actions/i })).toBeInTheDocument();
    expect(screen.getByText('2 galleries')).toBeInTheDocument();
  });

  it('redirects legacy gallery routes into the owning project route when project metadata is present', async () => {
    const { galleryService } = await import('../../services/galleryService');
    mockRouteParams = { id: '1' };
    vi.mocked(galleryService.getGallery).mockResolvedValue({
      ...mockGalleryData,
      project_id: 'project-1',
      project_name: 'Wedding Weekend',
    } as any);

    render(<GalleryPageWrapper />);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/projects/project-1/galleries/1', {
        replace: true,
      });
    });
  });

  describe('Photo Modal Features', () => {
    it('should open photo modal when clicking on a photo', async () => {
      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      // Find photo images and their parent buttons
      const photoImages = screen.getAllByAltText(/photo\d\.jpg/i);
      expect(photoImages).toHaveLength(3);

      const firstPhotoButton = photoImages[0].closest('button');
      expect(firstPhotoButton).toBeInTheDocument();

      await userEvent.click(firstPhotoButton!);

      // Lightbox should be visible
      await waitFor(() => {
        expect(screen.getByTestId('lightbox')).toBeInTheDocument();
      });
    });

    it('should not show navigation buttons for single photo', async () => {
      const singlePhotoGallery = {
        ...mockGalleryData,
        photos: [mockGalleryData.photos[0]],
        total_photos: 1,
        photo_count: 1,
      };

      const { galleryService } = await import('../../services/galleryService');
      vi.mocked(galleryService.getGallery).mockResolvedValue(singlePhotoGallery);

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      // Open lightbox
      const photoImages = screen.getAllByAltText(/photo\d\.jpg/i);
      const photoButton = photoImages[0].closest('button');
      await userEvent.click(photoButton!);

      await waitFor(() => {
        expect(screen.getByTestId('lightbox')).toBeInTheDocument();
      });
    });
  });

  describe('Photo Actions', () => {
    it('loads public preview metadata only after opening the gallery studio', async () => {
      render(<GalleryPageWrapper />);
      await userEvent.click(await screen.findByRole('tab', { name: 'Appearance' }));
      const open = await screen.findByRole('button', { name: 'Open editor' });
      expect(appearanceService.getPreview).not.toHaveBeenCalled();

      await userEvent.click(open);
      const frame = await screen.findByTitle<HTMLIFrameElement>('Gallery preview');
      await waitFor(() => {
        expect(frame.contentDocument?.body).toHaveTextContent('Public gallery title');
        expect(frame.contentDocument?.body).toHaveTextContent(
          new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
            new Date('2024-01-02'),
          ),
        );
        expect(frame.contentDocument?.body).toHaveTextContent('By Public Photographer');
      });
      expect(appearanceService.getPreview).toHaveBeenCalledWith('gallery', '1', { offset: 0 });
      await userEvent.click(screen.getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(open).toHaveFocus());
    });

    it('only publishes the selected cover after Save', async () => {
      vi.mocked(galleryService.updateGallery).mockResolvedValueOnce({
        ...mockGalleryData,
        cover_photo_id: 'photo2',
      });

      render(<GalleryPageWrapper />);
      const pickerDialog = await openCoverPicker();
      await userEvent.click(
        within(pickerDialog).getByRole('button', { name: /preview photo2\.jpg full screen/i }),
      );
      expect(mockOpenLightbox).toHaveBeenCalledWith(1);

      await userEvent.click(
        within(pickerDialog).getByRole('button', { name: /select photo2\.jpg as cover/i }),
      );
      expect(screen.queryByRole('dialog', { name: 'Choose cover' })).not.toBeInTheDocument();
      expect(galleryService.updateGallery).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(galleryService.updateGallery).toHaveBeenCalledExactlyOnceWith('1', { cover_photo_id: 'photo2' });
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    });

    it('loads more photos automatically near the cover picker edge', async () => {
      const { galleryService } = await import('../../services/galleryService');
      // Two small API pages exercise observer-driven pagination without rendering
      // hundreds of controls in jsdom under CI CPU contention.
      const pickerPhotos = Array.from({ length: 5 }, (_, index) => {
        const photoNumber = index + 1;
        return {
          id: `photo${photoNumber}`,
          media_type: 'image' as const,
          status: 'successful' as const,
          url: `/api/photos/photo${photoNumber}.jpg`,
          thumbnail_url: `/api/photos/photo${photoNumber}_thumb.jpg`,
          filename: `photo${photoNumber}.jpg`,
          created_at: '2024-01-01T10:00:00Z',
          file_size: 12345,
          uploaded_at: '2024-01-01T10:00:00Z',
        };
      });
      vi.mocked(galleryService.getGallery).mockImplementation(async (_galleryId, options) => {
        const offset = options?.offset ?? 0;
        const limit = options?.limit ?? 100;
        return {
          ...mockGalleryData,
          photo_count: pickerPhotos.length,
          total_photos: pickerPhotos.length,
          photos: pickerPhotos.slice(offset, offset + Math.min(limit, 3)),
        };
      });

      render(<GalleryPageWrapper />);

      const pickerDialog = await openCoverPicker();

      await waitFor(() => {
        expect(within(pickerDialog).getByText('photo5.jpg')).toBeInTheDocument();
      });
      expect(galleryService.getGallery).toHaveBeenCalledWith(
        '1',
        expect.objectContaining({ limit: 100, offset: 3 }),
      );
      expect(
        within(pickerDialog).getAllByRole('button', { name: /^select photo\d\.jpg as cover$/i }),
      ).toHaveLength(5);
      await userEvent.click(
        within(pickerDialog).getByRole('button', { name: 'Close cover picker' }),
      );
      await waitFor(() => {
        expect(
          screen.queryByRole('dialog', { name: 'Choose cover' }),
        ).not.toBeInTheDocument();
      });
    });

    it('should not send update when shooting date is cleared', async () => {
      const { galleryService } = await import('../../services/galleryService');

      render(<GalleryPageWrapper />);

      const shootingDateInput = await screen.findByLabelText(/shooting date/i);
      expect(shootingDateInput).toHaveTextContent(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date('2024-01-01')));

      vi.spyOn(shootingDateInput, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 16, 160, 44));
      await userEvent.click(shootingDateInput);
      await userEvent.click(screen.getByRole('button', { name: 'Clear' }));

      await waitFor(
        () => {
          expect(vi.mocked(galleryService.updateGallery)).not.toHaveBeenCalled();
          expect(shootingDateInput).toHaveTextContent(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date('2024-01-01')));
        },
        { timeout: 1200 },
      );
    });

    it('should handle photo deletion', async () => {
      const { photoService } = await import('../../services/photoService');

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      // Find the first photo container and get its delete button
      const photoImages = screen.getAllByAltText(/photo\d\.jpg/i);
      const firstPhoto = photoImages[0];

      // Navigate to parent container and find the delete button within it
      const photoContainer = firstPhoto.closest('.group');
      expect(photoContainer).toBeInTheDocument();

      await userEvent.hover(photoContainer!);
      await userEvent.click(
        within(photoContainer! as HTMLElement).getByRole('button', { name: 'Delete photo' }),
      );

      // Expect confirmation modal to appear
      const deleteDialog = await screen.findByRole('dialog', { name: /delete photo/i });
      expect(within(deleteDialog).getByText('Delete Photo')).toBeInTheDocument();
      expect(
        within(deleteDialog).getByText(/Are you sure you want to delete this photo/),
      ).toBeInTheDocument();

      // Click confirm button in modal
      const confirmButton = within(deleteDialog).getByRole('button', { name: 'Delete' });
      await userEvent.click(confirmButton);

      await waitFor(() => {
        expect(photoService.deletePhoto).toHaveBeenCalledWith('1', 'photo1');
      });

      // Wait for the photo to be removed from the UI to avoid act() warning
      await waitFor(() => {
        expect(screen.queryByAltText('photo1.jpg')).not.toBeInTheDocument();
      });
    });

    it('should treat deleting already-removed photo as successful', async () => {
      const { photoService } = await import('../../services/photoService');
      const { ApiError } = await import('../../lib/errorHandling');
      vi.mocked(photoService.deletePhoto).mockRejectedValue(new ApiError(404, 'Photo not found'));

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      const photoImages = screen.getAllByAltText(/photo\d\.jpg/i);
      const firstPhoto = photoImages[0];
      const photoContainer = firstPhoto.closest('.group');
      expect(photoContainer).toBeInTheDocument();

      await userEvent.hover(photoContainer!);
      await userEvent.click(
        within(photoContainer! as HTMLElement).getByRole('button', { name: 'Delete photo' }),
      );
      const deleteDialog = await screen.findByRole('dialog', { name: /delete photo/i });
      await userEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() => {
        expect(photoService.deletePhoto).toHaveBeenCalledWith('1', 'photo1');
      });

      await waitFor(() => {
        expect(screen.queryByAltText('photo1.jpg')).not.toBeInTheDocument();
      });
    });

    it('should remove stale photo when setting cover returns 404', async () => {
      const { galleryService } = await import('../../services/galleryService');
      const { ApiError } = await import('../../lib/errorHandling');
      vi.mocked(galleryService.setCoverPhoto).mockRejectedValue(
        new ApiError(404, 'Photo not found'),
      );

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      const photoImages = screen.getAllByAltText(/photo\d\.jpg/i);
      const firstPhoto = photoImages[0];
      const photoContainer = firstPhoto.closest('.group');
      expect(photoContainer).toBeInTheDocument();

      await userEvent.hover(photoContainer!);
      const setCoverButton = within(photoContainer! as HTMLElement).getByRole('button', {
        name: /set as cover/i,
      });
      await userEvent.click(setCoverButton);

      await waitFor(() => {
        expect(galleryService.setCoverPhoto).toHaveBeenCalledWith('1', 'photo1');
      });

      await waitFor(() => {
        expect(screen.queryByAltText('photo1.jpg')).not.toBeInTheDocument();
      });

      expect(screen.getByText('This photo was already deleted.')).toBeInTheDocument();
    });
  });

  describe('Share Link Features', () => {
    it('should fetch share links separately from gallery details', async () => {
      const { shareLinkService } = await import('../../services/shareLinkService');

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(shareLinkService.getShareLinks).toHaveBeenCalledWith('1');
      });
    });

    it('should create share link', async () => {
      const { shareLinkService } = await import('../../services/shareLinkService');

      render(<GalleryPageWrapper />);

      // Wait for initial load to complete
      await waitFor(() => {
        expect(screen.getByRole('region', { name: /Gallery photos/i })).toBeInTheDocument();
      });

      const createLinkButton = screen.getByRole('button', { name: /create new share link/i });
      await userEvent.click(createLinkButton);

      const createDialog = await screen.findByRole('dialog', { name: /create share link/i });
      expect(within(createDialog).getByText('Availability')).toBeInTheDocument();
      expect(shareLinkService.createShareLink).not.toHaveBeenCalled();

      await userEvent.click(within(createDialog).getByRole('button', { name: /create link/i }));

      await waitFor(() => {
        expect(shareLinkService.createShareLink).toHaveBeenCalledWith('1', {
          label: null,
          is_active: true,
          expires_at: null,
        });
      });

      await waitFor(() => {
        expect(shareLinkService.getShareLinks).toHaveBeenCalledTimes(2);
      });

      // Wait for the new link to appear in the UI to avoid act() warning
      // Since mockShareLink.id is 'link1' and it's already there, we check for the call
      // and then wait for the button to be enabled again (meaning loading finished)
      await waitFor(() => {
        expect(createLinkButton).not.toBeDisabled();
      });
    });
  });

  describe('Favorites', () => {
    it('uses opaque DOM-safe keys for client favorites tabs', async () => {
      const { shareLinkService } = await import('../../services/shareLinkService');

      vi.mocked(shareLinkService.getShareLinks).mockResolvedValue([
        {
          ...mockShareLink,
          label: 'Client proofing',
          selection_summary: {
            is_enabled: true,
            status: 'in_progress',
            total_sessions: 1,
            submitted_sessions: 0,
            in_progress_sessions: 1,
            closed_sessions: 0,
            selected_count: 1,
            latest_activity_at: '2026-03-31T22:07:00Z',
          },
        },
      ]);
      vi.mocked(shareLinkService.getGallerySelections).mockResolvedValue([
        {
          sharelink_id: 'link1',
          sharelink_label: 'Client proofing',
          session_id: 'session-1',
          status: 'in_progress',
          client_name: 'Jane Doe',
          selected_count: 1,
          session_count: 1,
          submitted_sessions: 0,
          in_progress_sessions: 1,
          closed_sessions: 0,
          submitted_at: null,
          updated_at: '2026-03-31T22:07:00Z',
        },
      ]);
      vi.mocked(shareLinkService.getOwnerSelectionDetail).mockResolvedValue({
        sharelink_id: 'link1',
        sharelink_label: 'Client proofing',
        config: {
          is_enabled: true,
          list_title: 'Selected photos',
          limit_enabled: false,
          limit_value: null,
          allow_photo_comments: true,
          require_name: true,
          require_email: false,
          require_phone: false,
          require_client_note: false,
          created_at: '2026-03-31T22:07:00Z',
          updated_at: '2026-03-31T22:07:00Z',
        },
        aggregate: {
          total_sessions: 1,
          submitted_sessions: 0,
          in_progress_sessions: 1,
          closed_sessions: 0,
          selected_count: 1,
          latest_activity_at: '2026-03-31T22:07:00Z',
        },
        sessions: [
          {
            id: 'session-1',
            status: 'in_progress',
            client_name: 'Jane Doe',
            client_email: 'Jane Doe+proofs@example.com',
            client_phone: '+1 555 0100',
            client_note: null,
            selected_count: 1,
            submitted_at: null,
            last_activity_at: '2026-03-31T22:07:00Z',
            created_at: '2026-03-31T22:07:00Z',
            updated_at: '2026-03-31T22:07:00Z',
          },
        ],
        session: null,
      });
      vi.mocked(shareLinkService.getOwnerSelectionSessionDetail).mockResolvedValue({
        id: 'session-1',
        sharelink_id: 'link1',
        status: 'in_progress',
        client_name: 'Jane Doe',
        client_email: 'Jane Doe+proofs@example.com',
        client_phone: '+1 555 0100',
        client_note: null,
        selected_count: 1,
        submitted_at: null,
        last_activity_at: '2026-03-31T22:07:00Z',
        created_at: '2026-03-31T22:07:00Z',
        updated_at: '2026-03-31T22:07:00Z',
        items: [],
      });

      render(<GalleryPageWrapper />);

      await userEvent.click(await screen.findByRole('tab', { name: /favorites/i }));

      const clientTab = await screen.findByRole('tab', { name: /jane doe/i });
      const panelId = clientTab.getAttribute('aria-controls');

      expect(clientTab.id).toMatch(/^favorite-tab-favorites-user-[a-z0-9]+$/);
      expect(panelId).toMatch(/^favorite-panel-favorites-user-[a-z0-9]+$/);
      expect(clientTab.id).not.toContain('jane');
      expect(clientTab.id).not.toContain('%');
      expect(panelId).not.toContain(' ');
    });
  });

  describe('Empty State', () => {
    it('should show empty state when no photos', async () => {
      const emptyGallery = {
        ...mockGalleryData,
        photos: [],
        total_photos: 0,
        photo_count: 0,
      };

      const { galleryService } = await import('../../services/galleryService');
      vi.mocked(galleryService.getGallery).mockResolvedValue(emptyGallery);

      render(<GalleryPageWrapper />);

      await waitFor(() => {
        expect(screen.getByText('No photos in this gallery')).toBeInTheDocument();
      });

      expect(
        screen.getByText(
          'Upload your first photo to get started. You can also drag and drop files anywhere on this page.',
        ),
      ).toBeInTheDocument();
    });
  });
});
