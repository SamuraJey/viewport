import { describe, it, expect, vi, beforeEach } from 'vitest';

// Polyfill ResizeObserver for jsdom environment used by Vitest
if (!(global as any).ResizeObserver) {
  (global as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { changeLocale } from '../../i18n';
import { ApiError } from '../../lib/errorHandling';
import { shareLinkService } from '../../services/shareLinkService';
import { AxiosError, AxiosHeaders } from 'axios';
import { publicApi } from '../../lib/api';
import type { PublicPhoto, SelectionConfig, SelectionSession } from '../../types';
const { mockOpenLightbox, mockCloseLightbox, mockLightboxOptions } = vi.hoisted(() => ({
  mockOpenLightbox: vi.fn(),
  mockCloseLightbox: vi.fn(),
  mockLightboxOptions: { onExited: undefined as (() => void) | undefined },
}));
let PublicGalleryPage: any;
const mockNavigate = vi.fn();
let mockRouteParams: {
  shareId: string;
  resumeToken?: string;
  galleryId?: string;
} = {
  shareId: 'abc123',
};

// Mock data for public gallery
const mockPublicGallery = {
  scope_type: 'gallery' as const,
  photos: [
    {
      photo_id: 'p1',
      thumbnail_url: '/thumbs/p1.jpg',
      full_url: '/full/p1.jpg',
      filename: '1.jpg',
    },
    {
      photo_id: 'p2',
      thumbnail_url: '/thumbs/p2.jpg',
      full_url: '/full/p2.jpg',
      filename: '2.jpg',
    },
  ],
  cover: { photo_id: 'p1', thumbnail_url: '/thumbs/p1.jpg', full_url: '/full/p1.jpg' },
  photographer: 'Jane Doe',
  gallery_name: 'Public Gallery',
  date: '2025-09-21',
  site_url: 'https://example.com',
  total_photos: 2,
  total_size_bytes: 1536,
};

const mockEmptyGallery = {
  scope_type: 'gallery' as const,
  photos: [],
  cover: null,
  photographer: undefined,
  gallery_name: 'Empty Gallery',
  total_photos: 0,
  total_size_bytes: 0,
};

const mockProjectShare = {
  scope_type: 'project' as const,
  project_id: 'project-1',
  project_name: 'Wedding Weekend',
  photographer: 'Jane Doe',
  date: '2025-09-21',
  site_url: 'https://example.com',
  cover: {
    photo_id: 'project-cover',
    thumbnail_url: '/thumbs/project-cover.jpg',
    full_url: '/full/project-cover.jpg',
  },
  total_listed_galleries: 2,
  total_listed_photos: 8,
  total_size_bytes: 4096,
  appearance: {
    cover_focal_x: 20,
    cover_focal_y: 80,
    cover_display_option: 'centered_title',
    title_font: 'pt_sans',
    title_position: 'auto',
    photo_spacing: 'medium',
    color_scheme: 'light',
  },
  galleries: [
    {
      gallery_id: 'gallery-1',
      gallery_name: 'Photos',
      photo_count: 5,
      route_path: '/share/abc123/galleries/gallery-1',
      direct_share_path: null,
    },
    {
      gallery_id: 'gallery-2',
      gallery_name: '3eds',
      photo_count: 3,
      route_path: '/share/abc123/galleries/gallery-2',
      direct_share_path: null,
    },
  ],
};

const mockProjectGallery = {
  ...mockPublicGallery,
  cover: mockProjectShare.cover,
  appearance: mockProjectShare.appearance,
  gallery_name: 'Photos',
  project_id: 'project-1',
  project_name: 'Wedding Weekend',
  total_size_bytes: 1024,
  parent_share_id: 'abc123',
  project_navigation: mockProjectShare,
};

const selectionTimestamp = '2025-09-21T00:00:00Z';
const favoritesConfig: SelectionConfig = {
  is_enabled: true,
  list_title: 'Selected photos',
  limit_enabled: false,
  limit_value: null,
  allow_photo_comments: true,
  require_name: true,
  require_email: false,
  require_phone: false,
  require_client_note: false,
  created_at: selectionTimestamp,
  updated_at: selectionTimestamp,
};

const makePublicPhoto = (id: string) => ({
  photo_id: id,
  filename: `${id}.jpg`,
  thumbnail_url: `/thumbs/${id}.jpg`,
  full_url: `/full/${id}.jpg`,
});

const makeFavoritesSession = (photoIds: string[], token = 'resume-token'): SelectionSession => ({
  id: `session-${token}`,
  sharelink_id: 'abc123',
  status: 'in_progress',
  client_name: 'Jane Client',
  client_email: null,
  client_phone: null,
  client_note: null,
  selected_count: photoIds.length,
  submitted_at: null,
  last_activity_at: selectionTimestamp,
  created_at: selectionTimestamp,
  updated_at: selectionTimestamp,
  resume_token: token,
  items: photoIds.map((photoId) => ({
    photo_id: photoId,
    comment: null,
    selected_at: selectionTimestamp,
    updated_at: selectionTimestamp,
  })),
});

// Mock shareLinkService
vi.mock('../../services/shareLinkService', () => ({
  shareLinkService: {
    getSharedGallery: vi.fn(),
    getPublicSelectionConfig: vi.fn(),
    getPublicSelectionSession: vi.fn(),
    startPublicSelectionSession: vi.fn(),
    togglePublicSelectionItem: vi.fn(),
    updatePublicSelectionItemComment: vi.fn(),
    updatePublicSelectionSession: vi.fn(),
    submitPublicSelectionSession: vi.fn(),
    getPublicPhotosByIds: vi.fn(),
    downloadSharedGalleryZip: vi.fn(),
    downloadSharedProjectGalleryZip: vi.fn(),
    downloadSharedPhoto: vi.fn(),
    estimateSharedDownload: vi.fn(),
    estimateSharedProjectGalleryDownload: vi.fn(),
    estimateSharedPhotoDownload: vi.fn(),
    unlockSharedGallery: vi.fn(),
  },
}));

vi.mock('../../lib/clipboard', () => ({
  copyTextToClipboard: vi.fn().mockResolvedValue(true),
}));

// Mock ThemeSwitch and Lightbox to keep tests focused
vi.mock('../../components/ThemeSwitch', () => ({
  ThemeSwitch: () => <button data-testid="theme-switch">T</button>,
}));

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

// Mock useParams to provide shareId
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useParams: () => mockRouteParams,
    useNavigate: () => mockNavigate,
  };
});

const wrapper = (initialEntry = '/') => (
  <MemoryRouter initialEntries={[initialEntry]}>
    <PublicGalleryPage />
  </MemoryRouter>
);

const fillInput = (input: HTMLElement, value: string) => {
  fireEvent.change(input, { target: { value } });
};

const setNavigatorShare = (share?: Navigator['share']) => {
  Object.defineProperty(navigator, 'share', {
    configurable: true,
    value: share,
  });
};

const revealPublicGalleryControls = async () => {
  await waitFor(() => {
    expect(screen.queryByRole('status', { name: /loading gallery/i })).not.toBeInTheDocument();
  });
  Object.defineProperty(window, 'scrollY', { value: 500, writable: true, configurable: true });
  fireEvent.scroll(window);
};

const createHeroRect = (visibleBottom: number): DOMRect =>
  ({
    x: 0,
    y: visibleBottom - 1000,
    top: visibleBottom - 1000,
    right: 1000,
    bottom: visibleBottom,
    left: 0,
    width: 1000,
    height: 1000,
    toJSON: () => ({}),
  }) as DOMRect;

describe('PublicGalleryPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockNavigate.mockReset();
    mockRouteParams = { shareId: 'abc123' };
    setNavigatorShare(undefined);
    window.localStorage.clear();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getPublicPhotosByIds).mockReset();
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockPublicGallery);
    vi.mocked(shareLinkService.downloadSharedGalleryZip).mockResolvedValue(undefined as any);
    vi.mocked(shareLinkService.downloadSharedProjectGalleryZip).mockResolvedValue(undefined as any);
    const estimate = {
      image_count: 2, video_count: 1, available_video_count: 1,
      original_size_bytes: 30_000_000, publication_size_bytes: 20_700_000,
      publication_pending_count: 0,
    };
    vi.mocked(shareLinkService.estimateSharedDownload).mockResolvedValue(estimate);
    vi.mocked(shareLinkService.estimateSharedProjectGalleryDownload).mockResolvedValue(estimate);
    vi.mocked(shareLinkService.estimateSharedPhotoDownload).mockResolvedValue({ ...estimate, image_count: 1, video_count: 0 });
    vi.mocked(shareLinkService.downloadSharedPhoto).mockResolvedValue(undefined);
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockRejectedValue(
      new ApiError(404, 'Selection is not enabled'),
    );
    // Load component after mocks are configured
    PublicGalleryPage = (await import('../../pages/PublicGalleryPage')).PublicGalleryPage;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not render fullscreen skeleton while loading', async () => {
    const { container } = render(wrapper());
    expect(container.querySelector('[data-testid="skeleton-loader"]')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: /loading gallery/i })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Photos')).toBeInTheDocument();
      expect(screen.getByText('(2)')).toBeInTheDocument();
    });
  });

  it('renders gallery with cover, meta and photos', async () => {
    render(wrapper());

    await waitFor(() => {
      expect(screen.getByText('Photos')).toBeInTheDocument();
      expect(screen.getByText('(2)')).toBeInTheDocument();
    });

    // Cover title and photographer
    expect(screen.getByText('Public Gallery')).toBeInTheDocument();
    expect(screen.getByText('By Jane Doe')).toBeInTheDocument();
    // Download All button present
    const downloadButton = screen.getByRole('button', { name: /download all photos/i });
    expect(downloadButton).toBeInTheDocument();
    // Photos rendered
    const thumbs = screen.getAllByTestId('public-batch');
    expect(thumbs).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /finish selection/i })).not.toBeInTheDocument();
    expect(document.getElementById('gallery-content')).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: 'Share Public Gallery' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /open low-vision settings/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Language: ENG' })).not.toBeInTheDocument();
    const utilityControls = screen.getByTestId('public-gallery-utility-controls');
    expect(utilityControls).toHaveAttribute('data-state', 'hidden');
    expect(utilityControls).toHaveAttribute('aria-hidden', 'true');
    expect(utilityControls).toHaveAttribute('inert');
    expect(utilityControls).toHaveClass(
      'pointer-events-none',
      'opacity-0',
      'blur-[2px]',
      'duration-200',
      'motion-reduce:blur-none',
      'motion-reduce:transition-none',
    );

    await revealPublicGalleryControls();

    const shareButton = screen.getByRole('button', { name: 'Share Public Gallery' });
    const readabilityButton = screen.getByRole('button', {
      name: /open low-vision settings/i,
    });
    expect(within(utilityControls).getByRole('button', { name: 'Language: ENG' })).toBeInTheDocument();
    expect(utilityControls).toHaveAttribute('data-state', 'visible');
    expect(utilityControls).not.toHaveAttribute('aria-hidden');
    expect(utilityControls).not.toHaveAttribute('inert');
    expect(utilityControls).toHaveClass(
      'opacity-100',
      'blur-0',
      'duration-300',
      'ease-[cubic-bezier(0.16,1,0.3,1)]',
    );
    expect(shareButton).toHaveClass('h-11', 'rounded-2xl', 'px-4', 'text-sm');
    expect(readabilityButton).toHaveClass('h-11', 'rounded-2xl', 'px-4', 'text-sm');
  });

  it('reveals gallery controls when only a quarter of the hero remains visible', async () => {
    render(wrapper());
    await waitFor(() => {
      expect(screen.queryByRole('status', { name: /loading gallery/i })).not.toBeInTheDocument();
    });

    const heroBoundary = screen.getByTestId('public-gallery-hero-boundary');
    const getHeroRect = vi.spyOn(heroBoundary, 'getBoundingClientRect');

    getHeroRect.mockReturnValue(createHeroRect(260));
    fireEvent.scroll(window);
    expect(screen.queryByRole('button', { name: 'Share Public Gallery' })).not.toBeInTheDocument();

    getHeroRect.mockReturnValue(createHeroRect(250));
    fireEvent.scroll(window);
    expect(screen.getByRole('button', { name: 'Share Public Gallery' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /open low-vision settings/i })).toBeInTheDocument();
  });

  it('opens the public share bottom sheet with all handoff actions', async () => {
    const user = userEvent.setup();
    render(wrapper());

    await revealPublicGalleryControls();
    const shareButton = await screen.findByRole('button', { name: 'Share Public Gallery' });
    await user.click(shareButton);

    const drawer = await screen.findByRole('dialog', { name: 'Share Public Gallery' });
    expect(drawer).toHaveAttribute('data-side', 'bottom');
    expect(within(drawer).getByRole('button', { name: /copy link/i })).toBeInTheDocument();
    const encodedBody = encodeURIComponent(
      'Open Public Gallery, shared with you through Viewport.\n\nhttp://localhost/share/abc123',
    );
    expect(within(drawer).getByRole('link', { name: /email/i })).toHaveAttribute(
      'href',
      `mailto:?subject=${encodeURIComponent('View Public Gallery on Viewport')}&body=${encodedBody}`,
    );
    const smsLink = within(drawer).getByRole('link', { name: /sms/i });
    expect(smsLink).toHaveAttribute('href', `sms:?body=${encodedBody}`);
    expect(new URL(smsLink.getAttribute('href')!).searchParams.get('body')).toBe(
      'Open Public Gallery, shared with you through Viewport.\n\nhttp://localhost/share/abc123',
    );
    expect(
      within(drawer).queryByRole('button', { name: /share via device/i }),
    ).not.toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: /qr code/i }));

    const qrDrawer = await screen.findByRole('dialog', { name: 'QR code' });
    expect(within(qrDrawer).getByTitle('QR code for Public Gallery')).toBeInTheDocument();
    expect(within(qrDrawer).getByText('http://localhost/share/abc123')).toBeInTheDocument();
    expect(drawer).toBeInTheDocument();
  });

  it('never exposes a favorites resume token through public share actions', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    const { copyTextToClipboard } = await import('../../lib/clipboard');
    mockRouteParams = { shareId: 'abc123', resumeToken: 'secret-resume-token' };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      selected_count: 0,
      resume_token: 'secret-resume-token',
      items: [],
    } as any);

    const user = userEvent.setup();
    render(wrapper('/share/abc123/favorites/secret-resume-token'));

    await revealPublicGalleryControls();
    await user.click(await screen.findByRole('button', { name: 'Share Public Gallery' }));
    const drawer = await screen.findByRole('dialog', { name: 'Share Public Gallery' });
    const emailHref = within(drawer).getByRole('link', { name: /email/i }).getAttribute('href');
    const smsHref = within(drawer).getByRole('link', { name: /sms/i }).getAttribute('href');

    expect(emailHref).toContain(encodeURIComponent('http://localhost/share/abc123'));
    expect(smsHref).toContain(encodeURIComponent('http://localhost/share/abc123'));
    expect(emailHref).not.toContain('secret-resume-token');
    expect(smsHref).not.toContain('secret-resume-token');

    await user.click(within(drawer).getByRole('button', { name: /copy link/i }));
    expect(copyTextToClipboard).toHaveBeenCalledWith('http://localhost/share/abc123');
  });

  it('shares a canonical project-gallery URL without carrying query parameters', async () => {
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    const nativeShare = vi.fn().mockResolvedValue(undefined);
    setNavigatorShare(nativeShare);
    const user = userEvent.setup();
    render(wrapper('/share/abc123/galleries/gallery-1?utm_source=private-note'));

    await revealPublicGalleryControls();
    await user.click(await screen.findByRole('button', { name: 'Share Public Gallery' }));
    const drawer = await screen.findByRole('dialog', { name: 'Share Public Gallery' });
    const emailHref = within(drawer).getByRole('link', { name: /email/i }).getAttribute('href');

    expect(emailHref).toContain(
      encodeURIComponent('http://localhost/share/abc123/galleries/gallery-1'),
    );
    expect(emailHref).not.toContain('utm_source');
    expect(emailHref).not.toContain('private-note');

    await user.click(within(drawer).getByRole('button', { name: /share via device/i }));
    expect(nativeShare).toHaveBeenCalledWith({
      title: 'View Public Gallery on Viewport',
      text: 'Open Public Gallery, shared with you through Viewport.',
      url: 'http://localhost/share/abc123/galleries/gallery-1',
    });
  });

  it('shares the canonical gallery URL through the device and closes after success', async () => {
    const nativeShare = vi.fn().mockResolvedValue(undefined);
    setNavigatorShare(nativeShare);
    const user = userEvent.setup();
    render(wrapper('/share/abc123?resume=secret&source=private'));

    await revealPublicGalleryControls();
    await user.click(await screen.findByRole('button', { name: 'Share Public Gallery' }));
    const drawer = await screen.findByRole('dialog', { name: 'Share Public Gallery' });
    await user.click(within(drawer).getByRole('button', { name: /share via device/i }));

    expect(nativeShare).toHaveBeenCalledWith({
      title: 'View Public Gallery on Viewport',
      text: 'Open Public Gallery, shared with you through Viewport.',
      url: 'http://localhost/share/abc123',
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Share Public Gallery' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('keeps the share drawer open and announces native share failures', async () => {
    setNavigatorShare(vi.fn().mockRejectedValue(new DOMException('Blocked', 'NotAllowedError')));
    const user = userEvent.setup();
    render(wrapper());

    await revealPublicGalleryControls();
    await user.click(await screen.findByRole('button', { name: 'Share Public Gallery' }));
    const drawer = await screen.findByRole('dialog', { name: 'Share Public Gallery' });
    await user.click(within(drawer).getByRole('button', { name: /share via device/i }));

    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getByRole('status')).toHaveTextContent(
      "Couldn't open device sharing. Try Copy link instead.",
    );
  });

  it('loads a fresh download estimate even when gallery totals are absent', async () => {
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue({
      ...mockPublicGallery, total_size_bytes: undefined,
    });
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: /download all photos/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    expect(within(dialog).getByText('2 photos · 1 video')).toBeInTheDocument();
    expect(shareLinkService.downloadSharedGalleryZip).not.toHaveBeenCalled();
  });

  it('starts favorites from the corner heart without the redundant helper panel', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);

    render(wrapper());

    await waitFor(() => {
      expect(screen.getByText('Photos')).toBeInTheDocument();
    });

    expect(
      screen.queryByText(
        'Use the heart button on a photo to start building a shortlist for the photographer.',
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open selection panel/i })).not.toBeInTheDocument();

    const firstCard = screen.getAllByTestId('public-batch')[0];
    const favoriteButton = within(firstCard).getByRole('button', {
      name: /add 1.jpg to favorites/i,
    });

    await userEvent.click(favoriteButton);

    expect(await screen.findByRole('heading', { name: /start selection/i })).toBeInTheDocument();
  });

  it('opens photo lightbox when clicking a photo', async () => {
    render(wrapper());

    await waitFor(() => {
      expect(screen.getByText('Photos')).toBeInTheDocument();
      expect(screen.getByText('(2)')).toBeInTheDocument();
    });

    const first = screen.getAllByTestId('public-batch')[0];
    const button = within(first).getByRole('button');
    await userEvent.click(button);

    await waitFor(() => expect(screen.getByTestId('lightbox')).toBeInTheDocument());
    // Check that lightbox slides are rendered
    expect(screen.getAllByTestId('lightbox-slide')).toHaveLength(2);
  });

  it('keeps decorative hero images out of the accessible image tree', async () => {
    render(wrapper());

    await waitFor(() => {
      expect(screen.getByText('Photos')).toBeInTheDocument();
    });

    expect(screen.queryByRole('img', { name: /gallery cover/i })).not.toBeInTheDocument();
  });

  it('shows empty state when no photos', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockEmptyGallery);

    render(wrapper());

    await waitFor(() => expect(screen.getByText('No photos in this gallery')).toBeInTheDocument());
    expect(
      screen.getByText('This gallery appears to be empty. Check back later for updates.'),
    ).toBeInTheDocument();
  });

  it('relocalizes a transient gallery failure without another fetch, then retries explicitly', async () => {
    vi.mocked(shareLinkService.getSharedGallery).mockRejectedValueOnce(new ApiError(503, 'upstream error'));
    render(wrapper());
    try {
      expect(await screen.findByText('Failed to load gallery')).toBeInTheDocument();
      await act(() => changeLocale('ru-RU'));
      expect(screen.getByText('Не удалось загрузить галерею')).toBeInTheDocument();
      expect(shareLinkService.getSharedGallery).toHaveBeenCalledOnce();
      await userEvent.click(screen.getByRole('button', { name: 'Попробовать ещё раз' }));
      await act(() => changeLocale('en-US'));
      expect(await screen.findByText('Photos')).toBeInTheDocument();
      expect(shareLinkService.getSharedGallery).toHaveBeenCalledTimes(2);
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('prompts for password on public 401 and retries after submission', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getSharedGallery)
      .mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'))
      .mockResolvedValueOnce(mockPublicGallery);
    vi.mocked(shareLinkService.unlockSharedGallery).mockResolvedValue(undefined);

    render(wrapper());

    await waitFor(() => expect(screen.getByText('Password required')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fillInput(screen.getByLabelText(/share password/i), 'client-pass');
    await userEvent.click(screen.getByRole('button', { name: /unlock share/i }));

    expect(shareLinkService.unlockSharedGallery).toHaveBeenCalledWith('abc123', 'client-pass');
    await waitFor(() => expect(screen.getByText('Photos')).toBeInTheDocument());
  });

  it('keeps the password prompt open when unlock is rejected', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getSharedGallery).mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'));
    vi.mocked(shareLinkService.unlockSharedGallery).mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'));

    render(wrapper());

    await waitFor(() => expect(screen.getByText('Password required')).toBeInTheDocument());
    fillInput(screen.getByLabelText(/share password/i), 'wrong-pass');
    await userEvent.click(screen.getByRole('button', { name: /unlock share/i }));

    await waitFor(() =>
      expect(shareLinkService.unlockSharedGallery).toHaveBeenCalledWith('abc123', 'wrong-pass'),
    );
    expect(screen.getByText(/Password is required or incorrect/i)).toBeInTheDocument();
  });

  it('shows dedicated expired state for 410 responses', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getSharedGallery).mockRejectedValue(new ApiError(410, 'ShareLink expired'));

    render(wrapper());

    await waitFor(() => expect(screen.getByText('Link Has Expired')).toBeInTheDocument());
    expect(
      screen.getByText('This share link is no longer active. Ask the photographer for a new one.'),
    ).toBeInTheDocument();
  });

  it.each([
    [404, 'ShareLink not found', 'This share link is no longer available. Ask the photographer for a new one.'],
    [410, 'ShareLink expired', 'This share link is no longer active. Ask the photographer for a new one.'],
  ])('leaves the password prompt when unlock returns terminal status %i', async (status, detail, message) => {
    vi.mocked(shareLinkService.getSharedGallery).mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'));
    vi.mocked(shareLinkService.unlockSharedGallery).mockRejectedValueOnce(new ApiError(status, detail));
    render(wrapper());
    fillInput(await screen.findByLabelText(/share password/i), 'client-pass');
    await userEvent.click(screen.getByRole('button', { name: /unlock share/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /unlock share/i })).not.toBeInTheDocument();
    expect(shareLinkService.getSharedGallery).toHaveBeenCalledOnce();
  });

  it('keeps rate-limited and transient unlock failures distinct and allows explicit retry', async () => {
    vi.mocked(shareLinkService.getSharedGallery).mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'));
    vi.mocked(shareLinkService.unlockSharedGallery)
      .mockRejectedValueOnce(new ApiError(429, 'Too many authentication attempts'))
      .mockRejectedValueOnce(new ApiError(503, 'upstream error'))
      .mockResolvedValueOnce(undefined);
    render(wrapper());
    const password = await screen.findByLabelText(/share password/i);
    const unlock = screen.getByRole('button', { name: /unlock share/i });
    fillInput(password, 'client-pass');
    await userEvent.click(unlock);
    try {
      expect(await screen.findByRole('alert')).toHaveTextContent('Too many authentication attempts. Please wait a moment and try again.');
      await act(() => changeLocale('ru-RU'));
      expect(screen.getByRole('alert')).toHaveTextContent('Слишком много попыток. Подождите немного и попробуйте снова.');
      expect(shareLinkService.unlockSharedGallery).toHaveBeenCalledOnce();
      expect(shareLinkService.getSharedGallery).toHaveBeenCalledOnce();
      await act(() => changeLocale('en-US'));
      fillInput(password, 'client-pass');
      await userEvent.click(unlock);
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not unlock the share. Please try again.');
      expect(shareLinkService.getSharedGallery).toHaveBeenCalledOnce();
      fillInput(password, 'client-pass');
      await userEvent.click(unlock);
      expect(await screen.findByText('Photos')).toBeInTheDocument();
      expect(shareLinkService.getSharedGallery).toHaveBeenCalledTimes(2);
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('chooses quality and included videos before starting a public ZIP', async () => {
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: /download all photos/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('radio', { name: /For publishing/ }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Include videos/ }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(shareLinkService.downloadSharedGalleryZip).toHaveBeenCalledWith('abc123', {
      quality: 'publication', includeVideos: false,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('redirects project shares to the first visible gallery by default', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockProjectShare as any);

    render(wrapper());

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/share/abc123/galleries/gallery-1', {
        replace: true,
      });
    });
  });

  it('renders a horizontal project gallery list without preview cards', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    vi.mocked(shareLinkService.getSharedGallery).mockImplementation(async (_shareId, options) => {
      if (options?.galleryId) {
        return { ...mockProjectGallery, gallery_name: '3eds' } as any;
      }
      return mockProjectShare as any;
    });

    const { container } = render(wrapper());

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Photos' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '3eds' })).toBeInTheDocument();
    });

    expect(screen.getByRole('heading', { level: 1, name: 'Wedding Weekend' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: '3eds' })).not.toBeInTheDocument();
    const galleryDownloadButton = screen.getByRole('button', { name: /download gallery/i });
    const projectDownloadButton = screen.getByRole('button', { name: /download project/i });
    expect(galleryDownloadButton).toBeInTheDocument();
    expect(projectDownloadButton).toBeInTheDocument();
    expect(screen.queryByText('Download visible folders')).not.toBeInTheDocument();
    expect(container.querySelector('img[src="/full/project-cover.jpg"]')).not.toBeNull();
  });

  it('keeps the current grid mounted while the next project gallery loads', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    let resolveGallerySwitch: ((gallery: typeof mockProjectGallery) => void) | undefined;

    vi.mocked(shareLinkService.getSharedGallery)
      .mockResolvedValueOnce(mockProjectGallery as any)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveGallerySwitch = resolve;
          }),
      );

    const view = render(wrapper('/share/abc123/galleries/gallery-1'));

    await waitFor(() => {
      expect(view.container.querySelector('[data-photo-id="p1"]')).not.toBeNull();
    });

    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    view.rerender(wrapper('/share/abc123/galleries/gallery-2'));

    await waitFor(() => {
      expect(
        screen.getByRole('status', { name: 'Loading next gallery photos' }),
      ).toBeInTheDocument();
    });
    const loadingStatus = screen.getByRole('status', {
      name: 'Loading next gallery photos',
    });
    const photoGrid = view.container.querySelector('[data-grid-layout]');

    expect(loadingStatus).toHaveClass('absolute');
    expect(screen.getByText('(2)')).toBeInTheDocument();
    expect(view.container.querySelector('[data-photo-id="p1"]')).not.toBeNull();
    expect(photoGrid).toHaveClass('transition-opacity', 'opacity-70');
    expect(photoGrid).toHaveAttribute('aria-busy', 'true');
    expect(photoGrid).toHaveAttribute('inert');

    await act(async () => {
      resolveGallerySwitch?.({
        ...mockProjectGallery,
        gallery_name: '3eds',
        photos: [
          {
            photo_id: 'p3',
            thumbnail_url: '/thumbs/p3.jpg',
            full_url: '/full/p3.jpg',
            filename: '3.jpg',
          },
        ],
        total_photos: 1,
      });
    });

    await waitFor(() => {
      expect(view.container.querySelector('[data-photo-id="p3"]')).not.toBeNull();
      expect(view.container.querySelector('[data-photo-id="p1"]')).toBeNull();
    });
  });

  it('uses project-level appearance for hero focal point in project folder view', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    vi.mocked(shareLinkService.getSharedGallery).mockImplementation(async (_shareId, options) => {
      if (options?.galleryId) {
        return mockProjectGallery as unknown as Record<string, unknown>;
      }
      return mockProjectShare as unknown as Record<string, unknown>;
    });

    const { container } = render(wrapper());

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { level: 1, name: 'Wedding Weekend' }),
      ).toBeInTheDocument();
    });

    // Hero images should use project-level cover and focal coords
    const heroImages = container.querySelectorAll<HTMLImageElement>('.pg-hero img');
    expect(heroImages.length).toBeGreaterThanOrEqual(1);
    for (const img of heroImages) {
      expect(img.style.objectPosition).toBe('20% 80%');
    }
  });

  it('downloads only the active gallery from project share navigation', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue({
      ...mockProjectGallery,
      gallery_name: '3eds',
    } as any);

    render(wrapper());

    const button = await screen.findByRole('button', { name: /download gallery/i });
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));

    expect(shareLinkService.downloadSharedProjectGalleryZip).toHaveBeenCalledWith(
      'abc123',
      'gallery-2',
      { quality: 'original', includeVideos: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('leaves the active ZIP queue when navigating to another gallery on the same share', async () => {
    const user = userEvent.setup();
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockProjectGallery);
    const actual = await vi.importActual<{ shareLinkService: typeof shareLinkService }>('../../services/shareLinkService');
    vi.mocked(shareLinkService.downloadSharedProjectGalleryZip).mockImplementationOnce(actual.shareLinkService.downloadSharedProjectGalleryZip);
    const waiting = new AxiosError('Busy', undefined, undefined, undefined, {
      status: 503, headers: AxiosHeaders.from({ 'x-zip-queue': 'waiting', 'retry-after': '15' }),
    } as never);
    const head = vi.spyOn(publicApi, 'head').mockRejectedValueOnce(waiting).mockResolvedValueOnce({ status: 204, headers: {} } as never);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const { rerender } = render(wrapper());
    await user.click(await screen.findByRole('button', { name: /download gallery/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    const download = within(dialog).getByRole('button', { name: 'Download' });
    await waitFor(() => expect(download).toBeEnabled());
    await user.click(download);
    expect(await within(dialog).findByText('Your ZIP is in line.')).toBeInTheDocument();
    expect(head).toHaveBeenCalledTimes(1);

    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    rerender(wrapper());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(head).toHaveBeenCalledTimes(2));
    const [[preflight], [cancel]] = head.mock.calls;
    expect(preflight).toContain('/s/abc123/galleries/gallery-2/download/all?');
    expect(cancel).toBe(`${preflight}&zip_cancel=true`);
    expect(click).not.toHaveBeenCalled();
  });

  it('prompts for password again when a ZIP download loses share access', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.downloadSharedGalleryZip).mockRejectedValueOnce(
      new ApiError(401, 'ShareLink password required'),
    );

    render(wrapper());

    const button = await screen.findByRole('button', { name: /download all photos/i });
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));

    expect(await screen.findByRole('heading', { name: /password required/i })).toBeInTheDocument();
    expect(
      screen.getByText('Password is required or incorrect. Please try again.'),
    ).toBeInTheDocument();
  });

  it('shows the expired state when a ZIP download reports an expired share', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.downloadSharedGalleryZip).mockRejectedValueOnce(
      new ApiError(410, 'ShareLink expired'),
    );

    render(wrapper());

    const button = await screen.findByRole('button', { name: /download all photos/i });
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));

    expect(await screen.findByText(/link has expired/i)).toBeInTheDocument();
  });

  it('releases the lightbox before opening options and restores the same photo', async () => {
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: 'Lightbox download 2' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => mockLightboxOptions.onExited?.());
    const dialog = await screen.findByRole('dialog', { name: 'Download photo' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mockOpenLightbox).toHaveBeenLastCalledWith(1);
  });

  it('exposes the password gate after estimate access loss without restoring the lightbox', async () => {
    vi.mocked(shareLinkService.estimateSharedPhotoDownload).mockRejectedValueOnce(
      new ApiError(401, 'ShareLink password required'),
    );
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: 'Lightbox download 1' }));
    act(() => mockLightboxOptions.onExited?.());
    expect(await screen.findByRole('heading', { name: /password required/i })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockOpenLightbox).not.toHaveBeenCalled();
    expect(shareLinkService.downloadSharedPhoto).not.toHaveBeenCalled();
  });

  it('downloads a video directly without offering meaningless quality options', async () => {
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue({
      ...mockPublicGallery,
      photos: [{ ...mockPublicGallery.photos[0], media_type: 'video' }],
      total_photos: 1,
    });
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: 'Lightbox download 1' }));
    await waitFor(() => expect(shareLinkService.downloadSharedPhoto).toHaveBeenCalledWith(
      'abc123', 'p1', { quality: 'original', includeVideos: true },
    ));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(shareLinkService.estimateSharedPhotoDownload).not.toHaveBeenCalled();
  });

  it('offers the complete project download independently of the active gallery', async () => {
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockProjectGallery);
    render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: /download project/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Download files' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(shareLinkService.downloadSharedGalleryZip).toHaveBeenCalledWith('abc123', {
      quality: 'original', includeVideos: true,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(shareLinkService.downloadSharedProjectGalleryZip).not.toHaveBeenCalled();
  });

  it('closes an open chooser when route identity changes without reopening its lightbox', async () => {
    const { rerender } = render(wrapper());
    await userEvent.click(await screen.findByRole('button', { name: 'Lightbox download 1' }));
    act(() => mockLightboxOptions.onExited?.());
    expect(await screen.findByRole('dialog', { name: 'Download photo' })).toBeInTheDocument();
    mockRouteParams = { shareId: 'another-share' };
    rerender(wrapper());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockOpenLightbox).not.toHaveBeenCalled();
    expect(shareLinkService.downloadSharedPhoto).not.toHaveBeenCalled();
  });

  it('reuses nested gallery project navigation without refetching the root project share', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    let resolveGallerySwitch: (value: any) => void = () => {};
    const gallerySwitchPromise = new Promise<any>((resolve) => {
      resolveGallerySwitch = resolve;
    });

    vi.mocked(shareLinkService.getSharedGallery).mockImplementation(async (_shareId, options) => {
      if (options?.galleryId === 'gallery-2') {
        return gallerySwitchPromise;
      }
      if (options?.galleryId) {
        return mockProjectGallery as any;
      }
      throw new Error('root project share should not be refetched');
    });

    const { rerender } = render(wrapper());

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Photos' })).toBeInTheDocument();
    });

    const getRootProjectCalls = () =>
      vi
        .mocked(shareLinkService.getSharedGallery)
        .mock.calls.filter(([, options]) => !options?.galleryId).length;

    expect(getRootProjectCalls()).toBe(0);

    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-2' };
    rerender(wrapper());

    await waitFor(() => {
      expect(
        screen.getByRole('status', { name: 'Loading next gallery photos' }),
      ).toBeInTheDocument();
    });

    resolveGallerySwitch({
      ...mockProjectGallery,
      gallery_name: '3eds',
      project_navigation: {
        ...mockProjectShare,
        galleries: mockProjectShare.galleries,
      },
    });

    await waitFor(() => {
      expect(
        screen.queryByRole('status', { name: 'Loading next gallery photos' }),
      ).not.toBeInTheDocument();
    });

    expect(getRootProjectCalls()).toBe(0);
  });

  it('shows the sticky project selection bar only after selection starts and the hero is passed', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    vi.mocked(shareLinkService.getSharedGallery).mockImplementation(async (_shareId, options) => {
      if (options?.galleryId) {
        return mockProjectGallery as any;
      }
      return mockProjectShare as any;
    });
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
      list_title: 'Selected photos',
      limit_enabled: true,
      limit_value: 12,
      allow_photo_comments: false,
      require_name: true,
      require_email: false,
      require_phone: false,
      require_client_note: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 4,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [],
    } as any);
    window.localStorage.setItem('viewport-selection-resume-abc123', 'resume-token');

    render(wrapper());

    await waitFor(() => {
      expect(screen.queryByText('Loading gallery photos...')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('public-gallery-selection-bar')).not.toBeInTheDocument();

    Object.defineProperty(window, 'scrollY', { value: 500, writable: true, configurable: true });
    fireEvent.scroll(window);

    const stickyBar = await screen.findByTestId('public-gallery-selection-bar');
    expect(within(stickyBar).getByText('4 of 12 selected')).toBeInTheDocument();
    expect(within(stickyBar).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '33');
    expect(within(stickyBar).getByRole('button', { name: /open favorites/i })).toBeInTheDocument();
    expect(
      within(stickyBar).getByRole('button', { name: /finish selection/i }),
    ).toBeInTheDocument();
  });

  it('does not show the sticky project selection bar before a selection session starts', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', galleryId: 'gallery-1' };
    vi.mocked(shareLinkService.getSharedGallery).mockImplementation(async (_shareId, options) => {
      if (options?.galleryId) {
        return mockProjectGallery as any;
      }
      return mockProjectShare as any;
    });
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
      list_title: 'Selected photos',
      limit_enabled: true,
      limit_value: 12,
      allow_photo_comments: false,
      require_name: true,
      require_email: false,
      require_phone: false,
      require_client_note: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockRejectedValue(
      new ApiError(404, 'Selection session not found'),
    );

    render(wrapper());

    await waitFor(() => {
      expect(screen.queryByText('Loading gallery photos...')).not.toBeInTheDocument();
    });
    Object.defineProperty(window, 'scrollY', { value: 500, writable: true, configurable: true });
    fireEvent.scroll(window);

    expect(screen.queryByTestId('public-gallery-selection-bar')).not.toBeInTheDocument();
  });

  it('shows the same sticky selection bar for a standalone gallery, including zero selections', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 0,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [],
    } as any);
    window.localStorage.setItem('viewport-selection-resume-abc123', 'resume-token');

    render(wrapper());
    await screen.findByRole('heading', { level: 1, name: 'Public Gallery' });

    expect(screen.queryByTestId('public-gallery-selection-bar')).not.toBeInTheDocument();
    Object.defineProperty(window, 'scrollY', { value: 500, writable: true, configurable: true });
    fireEvent.scroll(window);

    const stickyBar = await screen.findByTestId('public-gallery-selection-bar');
    expect(within(stickyBar).getByText('0 selected')).toBeInTheDocument();
    expect(within(stickyBar).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveClass('pb-52');
  });

  it('refreshes the sticky bar to submitted status after finishing selection', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    const baseSession = {
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 2,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [],
    };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession)
      .mockResolvedValueOnce(baseSession as any)
      .mockResolvedValueOnce({
        ...baseSession,
        status: 'submitted',
        submitted_at: new Date().toISOString(),
      } as any);
    vi.mocked(shareLinkService.submitPublicSelectionSession).mockResolvedValue(undefined as any);
    window.localStorage.setItem('viewport-selection-resume-abc123', 'resume-token');
    const user = userEvent.setup();

    render(wrapper());
    await screen.findByRole('heading', { level: 1, name: 'Public Gallery' });
    Object.defineProperty(window, 'scrollY', { value: 500, writable: true, configurable: true });
    fireEvent.scroll(window);

    const stickyBar = await screen.findByTestId('public-gallery-selection-bar');
    await user.click(within(stickyBar).getByRole('button', { name: /finish selection/i }));

    await waitFor(() => {
      expect(within(stickyBar).getByText('Selection submitted')).toBeInTheDocument();
      expect(
        within(stickyBar).queryByRole('button', { name: /finish selection/i }),
      ).not.toBeInTheDocument();
    });
    expect(shareLinkService.submitPublicSelectionSession).toHaveBeenCalledWith(
      'abc123',
      'resume-token',
    );
  });

  it.each([
    ['Selected photos', 'Выбранные фото'],
    ['Photos for the album', 'Photos for the album'],
  ])('renders selection title %s in the gallery and favorites after a language switch', async (storedTitle, russianTitle) => {
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
      list_title: storedTitle,
      limit_enabled: false,
      limit_value: null,
      allow_photo_comments: false,
      require_name: true,
      require_email: false,
      require_phone: false,
      require_client_note: false,
      created_at: '2026-04-15T10:00:00Z',
      updated_at: '2026-04-15T10:00:00Z',
    });
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 0,
      submitted_at: null,
      last_activity_at: '2026-04-15T10:00:00Z',
      created_at: '2026-04-15T10:00:00Z',
      updated_at: '2026-04-15T10:00:00Z',
      resume_token: 'resume-token',
      items: [],
    });
    const { rerender } = render(wrapper());
    try {
      expect(await screen.findByText(storedTitle)).toBeInTheDocument();
      await act(() => changeLocale('ru-RU'));
      expect(screen.getByText(russianTitle)).toBeInTheDocument();
      expect(shareLinkService.getPublicSelectionConfig).toHaveBeenCalledOnce();

      mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
      rerender(wrapper());
      expect(await screen.findByRole('heading', { name: russianTitle })).toBeInTheDocument();
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('relocalizes a retained favorites session failure without dropping the resume token', async () => {
    const tokenKey = 'viewport-selection-resume-abc123';
    window.localStorage.setItem(tokenKey, 'existing-token');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({ is_enabled: true } as never);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockRejectedValueOnce(new ApiError(503, 'favorites unavailable'));
    render(wrapper());
    try {
      expect(await screen.findByText('favorites unavailable')).toBeInTheDocument();
      await act(() => changeLocale('ru-RU'));
      expect(screen.getByText('Не удалось загрузить настройки отбора')).toBeInTheDocument();
      expect(shareLinkService.getPublicSelectionSession).toHaveBeenCalledExactlyOnceWith('abc123', 'existing-token');
      expect(window.localStorage.getItem(tokenKey)).toBe('existing-token');
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });

  it('submits the start selection modal with Enter from the name field', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    const user = userEvent.setup();
    const createdSession = {
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 1,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [
        {
          photo_id: 'p1',
          comment: null,
          selected_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.startPublicSelectionSession).mockResolvedValue(
      createdSession as any,
    );
    vi.mocked(shareLinkService.togglePublicSelectionItem).mockResolvedValue(undefined as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(createdSession as any);

    render(wrapper());

    const favoriteButton = await screen.findByRole('button', { name: /add 1.jpg to favorites/i });
    await user.click(favoriteButton);
    const nameInput = await screen.findByLabelText(/your name/i);

    await user.type(nameInput, 'Jane Client{enter}');

    await waitFor(() => {
      expect(shareLinkService.startPublicSelectionSession).toHaveBeenCalledWith('abc123', {
        client_name: 'Jane Client',
        client_email: null,
        client_phone: null,
        client_note: null,
      });
    });
  });

  it('shows a friendly message and skips the API when the name is empty', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    const user = userEvent.setup();
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);

    render(wrapper());

    const favoriteButton = await screen.findByRole('button', { name: /add 1.jpg to favorites/i });
    await user.click(favoriteButton);
    await screen.findByLabelText(/your name/i);

    await user.click(screen.getByRole('button', { name: /continue/i }));

    expect(
      await screen.findByText('Please enter your name.', { selector: '[role=alert]' }),
    ).toBeInTheDocument();
    expect(shareLinkService.startPublicSelectionSession).not.toHaveBeenCalled();
  });

  it('shows a compact note trigger for selected photos instead of placing comments in the grid', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
      list_title: 'Selected photos',
      limit_enabled: false,
      limit_value: null,
      allow_photo_comments: true,
      require_name: true,
      require_email: false,
      require_phone: false,
      require_client_note: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 1,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [
        {
          photo_id: 'p1',
          comment: null,
          selected_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    } as any);
    window.localStorage.setItem('viewport-selection-resume-abc123', 'resume-token');

    render(wrapper());

    await waitFor(() => {
      expect(screen.getByLabelText(/remove 1.jpg from favorites/i)).toBeInTheDocument();
    });

    const noteButton = screen.getByLabelText(/add a note for 1.jpg/i);
    expect(noteButton).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Comment for this photo')).not.toBeInTheDocument();

    fireEvent.click(noteButton);

    const commentInput = await screen.findByPlaceholderText('Comment for this photo');
    expect(commentInput).toHaveFocus();
  });

  it('does not look up favorite photos while paginating the ordinary gallery', async () => {
    const nextPagePhoto = makePublicPhoto('page-two');
    const favorite = makePublicPhoto('beyond-visible-pages');
    const nextPage = Promise.withResolvers<typeof mockPublicGallery>();
    const firstPagePhotos = Array.from({ length: 100 }, (_, index) => makePublicPhoto(`page-one-${index}`));
    vi.mocked(shareLinkService.getSharedGallery)
      .mockResolvedValueOnce({ ...mockPublicGallery, photos: firstPagePhotos, total_photos: 102 })
      .mockReturnValueOnce(nextPage.promise);
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(makeFavoritesSession([favorite.photo_id]));
    const lookup = vi.mocked(shareLinkService.getPublicPhotosByIds).mockResolvedValue([favorite]);
    window.localStorage.setItem('viewport-selection-resume-abc123', 'resume-token');

    render(wrapper());
    expect(await screen.findByRole('button', { name: 'Open favorites (1 selected)' })).toBeInTheDocument();
    await waitFor(() => expect(shareLinkService.getSharedGallery).toHaveBeenLastCalledWith(
      'abc123', { limit: 100, offset: 100, galleryId: undefined }, expect.any(AbortSignal),
    ));

    await act(async () => nextPage.resolve({
      ...mockPublicGallery,
      photos: [nextPagePhoto],
      total_photos: 102,
    }));

    expect(screen.getByRole('img', { name: 'page-two.jpg' })).toBeInTheDocument();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not repeat a favorites photo lookup after saving a photo comment', async () => {
    const favorite = makePublicPhoto('outside-first-page');
    const session = makeFavoritesSession([favorite.photo_id]);
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(session);
    const lookup = vi.mocked(shareLinkService.getPublicPhotosByIds).mockResolvedValue([favorite]);
    vi.mocked(shareLinkService.updatePublicSelectionItemComment).mockResolvedValueOnce({
      ...session.items[0], comment: 'Please retouch this photo',
    });

    render(wrapper());
    fireEvent.click(await screen.findByRole('button', { name: 'Add a note for outside-first-page.jpg' }));
    const comment = await screen.findByPlaceholderText('Comment for this photo');
    fillInput(comment, 'Please retouch this photo');
    fireEvent.keyDown(comment, { key: 'Enter', ctrlKey: true });

    expect(await screen.findByRole('button', { name: 'Edit a note for outside-first-page.jpg' })).toBeInTheDocument();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('clears favorites loading when the new selection no longer needs a pending photo', async () => {
    const pending = Promise.withResolvers<PublicPhoto[]>();
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession)
      .mockResolvedValueOnce(makeFavoritesSession(['pending-photo']))
      .mockResolvedValueOnce(makeFavoritesSession(['p1'], 'next-token'));
    vi.mocked(shareLinkService.getPublicPhotosByIds).mockReturnValueOnce(pending.promise);

    const { rerender } = render(wrapper());
    expect(await screen.findByText('Loading selected photos...')).toBeInTheDocument();
    mockRouteParams = { shareId: 'abc123', resumeToken: 'next-token' };
    rerender(wrapper());

    expect(await screen.findByRole('button', { name: 'Remove 1.jpg from favorites' })).toBeInTheDocument();
    expect(screen.queryByText('Loading selected photos...')).not.toBeInTheDocument();
  });

  it('does not replace the current favorites with a late lookup from the previous selection', async () => {
    const previous = makePublicPhoto('previous-favorite');
    const current = makePublicPhoto('current-favorite');
    const pending = Promise.withResolvers<PublicPhoto[]>();
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession)
      .mockResolvedValueOnce(makeFavoritesSession([previous.photo_id]))
      .mockResolvedValueOnce(makeFavoritesSession([current.photo_id], 'next-token'));
    vi.mocked(shareLinkService.getPublicPhotosByIds).mockImplementation((_shareId, ids) => (
      ids.includes(previous.photo_id) ? pending.promise : Promise.resolve([current])
    ));

    const { rerender } = render(wrapper());
    expect(await screen.findByText('Loading selected photos...')).toBeInTheDocument();
    expect(shareLinkService.getPublicPhotosByIds).toHaveBeenCalledOnce();
    mockRouteParams = { shareId: 'abc123', resumeToken: 'next-token' };
    rerender(wrapper());
    expect(await screen.findByRole('button', { name: 'Remove current-favorite.jpg from favorites' })).toBeInTheDocument();

    await act(async () => pending.resolve([previous]));

    expect(screen.getByRole('button', { name: 'Remove current-favorite.jpg from favorites' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'previous-favorite.jpg' })).not.toBeInTheDocument();
  });

  it('reuses first-page photos when opening a cold favorites link', async () => {
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    const gallery = Promise.withResolvers<typeof mockPublicGallery>();
    vi.mocked(shareLinkService.getSharedGallery).mockReturnValueOnce(gallery.promise);
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(makeFavoritesSession(['p2', 'p1']));

    await act(async () => {
      render(wrapper());
    });
    expect(shareLinkService.getPublicSelectionSession).toHaveBeenCalledWith('abc123', 'resume-token');
    expect(shareLinkService.getPublicPhotosByIds).not.toHaveBeenCalled();

    await act(async () => gallery.resolve(mockPublicGallery));
    expect(screen.getByRole('button', { name: 'Remove 2.jpg from favorites' })).toBeInTheDocument();
    expect(shareLinkService.getPublicPhotosByIds).not.toHaveBeenCalled();
  });

  it('opens shared project favorites in selection order and finishes the same selection', async () => {
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    const first = makePublicPhoto('gallery-one-favorite');
    const second = makePublicPhoto('gallery-two-favorite');
    const baseSession = makeFavoritesSession([second.photo_id, first.photo_id]);
    const session = {
      ...baseSession,
      items: [
        { ...baseSession.items[0], gallery_id: 'gallery-2' },
        { ...baseSession.items[1], gallery_id: 'gallery-1' },
      ],
    };
    vi.mocked(shareLinkService.getSharedGallery).mockResolvedValue(mockProjectShare);
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession)
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce({ ...session, status: 'submitted', submitted_at: selectionTimestamp });
    vi.mocked(shareLinkService.getPublicPhotosByIds).mockResolvedValueOnce([first, second]);
    vi.mocked(shareLinkService.submitPublicSelectionSession).mockResolvedValueOnce({
      status: 'submitted', selected_count: 2, submitted_at: selectionTimestamp, notification_enqueued: false,
    });

    const user = userEvent.setup();
    render(wrapper());
    await user.click(await screen.findByRole('button', { name: 'gallery-two-favorite.jpg' }));
    expect(mockOpenLightbox).toHaveBeenLastCalledWith(0);
    expect(screen.getAllByTestId('lightbox-slide').map((slide) => slide.firstChild?.textContent))
      .toEqual([second.full_url, first.full_url]);
    expect(mockNavigate).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Finish selection' }));
    expect(await screen.findByText('Jane Client • Selection submitted')).toBeInTheDocument();
    expect(shareLinkService.submitPublicSelectionSession).toHaveBeenCalledWith('abc123', 'resume-token');
    expect(shareLinkService.getPublicPhotosByIds).toHaveBeenCalledOnce();
  });

  it.each([false, true])('retries a short favorites response with a retained photo: %s', async (partial) => {
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    const first = makePublicPhoto('first-favorite');
    const missing = makePublicPhoto('missing-favorite');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(makeFavoritesSession(
      partial ? [first.photo_id, missing.photo_id] : [missing.photo_id],
    ));
    const lookup = vi.mocked(shareLinkService.getPublicPhotosByIds)
      .mockResolvedValueOnce(partial ? [first] : [])
      .mockResolvedValueOnce([missing]);
    const user = userEvent.setup();
    render(wrapper());

    expect(await screen.findByRole('alert')).toHaveTextContent(partial
      ? 'Some selected photos could not be loaded.' : 'Failed to load selected photos');
    expect(screen.queryByText('No photos selected yet')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'first-favorite.jpg' })).toHaveLength(partial ? 1 : 0);

    await user.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByRole('button', { name: 'missing-favorite.jpg' })).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'first-favorite.jpg' })).toHaveLength(partial ? 1 : 0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1]?.[1]).toEqual([missing.photo_id]);
  });

  it('keeps the favorites entry link when a photo lookup requires unlocking the share again', async () => {
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    const favorite = makePublicPhoto('protected-favorite');
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(makeFavoritesSession([favorite.photo_id]));
    vi.mocked(shareLinkService.getPublicPhotosByIds)
      .mockRejectedValueOnce(new ApiError(401, 'ShareLink password required'))
      .mockResolvedValueOnce([favorite]);
    vi.mocked(shareLinkService.unlockSharedGallery).mockResolvedValueOnce(undefined);

    render(wrapper());
    fillInput(await screen.findByLabelText('Share password'), 'client-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Unlock share' }));

    expect(await screen.findByRole('button', { name: 'protected-favorite.jpg' })).toBeInTheDocument();
    expect(shareLinkService.unlockSharedGallery).toHaveBeenCalledWith('abc123', 'client-pass');
    expect(shareLinkService.getPublicSelectionSession).toHaveBeenLastCalledWith('abc123', 'resume-token');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'ShareLink not found', 'Gallery Not Available'],
    [410, 'ShareLink expired', 'Link Has Expired'],
  ])('uses the share-access screen when favorites lookup returns %i', async (status, detail, heading) => {
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };
    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue(favoritesConfig);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue(makeFavoritesSession(['outside-first-page']));
    vi.mocked(shareLinkService.getPublicPhotosByIds).mockRejectedValueOnce(new ApiError(status, detail));

    render(wrapper());
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try Again' })).not.toBeInTheDocument();
  });

  it('renders dedicated favorites view with finish button and back navigation', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };

    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 1,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [
        {
          photo_id: 'p1',
          comment: null,
          selected_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    } as any);

    render(wrapper());

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /finish selection/i })).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: /back to gallery/i })).toBeInTheDocument();
    expect(screen.getByText('Jane Client • Selection in progress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /download all photos/i })).not.toBeInTheDocument();
  });

  it('persists route resume token locally after opening favorites link', async () => {
    const { shareLinkService } = await import('../../services/shareLinkService');
    mockRouteParams = { shareId: 'abc123', resumeToken: 'resume-token' };

    vi.mocked(shareLinkService.getPublicSelectionConfig).mockResolvedValue({
      is_enabled: true,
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
    } as any);
    vi.mocked(shareLinkService.getPublicSelectionSession).mockResolvedValue({
      id: 'session-1',
      sharelink_id: 'abc123',
      status: 'in_progress',
      client_name: 'Jane Client',
      client_email: null,
      client_phone: null,
      client_note: null,
      selected_count: 1,
      submitted_at: null,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      resume_token: 'resume-token',
      items: [],
    } as any);

    render(wrapper());

    await waitFor(() => {
      expect(window.localStorage.setItem).toHaveBeenCalledWith(
        'viewport-selection-resume-abc123',
        'resume-token',
      );
    });
  });
});
