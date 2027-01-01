import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios, { AxiosError, type AxiosAdapter } from 'axios';
import { api, publicApi, resolveApiBaseUrl } from '../../lib/api';
import { authService } from '../../services/authService';
import { photoService } from '../../services/photoService';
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

  it.each(['abort', 'deadline'] as const)('ends ZIP preflight at %s without interrupting shared auth refresh', async (stop) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    useAuthStore.setState({ tokens: { access_token: 'expired', refresh_token: 'current-refresh' } });
    const tokens = { access_token: 'fresh', refresh_token: 'new-refresh' };
    const refresh = Promise.withResolvers<{ data: typeof tokens }>();
    const post = vi.spyOn(axios, 'post').mockReturnValueOnce(refresh.promise);
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const originalAdapter = api.defaults.adapter;
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      if (config.headers.Authorization === 'Bearer expired') {
        throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
          status: 401, statusText: 'Unauthorized', headers: {}, data: null, config,
        });
      }
      return { status: config.params?.has('zip_cancel') ? 204 : 200, statusText: 'OK', headers: {}, data: { id: 'owner-id' }, config };
    });
    api.defaults.adapter = adapter;
    const controller = new AbortController();
    const expected = stop === 'abort' ? { name: 'AbortError' }
      : { statusCode: 408, message: 'The ZIP wait timed out. Try downloading again.' };
    try {
      const download = photoService.downloadGalleryZip('gallery-1', { quality: 'original', includeVideos: true }, {
        signal: controller.signal, onWaiting: vi.fn(),
      });
      const settled = vi.fn();
      const stopped = download.catch(settled);
      const other = api.get('/me');
      await vi.advanceTimersByTimeAsync(0);
      expect(post).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(89_999);
      expect(settled).not.toHaveBeenCalled();
      if (stop === 'abort') controller.abort();
      await vi.advanceTimersByTimeAsync(stop === 'abort' ? 0 : 1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(expected));

      refresh.resolve({ data: tokens });
      await expect(other).resolves.toMatchObject({ data: { id: 'owner-id' } });
      await stopped;
      await vi.advanceTimersByTimeAsync(0);
      const zipCalls = adapter.mock.calls.map(([config]) => config).filter(({ url }) => url?.includes('/download/'));
      const [preflight, ...cancellations] = zipCalls;
      expect(cancellations).toHaveLength(2); // Expired credentials, then the shared refresh retry.
      expect(cancellations.map(({ params }) => [params.get('zip_wait_id'), params.get('zip_cancel')])).toEqual([
        [preflight.params.get('zip_wait_id'), 'true'],
        [preflight.params.get('zip_wait_id'), 'true'],
      ]);
      expect(post).toHaveBeenCalledOnce();
      expect(submit).not.toHaveBeenCalled();
    } finally {
      refresh.resolve({ data: tokens });
      await vi.advanceTimersByTimeAsync(0);
      api.defaults.adapter = originalAdapter;
      post.mockRestore();
      submit.mockRestore();
      useAuthStore.getState().logout();
      vi.useRealTimers();
    }
  });

  it('cancels an owner ZIP after the HTTP client loses the first response', async () => {
    const originalAdapter = api.defaults.adapter;
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      if (!config.params.has('zip_cancel')) throw new AxiosError('Network Error', 'ERR_NETWORK', config);
      return { status: 204, statusText: 'No Content', headers: {}, data: undefined, config };
    });
    api.defaults.adapter = adapter;
    try {
      await expect(photoService.downloadGalleryZip('gallery-1', { quality: 'original', includeVideos: true }, {
        signal: new AbortController().signal, onWaiting: vi.fn(),
      })).rejects.toMatchObject({ name: 'NetworkError' });
      expect(adapter).toHaveBeenCalledTimes(2);
      const [[preflight], [cancel]] = adapter.mock.calls;
      expect(cancel.url).toBe(preflight.url);
      expect(cancel.params.get('zip_wait_id')).toBe(preflight.params.get('zip_wait_id'));
      expect(cancel.params.get('zip_cancel')).toBe('true');
    } finally {
      api.defaults.adapter = originalAdapter;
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
