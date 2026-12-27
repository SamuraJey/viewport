import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router';
import { Layout } from '../../components/Layout';
import { changeLocale } from '../../i18n';
import { useAuthStore } from '../../stores/authStore';

// Mock the auth store
vi.mock('../../stores/authStore');

// Mock useNavigate
const mockNavigate = vi.fn();
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const renderWithRouter = (component: React.ReactElement) => {
  return render(<BrowserRouter>{component}</BrowserRouter>);
};

describe('Layout', () => {
  const mockLogout = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockNavigate.mockClear();
  });

  it('should render children content', () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Test content</div>
      </Layout>,
    );

    expect(screen.getByText('Test content')).toBeInTheDocument();
  });

  it('should display brand logo and name', () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    expect(screen.getByText('Viewport')).toBeInTheDocument();
    // The Camera icon should be rendered
    expect(screen.getByText('Viewport').closest('a')).toHaveAttribute('href', '/dashboard');
  });

  it('switches language from the signed-in header without leaving the page', async () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: {
        id: '123',
        email: 'test@example.com',
        display_name: 'Demo User',
        storage_used: 0,
        storage_quota: 1000,
      },
      tokens: null,
      isAuthenticated: true,
      login: vi.fn(),
      logout: mockLogout,
      setUser: vi.fn(),
      updateTokens: vi.fn(),
    });
    renderWithRouter(<Layout><div>Page content</div></Layout>);
    const user = userEvent.setup();
    const header = within(screen.getByRole('banner'));
    const content = screen.getByText('Page content');
    const trigger = header.getByRole('button', { name: 'Language: ENG' });
    const triggerRect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 88, 44));

    try {
      await user.click(trigger);
      await user.click(screen.getByRole('button', { name: 'Русский' }));
      expect(await header.findByRole('button', { name: 'Язык: RU' })).toHaveFocus();
      expect(header.getByRole('switch', { name: 'Тёмная тема' })).toBeInTheDocument();
      expect(screen.getByText('Page content')).toBe(content);
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      triggerRect.mockRestore();
      await act(() => changeLocale('en-US'));
    }
  });

  it('should show user email when logged in', () => {
    const mockUser = {
      id: '123',
      email: 'test@example.com',
    };

    vi.mocked(useAuthStore).mockReturnValue({
      user: mockUser,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    // Open the user menu dropdown
    const menuButton = screen.getByRole('button', { name: 'User menu' });
    fireEvent.click(menuButton);

    expect(screen.getAllByText('test@example.com').length).toBeGreaterThan(0);
  });

  it('should show sign out button when logged in', () => {
    const mockUser = {
      id: '123',
      email: 'test@example.com',
    };

    vi.mocked(useAuthStore).mockReturnValue({
      user: mockUser,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    // Open the user menu dropdown
    const menuButton = screen.getByRole('button', { name: 'User menu' });
    fireEvent.click(menuButton);

    expect(screen.getByText('Sign out')).toBeInTheDocument();
  });

  it('should not show user info when not logged in', () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    expect(screen.queryByRole('button', { name: 'User menu' })).not.toBeInTheDocument();
  });

  it('should handle logout when sign out button is clicked', () => {
    const mockUser = {
      id: '123',
      email: 'test@example.com',
    };

    vi.mocked(useAuthStore).mockReturnValue({
      user: mockUser,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    // Open the user menu dropdown
    const menuButton = screen.getByRole('button', { name: 'User menu' });
    fireEvent.click(menuButton);

    const signOutButton = screen.getByText('Sign out');
    fireEvent.click(signOutButton);

    expect(mockLogout).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/auth/login');
  });

  it('should have correct layout structure', () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div data-testid="content">Content</div>
      </Layout>,
    );

    // Should have header
    expect(screen.getByRole('banner')).toBeInTheDocument();

    // Should have main content area
    expect(screen.getByTestId('content')).toBeInTheDocument();
  });

  it('keeps accessibility out of navigation and exposes it only as a footer link', () => {
    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    expect(
      within(screen.getByRole('navigation', { name: /top navigation/i })).queryByRole('link', {
        name: /accessibility/i,
      }),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: /primary mobile navigation/i })).queryByRole(
        'link',
        {
          name: /accessibility/i,
        },
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('contentinfo')).toContainElement(
      screen.getByRole('link', { name: /accessibility/i }),
    );
  });

  it('moves focus to main content when skip link is activated', async () => {
    const user = userEvent.setup();

    vi.mocked(useAuthStore).mockReturnValue({
      user: null,
      logout: mockLogout,
    } as any);

    renderWithRouter(
      <Layout>
        <div>Content</div>
      </Layout>,
    );

    await user.tab();
    const skipLink = screen.getByRole('link', { name: /skip to main content/i });
    expect(skipLink).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(screen.getByRole('main')).toHaveFocus();
  });
});
