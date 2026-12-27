import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';

import { DashboardPage } from '../../pages/DashboardPage';
import type { Project, ShareLink } from '../../types';

vi.mock('../../components/dashboard/ProjectCard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/dashboard/ProjectCard')>();
  return { ...actual, ProjectCard: vi.fn(actual.ProjectCard) };
});

const mockNavigate = vi.fn();

const makeProject = (overrides: Partial<Project>): Project => ({
  id: 'project-1',
  owner_id: 'user-1',
  name: 'Project 1',
  created_at: '2024-01-01T00:00:00Z',
  shooting_date: '2024-01-01',
  manual_order: 0,
  entry_gallery_id: 'gallery-1',
  entry_gallery_name: 'Main Gallery',
  gallery_count: 1,
  visible_gallery_count: 1,
  has_entry_gallery: true,
  total_photo_count: 12,
  total_size_bytes: 0,
  has_active_share_links: false,
  active_share_link_count: 0,
  latest_share_link_id: null,
  active_viewers_count: 0,
  last_activity_at: '2024-01-01T00:00:00Z',
  cover_photo_thumbnail_url: null,
  preview_thumbnail_urls: [],
  cover_photo_id: null,
  cover_focal_x: 50,
  cover_focal_y: 50,
  cover_display_option: 'centered_title',
  title_font: 'pt_sans',
  title_position: 'auto',
  public_photo_spacing: 'medium',
  public_color_scheme: 'light',
  ...overrides,
});

const mockProjects: Project[] = [
  makeProject({
    id: 'project-1',
    name: 'Wedding Weekend',
    entry_gallery_id: 'gallery-1',
    entry_gallery_name: 'Photos',
    gallery_count: 2,
    visible_gallery_count: 2,
    total_photo_count: 20,
  }),
  makeProject({
    id: 'project-2',
    name: 'A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card',
    entry_gallery_id: 'gallery-2',
    entry_gallery_name: 'Preview Gallery',
    gallery_count: 1,
    visible_gallery_count: 1,
    total_photo_count: 8,
    has_active_share_links: true,
    active_share_link_count: 2,
    latest_share_link_id: 'share-2',
    active_viewers_count: 3,
    cover_photo_thumbnail_url: 'https://example.com/cover.jpg',
    preview_thumbnail_urls: [
      'https://example.com/preview-1.jpg',
      'https://example.com/preview-2.jpg',
      'https://example.com/preview-3.jpg',
      'https://example.com/preview-4.jpg',
    ],
  }),
];

const makeShareLink = (id: string): ShareLink => ({
  id,
  scope_type: 'project',
  gallery_id: null,
  project_id: 'project-1',
  expires_at: null,
  views: 0,
  zip_downloads: 0,
  single_downloads: 0,
  created_at: '2026-07-24T00:00:00Z',
});

vi.mock('../../services/projectService', () => ({
  projectService: {
    getProjects: vi.fn(),
    createProject: vi.fn(),
    getProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    reorderProjects: vi.fn(),
    createProjectGallery: vi.fn(),
  },
}));

vi.mock('../../services/shareLinkService', () => ({
  shareLinkService: {
    createProjectShareLink: vi.fn(),
  },
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

const fillInput = (input: HTMLElement, value: string) => {
  fireEvent.change(input, { target: { value } });
};

const DashboardPageWrapper = ({ initialPath = '/dashboard' }: { initialPath?: string }) => (
  <MemoryRouter initialEntries={[initialPath]}>
    <DashboardPage />
    <LocationProbe />
  </MemoryRouter>
);

describe('DashboardPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockNavigate.mockReset();

    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.getProjects).mockReset();
    vi.mocked(projectService.createProject).mockReset();
    vi.mocked(projectService.updateProject).mockReset();
    vi.mocked(projectService.deleteProject).mockReset();
    vi.mocked(projectService.reorderProjects).mockReset();
    vi.mocked(projectService.getProjects).mockResolvedValue({
      projects: mockProjects,
      total: mockProjects.length,
      page: 1,
      size: 18,
    });
    vi.mocked(projectService.deleteProject).mockResolvedValue(undefined);

    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.createProjectShareLink).mockReset();
  });

  it('renders the approved dashboard hierarchy and card content model', async () => {
    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');

    expect(screen.getAllByRole('heading', { level: 1, name: 'Projects' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'New project' })).toHaveLength(1);
    expect(screen.getByLabelText('Search projects')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search projects')).toBeInTheDocument();
    expect(screen.getByLabelText('Sort projects')).toHaveTextContent('Manual order');
    expect(
      screen.queryByRole('heading', { level: 2, name: 'Project library' }),
    ).not.toBeInTheDocument();

    expect(
      screen.getByRole('article', { name: /Wedding Weekend.*20 photos/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('article', { name: /A Very Long Editorial.*2 active share links/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('3 watching')).toBeInTheDocument();
    expect(screen.getByText('2 projects')).toBeInTheDocument();

    expect(screen.getAllByText('Photos')).toHaveLength(2);
    expect(screen.getAllByText('Storage')).toHaveLength(2);
    expect(screen.getAllByText('Links')).toHaveLength(2);
    expect(
      screen.getByRole('heading', {
        level: 2,
        name: 'A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card',
      }),
    ).toHaveClass('wrap-anywhere', 'line-clamp-2');
    expect(screen.getByRole('link', { name: 'Open Wedding Weekend' })).toHaveAttribute(
      'href',
      '/projects/project-1',
    );

    expect(screen.queryByText(/^PROJECT$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/starts with/i)).not.toBeInTheDocument();
    expect(screen.queryByText('No share link')).not.toBeInTheDocument();
    expect(screen.queryByText('Single-gallery project')).not.toBeInTheDocument();
    expect(screen.queryByText('Multi-gallery project')).not.toBeInTheDocument();
  });
  it('localizes singular project counts with active search text', async () => {
    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.getProjects).mockResolvedValue({
      projects: [makeProject({ name: 'Porto wedding' })],
      total: 1,
      page: 1,
      size: 18,
    });

    render(<DashboardPageWrapper initialPath="/dashboard?search=Porto" />);

    expect(await screen.findByText('1 project matching “Porto”')).toBeInTheDocument();
  });

  it('fetches projects using the project-only pagination defaults', async () => {
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(1, 18, {
        search: undefined,
        sort_by: 'manual_order',
        order: 'asc',
      });
    });
  });

  it('keeps search keystrokes local until the debounced URL update', async () => {
    const { ProjectCard } = await import('../../components/dashboard/ProjectCard');
    const { projectService } = await import('../../services/projectService');
    render(<DashboardPageWrapper />);
    await screen.findByText('Wedding Weekend');
    const before = vi.mocked(ProjectCard).mock.calls.length;
    vi.useFakeTimers();
    try {
      const input = screen.getByRole('searchbox', { name: 'Search projects' });
      for (const value of ['c', 'cl', 'cli', 'clie', 'clien', 'client']) {
        fireEvent.change(input, { target: { value } });
      }
      expect(vi.mocked(ProjectCard).mock.calls).toHaveLength(before);
      expect(projectService.getProjects).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
        search: 'client',
        sort_by: 'manual_order',
        order: 'asc',
      });
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('switches between grid and list without losing filters, pagination or refetching', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    render(
      <DashboardPageWrapper initialPath="/dashboard?search=client&sort_by=name&order=asc&page=3" />,
    );
    await screen.findByText('Wedding Weekend');
    await user.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('table', { name: 'Project library' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/dashboard?search=client&sort_by=name&order=asc&page=3&view=list',
    );
    expect(screen.getByRole('link', { name: /Wedding Weekend/ })).toHaveAttribute(
      'href',
      '/projects/project-1',
    );
    expect(projectService.getProjects).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(
      screen.getByRole('article', { name: /Wedding Weekend.*20 photos/i }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('location')).not.toHaveTextContent('view=list');
    expect(projectService.getProjects).toHaveBeenCalledTimes(1);
  });

  it('exposes project loading as a polite live status', async () => {
    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.getProjects).mockReturnValue(new Promise(() => undefined));

    render(<DashboardPageWrapper />);

    expect(screen.getByRole('status', { name: 'Loading projects' })).toHaveAttribute(
      'aria-live',
      'polite',
    );
  });

  it('keeps loaded cards mounted while sorting and preserves them when the request fails', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    let rejectRequest!: (reason: Error) => void;
    vi.mocked(projectService.getProjects)
      .mockResolvedValueOnce({
        projects: mockProjects,
        total: 2,
        page: 1,
        size: 18,
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRequest = reject;
          }),
      );

    render(<DashboardPageWrapper initialPath="/dashboard?sort_by=name&order=asc" />);
    const card = await screen.findByRole('article', { name: /Wedding Weekend.*20 photos/i });
    await user.click(screen.getByLabelText('Sort projects'));
    fireEvent.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'Manual order' }),
    );

    await screen.findByText('Updating projects…');
    expect(screen.getByRole('article', { name: /Wedding Weekend.*20 photos/i })).toBe(card);
    expect(screen.getByRole('region', { name: 'Projects grid' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(screen.queryByLabelText('Loading projects')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Manual order is required to move Wedding Weekend' }),
    ).toBeDisabled();

    await act(async () => rejectRequest(new Error('Connection interrupted')));
    await screen.findByText('Connection interrupted');
    expect(screen.getByRole('article', { name: /Wedding Weekend.*20 photos/i })).toBe(card);
    expect(screen.getByRole('region', { name: 'Projects grid' })).toHaveAttribute(
      'aria-busy',
      'false',
    );
    expect(
      screen.getByRole('button', { name: 'Manual order is required to move Wedding Weekend' }),
    ).toBeDisabled();
  });

  it('clears search immediately, keeps the selected sort and returns focus to the input', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    render(
      <DashboardPageWrapper initialPath="/dashboard?search=wedding&sort_by=name&order=asc&page=3" />,
    );
    await screen.findByText('Wedding Weekend');
    await user.click(screen.getByRole('button', { name: 'Clear project search' }));
    const input = screen.getByRole('searchbox', { name: 'Search projects' });
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    await waitFor(() =>
      expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
        search: undefined,
        sort_by: 'name',
        order: 'asc',
      }),
    );
    await user.type(input, 'editorial');
    await user.keyboard('{Escape}');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Clear project search' })).not.toBeInTheDocument();
  });

  it('polls project delivery activity every 60 seconds without returning to loading state', async () => {
    vi.useFakeTimers();
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText('Wedding Weekend')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading projects')).not.toBeInTheDocument();
    vi.mocked(projectService.getProjects).mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(projectService.getProjects).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Wedding Weekend')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading projects')).not.toBeInTheDocument();
  });

  it('ignores a stale project response after a newer request has completed', async () => {
    const { projectService } = await import('../../services/projectService');
    const freshProject = makeProject({ id: 'project-fresh', name: 'Fresh Result' });
    let resolveStale!: (value: {
      projects: Project[];
      total: number;
      page: number;
      size: number;
    }) => void;
    const staleRequest = new Promise<{
      projects: Project[];
      total: number;
      page: number;
      size: number;
    }>((resolve) => {
      resolveStale = resolve;
    });

    vi.mocked(projectService.getProjects)
      .mockReturnValueOnce(staleRequest)
      .mockResolvedValueOnce({
        projects: [freshProject],
        total: 1,
        page: 1,
        size: 18,
      });

    render(<DashboardPageWrapper />);
    fillInput(screen.getByLabelText('Search projects'), 'fresh');

    expect(await screen.findByText('Fresh Result', {}, { timeout: 1500 })).toBeInTheDocument();

    await act(async () => {
      resolveStale({
        projects: mockProjects,
        total: mockProjects.length,
        page: 1,
        size: 18,
      });
      await staleRequest;
    });

    expect(screen.getByText('Fresh Result')).toBeInTheDocument();
    expect(screen.queryByText('Wedding Weekend')).not.toBeInTheDocument();
  });

  it('requests project search from query params', async () => {
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper initialPath="/dashboard?search=weekend" />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(1, 18, {
        search: 'weekend',
        sort_by: 'manual_order',
        order: 'asc',
      });
    });
  });

  it('initializes project sorting from query params', async () => {
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper initialPath="/dashboard?sort_by=photo_count&order=asc" />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(1, 18, {
        search: undefined,
        sort_by: 'photo_count',
        order: 'asc',
      });
    });
    expect(screen.getByLabelText('Sort projects')).toHaveTextContent('Photo count (low to high)');
  });

  it('updates project sorting in the URL and resets pagination', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper initialPath="/dashboard?page=3" />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(3, 18, {
        search: undefined,
        sort_by: 'manual_order',
        order: 'asc',
      });
    });

    await user.click(screen.getByLabelText('Sort projects'));
    fireEvent.click(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: 'Photo count (high to low)',
      }),
    );

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
        search: undefined,
        sort_by: 'photo_count',
        order: 'desc',
      });
    });
    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard?sort_by=photo_count');

    await user.click(screen.getByLabelText('Sort projects'));
    fireEvent.click(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: 'Photo count (low to high)',
      }),
    );

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
        search: undefined,
        sort_by: 'photo_count',
        order: 'asc',
      });
    });
    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard?sort_by=photo_count');
  });

  it('updates project search and resets pagination without dropping the search query', async () => {
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper initialPath="/dashboard?page=3" />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(3, 18, {
        search: undefined,
        sort_by: 'manual_order',
        order: 'asc',
      });
    });

    fillInput(screen.getByLabelText('Search projects'), 'client');

    await waitFor(
      () => {
        expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
          search: 'client',
          sort_by: 'manual_order',
          order: 'asc',
        });
      },
      { timeout: 1500 },
    );

    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard?search=client');
  });

  it('debounces project search before requesting filtered results', async () => {
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper initialPath="/dashboard?page=3" />);

    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledWith(3, 18, {
        search: undefined,
        sort_by: 'manual_order',
        order: 'asc',
      });
    });

    vi.useFakeTimers();

    try {
      const searchInput = screen.getByLabelText('Search projects');

      await act(async () => {
        fireEvent.change(searchInput, { target: { value: '' } });
        fireEvent.change(searchInput, { target: { value: 'client' } });
      });

      expect(projectService.getProjects).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(299);
      });

      expect(projectService.getProjects).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(projectService.getProjects).toHaveBeenLastCalledWith(1, 18, {
        search: 'client',
        sort_by: 'manual_order',
        order: 'asc',
      });
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it.each(['name', 'date'])('clears creation errors after editing the %s', async (field) => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    vi.mocked(projectService.createProject).mockResolvedValue(
      makeProject({
        id: 'project-3',
        name: 'Client Delivery',
        entry_gallery_id: null,
        entry_gallery_name: null,
        has_entry_gallery: false,
        gallery_count: 0,
        visible_gallery_count: 0,
      }),
    );

    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New project' }));
    const nameInput = dialog.getByRole('textbox', { name: 'Project name' });
    const createButton = dialog.getByRole('button', { name: 'Create Project' });
    vi.mocked(projectService.createProject).mockRejectedValueOnce(new Error('Service unavailable'));
    fillInput(nameInput, 'Client Delivery');
    await user.click(createButton);
    expect(await dialog.findByRole('alert')).toHaveTextContent('Service unavailable');
    expect(nameInput).toHaveValue('Client Delivery');
    if (field === 'name') {
      fillInput(nameInput, 'Revised Delivery');
    } else {
      const calendar = dialog.getByRole('button', { name: /project date/i });
      vi.spyOn(calendar, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 16, 160, 44));
      await user.click(calendar);
      await user.click(dialog.getByRole('button', { name: 'Clear' }));
    }
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(createButton);

    await waitFor(() => {
      expect(projectService.createProject).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining(
          field === 'name' ? { name: 'Revised Delivery' } : { shooting_date: undefined },
        ),
      );
      expect(mockNavigate).toHaveBeenCalledWith('/projects/project-3');
    });
  });

  it('renames a project through the extracted modal state and refreshes the list', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.updateProject).mockResolvedValue(
      makeProject({ id: 'project-1', name: 'Renamed Delivery' }),
    );

    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');
    fireEvent.click(screen.getByLabelText('Project actions for Wedding Weekend'));
    fireEvent.click(await screen.findByRole('button', { name: 'Rename project' }));

    const renameInput = await screen.findByLabelText('Project name');
    expect(renameInput).toHaveValue('Wedding Weekend');
    await user.clear(renameInput);
    await user.type(renameInput, 'Renamed Delivery');
    await user.click(screen.getByRole('button', { name: 'Save name' }));

    await waitFor(() => {
      expect(projectService.updateProject).toHaveBeenCalledWith('project-1', {
        name: 'Renamed Delivery',
      });
    });
    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByRole('dialog', { name: 'Rename project' })).not.toBeInTheDocument();
  });

  it('clears a successful copy announcement when a later copy fails', async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      render(<DashboardPageWrapper />);

      await screen.findByText('Wedding Weekend');
      fireEvent.click(
        screen.getByLabelText(
          'Project actions for A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card',
        ),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Copy latest share link' }));

      const successAnnouncement =
        'Latest share link for A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card copied.';
      expect(await screen.findByText(successAnnouncement)).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/share/share-2`);

      writeText.mockRejectedValueOnce(new Error('Clipboard access denied'));
      fireEvent.click(
        screen.getByLabelText(
          'Project actions for A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card',
        ),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Copy latest share link' }));

      expect(await screen.findByText('Clipboard access denied')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(successAnnouncement)).not.toBeInTheDocument();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('treats a false clipboard fallback result as a copy failure and cleans up', async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const execCommand = vi.fn().mockReturnValue(false);
    Reflect.deleteProperty(navigator, 'clipboard');
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    try {
      render(<DashboardPageWrapper />);

      await screen.findByText('Wedding Weekend');
      fireEvent.click(
        screen.getByLabelText(
          'Project actions for A Very Long Editorial Project Title That Still Needs To Fit Cleanly On The Card',
        ),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Copy latest share link' }));

      expect(await screen.findByText('Failed to copy text to clipboard')).toBeInTheDocument();
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(document.querySelector('textarea')).not.toBeInTheDocument();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (execCommandDescriptor) {
        Object.defineProperty(document, 'execCommand', execCommandDescriptor);
      } else {
        Reflect.deleteProperty(document, 'execCommand');
      }
    }
  });

  it('refreshes after creating a share link even when copying it fails', async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard access denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { projectService } = await import('../../services/projectService');
    const { shareLinkService } = await import('../../services/shareLinkService');
    vi.mocked(shareLinkService.createProjectShareLink).mockResolvedValue(
      makeShareLink('created-share'),
    );

    try {
      render(<DashboardPageWrapper />);

      await screen.findByText('Wedding Weekend');
      fireEvent.click(screen.getByLabelText('Project actions for Wedding Weekend'));
      fireEvent.click(await screen.findByRole('button', { name: 'Create share link' }));

      expect(
        await screen.findByText('Share link created, but copy failed: Clipboard access denied'),
      ).toBeInTheDocument();
      expect(shareLinkService.createProjectShareLink).toHaveBeenCalledWith('project-1', {
        expires_at: null,
      });
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/share/created-share`);
      await waitFor(() => {
        expect(projectService.getProjects).toHaveBeenCalledTimes(2);
      });
      expect(screen.queryByText('Failed to create project share link')).not.toBeInTheDocument();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('creates a project when Enter is pressed in the project modal', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    vi.mocked(projectService.createProject).mockResolvedValue(
      makeProject({
        id: 'project-3',
        name: 'Keyboard Delivery',
        entry_gallery_id: null,
        entry_gallery_name: null,
        has_entry_gallery: false,
        gallery_count: 0,
        visible_gallery_count: 0,
      }),
    );

    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');
    await user.click(screen.getByRole('button', { name: 'New project' }));
    await user.type(screen.getByPlaceholderText('Project name'), 'Keyboard Delivery{Enter}');

    await waitFor(() => {
      expect(projectService.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Keyboard Delivery' }),
      );
    });
  });

  it('navigates to a created project without waiting for dashboard refresh', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    const pendingRefresh = new Promise<never>(() => {});

    vi.mocked(projectService.getProjects)
      .mockResolvedValueOnce({
        projects: mockProjects,
        total: mockProjects.length,
        page: 1,
        size: 18,
      })
      .mockReturnValueOnce(pendingRefresh);
    vi.mocked(projectService.createProject).mockResolvedValue(
      makeProject({
        id: 'project-3',
        name: 'Client Delivery',
        entry_gallery_id: null,
        entry_gallery_name: null,
        has_entry_gallery: false,
        gallery_count: 0,
        visible_gallery_count: 0,
      }),
    );

    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');
    await user.click(screen.getByRole('button', { name: 'New project' }));
    fillInput(screen.getByPlaceholderText('Project name'), 'Client Delivery');
    await user.click(screen.getByRole('button', { name: 'Create Project' }));

    await waitFor(() => {
      expect(projectService.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Client Delivery' }),
      );
    });
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/projects/project-3');
    });
  });

  it('deletes a project from the dashboard using the shared confirmation flow', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');

    render(<DashboardPageWrapper />);

    await screen.findByText('Wedding Weekend');
    fireEvent.click(screen.getByLabelText('Project actions for Wedding Weekend'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));

    const deleteDialog = await screen.findByRole('dialog', { name: /delete project/i });
    expect(
      within(deleteDialog).getByText(/delete “Wedding Weekend” and all of its galleries/i),
    ).toBeInTheDocument();

    await user.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(projectService.deleteProject).toHaveBeenCalledWith('project-1');
    });
    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenCalledTimes(2);
    });
  });

  it('moves to the previous valid page after deleting the only project on the last page', async () => {
    const user = userEvent.setup();
    const { projectService } = await import('../../services/projectService');
    const lastPageProject = makeProject({
      id: 'project-37',
      name: 'Last Project',
      entry_gallery_id: null,
      entry_gallery_name: null,
    });

    vi.mocked(projectService.getProjects)
      .mockResolvedValueOnce({
        projects: [lastPageProject],
        total: 37,
        page: 3,
        size: 18,
      })
      .mockResolvedValueOnce({
        projects: mockProjects,
        total: 36,
        page: 2,
        size: 18,
      });

    render(<DashboardPageWrapper initialPath="/dashboard?page=3" />);

    await screen.findByText('Last Project');
    fireEvent.click(screen.getByLabelText('Project actions for Last Project'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: /delete project/i })).getByRole('button', {
        name: 'Delete',
      }),
    );

    await waitFor(() => {
      expect(projectService.deleteProject).toHaveBeenCalledWith('project-37');
    });
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/dashboard?page=2');
    });
    await waitFor(() => {
      expect(projectService.getProjects).toHaveBeenLastCalledWith(2, 18, {
        search: undefined,
        sort_by: 'manual_order',
        order: 'asc',
      });
    });
    expect(
      screen.queryByRole('heading', { level: 2, name: 'No projects yet' }),
    ).not.toBeInTheDocument();
  });

  it('shows the approved empty state copy and dedicated CTA', async () => {
    const { projectService } = await import('../../services/projectService');
    vi.mocked(projectService.getProjects).mockResolvedValue({
      projects: [],
      total: 0,
      page: 1,
      size: 18,
    });

    render(<DashboardPageWrapper />);

    const emptyHeading = await screen.findByRole('heading', {
      level: 2,
      name: 'Create your first project',
    });
    const emptyState = emptyHeading.closest('div');

    expect(
      screen.getByText(
        'Projects group related galleries and share-link deliveries for one client.',
      ),
    ).toBeInTheDocument();

    expect(
      within(emptyState as HTMLElement).getByRole('button', { name: 'New project' }),
    ).toBeInTheDocument();
  });
});
