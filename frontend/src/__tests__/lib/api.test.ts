import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios, { AxiosError, type AxiosAdapter } from 'axios';
import { api, publicApi, resolveApiBaseUrl } from '../../lib/api';
import { authService } from '../../services/authService';
import { useAuthStore } from '../../stores/authStore';

const mockEnv = {
  VITE_API_URL: '',
  DEV: true,
  PROD: false,
};

describe('api', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset env vars
    mockEnv.VITE_API_URL = '';
    mockEnv.DEV = true;
    mockEnv.PROD = false;
  });

  it('preserves an invalid-login response without refreshing or clearing a session', async () => {
    const tokens = { access_token: 'current-access', refresh_token: 'current-refresh' };
    useAuthStore.setState({ tokens, isAuthenticated: true });
    const post = vi.spyOn(axios, 'post');
    const originalAdapter = api.defaults.adapter;
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      throw new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, undefined, {
        status: 401, statusText: 'Unauthorized', headers: {}, config,
        data: { detail: 'Invalid email or password' },
      });
    });
    api.defaults.adapter = adapter;
    try {
      await expect(authService.login({ email: 'owner@example.com', password: 'wrong' })).rejects.toMatchObject({
        response: { status: 401, data: { detail: 'Invalid email or password' } },
      });
      expect(adapter).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
      expect(useAuthStore.getState().tokens).toEqual(tokens);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    } finally {
      api.defaults.adapter = originalAdapter;
      post.mockRestore();
      useAuthStore.getState().logout();
    }
  });

  it('still refreshes an expired owner request and retries it with the new access token', async () => {
    useAuthStore.setState({ tokens: { access_token: 'expired', refresh_token: 'current-refresh' } });
    const tokens = { access_token: 'fresh', refresh_token: 'new-refresh' };
    const post = vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: tokens });
    const retryHeaders: string[] = [];
    const adapter: AxiosAdapter = async (config) => {
      retryHeaders.push(String(config.headers.Authorization));
      if (retryHeaders.length === 1) {
        throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
          status: 401, statusText: 'Unauthorized', headers: {}, data: null, config,
        });
      }
      return { status: 200, statusText: 'OK', headers: {}, data: { id: 'owner-id' }, config };
    };
    try {
      await expect(api.get('/me', { adapter })).resolves.toMatchObject({ data: { id: 'owner-id' } });
      expect(post).toHaveBeenCalledExactlyOnceWith(`${api.defaults.baseURL}/auth/refresh`, { refresh_token: 'current-refresh' });
      expect(retryHeaders).toEqual(['Bearer expired', 'Bearer fresh']);
      expect(useAuthStore.getState().tokens).toEqual(tokens);
    } finally {
      post.mockRestore();
      useAuthStore.getState().logout();
    }
  });

  describe('API configuration', () => {
    it('does not set a default Content-Type header on public requests', () => {
      expect(publicApi.defaults.headers.common['Content-Type']).toBeUndefined();
    });

    it('uses proxy API URL when in dev mode and VITE_API_URL is absent', () => {
      expect(resolveApiBaseUrl(mockEnv)).toBe('/api');
    });

    it('throws when production VITE_API_URL is absent', () => {
      mockEnv.DEV = false;
      mockEnv.PROD = true;
      mockEnv.VITE_API_URL = '';

      expect(() => resolveApiBaseUrl(mockEnv)).toThrow('VITE_API_URL is required');
    });

    it('rejects non-HTTPS production API URLs', () => {
      mockEnv.DEV = false;
      mockEnv.PROD = true;
      mockEnv.VITE_API_URL = 'http://api.example.com';

      expect(() => resolveApiBaseUrl(mockEnv)).toThrow('must use HTTPS');
    });

    it('rejects non-HTTPS API URLs in non-dev modes', () => {
      mockEnv.DEV = false;
      mockEnv.PROD = false;
      mockEnv.VITE_API_URL = 'http://api.example.com';

      expect(() => resolveApiBaseUrl(mockEnv)).toThrow('must use HTTPS');
    });

    it('uses HTTPS VITE_API_URL in production', () => {
      mockEnv.DEV = false;
      mockEnv.PROD = true;
      mockEnv.VITE_API_URL = 'https://custom-api.com';

      expect(resolveApiBaseUrl(mockEnv)).toBe('https://custom-api.com');
    });
  });
});
