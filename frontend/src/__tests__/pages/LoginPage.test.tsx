import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { AxiosError } from 'axios';
import { changeLocale, t } from '../../i18n';
import { LoginPage } from '../../pages/LoginPage';
import { authService } from '../../services/authService';

const fillInput = (input: HTMLElement, value: string) => {
  fireEvent.change(input, { target: { value } });
};

// Mock the auth service
const mockLogin = vi.fn();
vi.mock('../../services/authService', () => ({
  authService: {
    login: vi.fn(),
  },
}));

// Mock the auth store
const mockStoreLogin = vi.fn();
vi.mock('../../stores/authStore', () => ({
  useAuthStore: vi.fn(() => ({
    login: mockStoreLogin,
    logout: vi.fn(),
    user: null,
    tokens: null,
    isAuthenticated: false,
  })),
}));

const mockNavigate = vi.fn();

// Mock react-router navigate
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const LoginPageWrapper = ({
  initialRoute = '/auth/login',
  from,
}: {
  initialRoute?: string;
  from?: string;
}) => {
  const state = from ? { from: { pathname: from } } : undefined;
  return (
    <MemoryRouter initialEntries={[{ pathname: initialRoute, state }]}>
      <Routes>
        <Route path="/auth/login" element={<LoginPage />} />
      </Routes>
    </MemoryRouter>
  );
};

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNavigate.mockClear();
    mockLogin.mockClear();
    mockStoreLogin.mockClear();
  });

  it('should render login form correctly', () => {
    render(<LoginPageWrapper />);

    expect(screen.getByText('Welcome back')).toBeInTheDocument();
    expect(screen.getByText('Sign in to your Viewport account')).toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sign in/i })).toBeInTheDocument();
    expect(screen.getByText('Create your account')).toBeInTheDocument();
  });

  it('should handle email input changes', () => {
    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    fillInput(emailInput, 'test@example.com');

    expect(emailInput).toHaveValue('test@example.com');
  });

  it('should handle password input changes', () => {
    render(<LoginPageWrapper />);

    const passwordInput = screen.getByLabelText('Password');
    fillInput(passwordInput, 'password123');

    expect(passwordInput).toHaveValue('password123');
  });

  it('should toggle password visibility', async () => {
    const user = userEvent.setup();
    render(<LoginPageWrapper />);

    const passwordInput = screen.getByLabelText('Password');
    const toggleButton = screen.getByRole('button', { name: 'Show password' }); // Toggle button has no name

    expect(passwordInput).toHaveAttribute('type', 'password');

    await user.click(toggleButton);
    expect(passwordInput).toHaveAttribute('type', 'text');

    await user.click(toggleButton);
    expect(passwordInput).toHaveAttribute('type', 'password');
  });

  it('should validate email format', async () => {
    const user = userEvent.setup();
    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'invalid-email');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    // Should prevent form submission due to validation
    const { authService } = await import('../../services/authService');
    expect(authService.login).not.toHaveBeenCalled();
  });

  it('should reject numeric top-level-domain email before submit', async () => {
    const user = userEvent.setup();
    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'fgg@fd.5');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    await waitFor(() => {
      expect(screen.getByText('Please enter a valid email address')).toBeInTheDocument();
    });

    const { authService } = await import('../../services/authService');
    expect(authService.login).not.toHaveBeenCalled();
  });

  it('should require password', async () => {
    const user = userEvent.setup();
    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    await user.click(submitButton);

    // Should prevent form submission due to validation
    const { authService } = await import('../../services/authService');
    expect(authService.login).not.toHaveBeenCalled();
  });

  it('should handle successful login', async () => {
    const user = userEvent.setup();
    const mockLoginResponse = {
      id: '123',
      email: 'test@example.com',
      display_name: null,
      storage_used: 0,
      storage_quota: 1073741824,
      tokens: { access_token: 'token123', refresh_token: 'refresh123', token_type: 'Bearer' },
    };

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockResolvedValue(mockLoginResponse);

    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    await waitFor(() => {
      expect(authService.login).toHaveBeenCalledWith({
        email: 'test@example.com',
        password: 'password123',
      });
    });

    expect(mockStoreLogin).toHaveBeenCalledWith(
      expect.objectContaining({ id: '123', email: 'test@example.com' }),
      { access_token: 'token123', refresh_token: 'refresh123', token_type: 'Bearer' },
    );

    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true });
  });

  it('should redirect to original location after login', async () => {
    const user = userEvent.setup();
    const mockLoginResponse = {
      id: '123',
      email: 'test@example.com',
      display_name: null,
      storage_used: 0,
      storage_quota: 1073741824,
      tokens: { access_token: 'token123', refresh_token: 'refresh123', token_type: 'Bearer' },
    };

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockResolvedValue(mockLoginResponse);

    render(<LoginPageWrapper from="/galleries" />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/galleries', { replace: true });
    });
  });

  it('should handle login error', async () => {
    const user = userEvent.setup();
    const mockError = new AxiosError(
      'Request failed with status code 401',
      undefined,
      undefined,
      undefined,
      {
        status: 401,
        data: {
          detail: 'Invalid credentials',
        },
        statusText: 'Unauthorized',
        headers: {},
        config: {},
      } as any,
    );

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockRejectedValue(mockError);

    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'wrongpassword');
    await user.click(submitButton);

    await waitFor(() => {
      expect(screen.getByText('Invalid credentials')).toBeInTheDocument();
    });

    expect(mockStoreLogin).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('should render validation message when backend returns structured detail list', async () => {
    const user = userEvent.setup();
    const mockError = new AxiosError(
      'Request failed with status code 422',
      undefined,
      undefined,
      undefined,
      {
        status: 422,
        data: {
          detail: [
            {
              type: 'value_error',
              loc: ['body', 'email'],
              msg: 'value is not a valid email address',
            },
          ],
        },
        statusText: 'Unprocessable Entity',
        headers: {},
        config: {},
      } as any,
    );

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockRejectedValue(mockError);

    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    await waitFor(() => {
      expect(screen.getByText('value is not a valid email address')).toBeInTheDocument();
    });
  });

  it('should handle generic login error', async () => {
    const user = userEvent.setup();

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockRejectedValue(new Error('Network error'));

    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });
  it('updates a retained unknown API error when the locale changes without clearing the form', async () => {
    await changeLocale('en-US');
    const user = userEvent.setup();
    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockRejectedValue(new Error('backend-only diagnostic'));

    render(<LoginPageWrapper />);
    const emailInput = screen.getByLabelText('Email address') as HTMLInputElement;
    const passwordInput = screen.getByLabelText('Password') as HTMLInputElement;
    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    try {
      await waitFor(() => {
        expect(screen.getByText('backend-only diagnostic')).toBeInTheDocument();
      });
      await changeLocale('ru-RU');
      expect(screen.getByText(t('Login failed. Please try again.'))).toBeInTheDocument();
      expect(emailInput).toHaveValue('test@example.com');
      expect(passwordInput).toHaveValue('password123');
    } finally {
      await changeLocale('en-US');
    }
  });

  it.each([
    [{}, 'Too many authentication attempts. Please wait a moment and try again.', 'Слишком много попыток. Подождите немного и попробуйте снова.'],
    [{ 'retry-after': '3' }, 'Too many attempts. Wait at least 3 seconds before trying again.', 'Слишком много попыток. Подождите хотя бы 3 секунды перед следующей попыткой.'],
  ])('explains the actual authentication rate limit without resubmitting on language change', async (headers, english, russian) => {
    const user = userEvent.setup();
    vi.mocked(authService.login).mockRejectedValueOnce(new AxiosError('Too Many Requests', undefined, undefined, undefined, {
      status: 429, data: { detail: 'Too many authentication attempts' }, headers,
    } as ConstructorParameters<typeof AxiosError>[4]));
    render(<LoginPageWrapper />);
    const emailInput = screen.getByLabelText('Email address');
    fillInput(emailInput, 'owner@example.com');
    fillInput(screen.getByLabelText('Password'), 'wrong-one');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    try {
      expect(await screen.findByRole('alert')).toHaveTextContent(english);
      await act(() => changeLocale('ru-RU'));
      expect(screen.getByRole('alert')).toHaveTextContent(russian);
      expect(emailInput).toHaveValue('owner@example.com');
      expect(authService.login).toHaveBeenCalledOnce();
    } finally {
      await act(() => changeLocale('en-US'));
    }
  });


  it('should show loading state during login', async () => {
    const user = userEvent.setup();

    // Create a promise that we can control
    let resolveLogin: (value: any) => void;
    const loginPromise = new Promise((resolve) => {
      resolveLogin = resolve;
    });

    const { authService } = await import('../../services/authService');
    vi.mocked(authService.login).mockReturnValue(loginPromise as any);

    render(<LoginPageWrapper />);

    const emailInput = screen.getByLabelText('Email address');
    const passwordInput = screen.getByLabelText('Password');
    const submitButton = screen.getByRole('button', { name: /sign in/i });

    fillInput(emailInput, 'test@example.com');
    fillInput(passwordInput, 'password123');
    await user.click(submitButton);

    // Should show loading state
    expect(screen.getByText('Signing in...')).toBeInTheDocument();
    expect(submitButton).toBeDisabled();

    // Resolve the login promise
    resolveLogin!({
      id: '123',
      email: 'test@example.com',
      tokens: { access_token: 'token123', refresh_token: 'refresh123', token_type: 'Bearer' },
    });

    await waitFor(() => {
      expect(screen.queryByText('Signing in...')).not.toBeInTheDocument();
    });
  });

  it('should have link to register page', () => {
    render(<LoginPageWrapper />);

    const registerLink = screen.getByText('Create your account');
    expect(registerLink.closest('a')).toHaveAttribute('href', '/auth/register');
  });
});
