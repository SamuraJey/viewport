import { AxiosError, AxiosHeaders } from 'axios';
import { t, translateKnownMessage } from '../i18n';

export interface ApiErrorData {
  detail?: unknown;
  message?: string;
  errors?: Record<string, string[]>;
}

const normalizeApiErrorMessage = (data?: ApiErrorData): string | null => {
  if (!data) return null;

  if (typeof data.detail === 'string' && data.detail.trim()) {
    return data.detail;
  }

  if (Array.isArray(data.detail)) {
    for (const item of data.detail) {
      if (typeof item === 'string' && item.trim()) {
        return item;
      }

      if (
        item &&
        typeof item === 'object' &&
        'msg' in item &&
        typeof (item as { msg?: unknown }).msg === 'string'
      ) {
        return (item as { msg: string }).msg;
      }
    }
  }

  if (
    data.detail &&
    typeof data.detail === 'object' &&
    'msg' in data.detail &&
    typeof (data.detail as { msg?: unknown }).msg === 'string'
  ) {
    return (data.detail as { msg: string }).msg;
  }

  if (typeof data.message === 'string' && data.message.trim()) {
    return data.message;
  }

  if (data.errors && typeof data.errors === 'object') {
    for (const messages of Object.values(data.errors)) {
      if (Array.isArray(messages)) {
        const firstMessage = messages.find((msg) => typeof msg === 'string' && msg.trim());
        if (firstMessage) return firstMessage;
      }
    }
  }

  return null;
};

export const parseRetryAfter = (value: unknown): number | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value).trim();
  const seconds = /^\d+$/.test(text)
    ? Number(text)
    : /^[a-z]{3},\s/i.test(text) ? Math.ceil((Date.parse(text) - Date.now()) / 1000) : NaN;
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
};

export class ApiError extends Error {
  public statusCode: number;
  public data?: ApiErrorData;
  readonly retryAfterSeconds?: number;
  // Undefined for local errors; null for HTTP errors with no server-provided message.
  readonly responseMessage?: string | null;

  constructor(
    statusCode: number,
    message: string,
    data?: ApiErrorData,
    retryAfterSeconds?: number,
    responseMessage?: string | null,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.data = data;
    this.retryAfterSeconds = retryAfterSeconds;
    this.responseMessage = responseMessage;
    this.name = 'ApiError';
  }

  static fromAxiosError(error: AxiosError<ApiErrorData>): ApiError {
    const statusCode = error.response?.status || 500;
    const data = error.response?.data;
    const responseMessage = normalizeApiErrorMessage(data);
    const message = responseMessage || error.message || 'An error occurred';

    const headers = error.response?.headers;
    const retryAfter = statusCode === 429 || statusCode === 503
      ? parseRetryAfter(headers instanceof AxiosHeaders ? headers.get('Retry-After') : headers?.['retry-after'] ?? headers?.['Retry-After'])
      : undefined;
    return new ApiError(
      statusCode,
      message,
      data,
      retryAfter,
      responseMessage,
    );
  }
}

// Distinct error class for network/offline situations. Treated as statusCode 0 by handlers.
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

export const handleApiError = (error: unknown): ApiError => {
  if (error instanceof ApiError) {
    return error;
  }

  // NetworkError -> map to statusCode 0 (offline/transient network issue)
  if (error instanceof NetworkError) {
    return new ApiError(0, error.message);
  }

  // Axios network errors (no response + ERR_NETWORK) should also map to statusCode 0
  if (error instanceof AxiosError) {
    if (!error.response && error.code === 'ERR_NETWORK') {
      return new ApiError(0, error.message || 'Network error');
    }

    return ApiError.fromAxiosError(error);
  }

  if (error instanceof Error) {
    return new ApiError(500, error.message);
  }

  return new ApiError(500, 'An unexpected error occurred');
};

type ErrorMessageKey = Parameters<typeof translateKnownMessage>[1];
export type ErrorFeedback = ErrorMessageKey | { error: ApiError; fallback: ErrorMessageKey };

export const apiErrorFeedback = (error: unknown, fallback: ErrorMessageKey): ErrorFeedback => ({
  error: handleApiError(error), fallback,
});

const localizeRateLimit = (error: ApiError): string => {
  if (error.retryAfterSeconds !== undefined) {
    return error.retryAfterSeconds === 1
      ? t('Too many attempts. Wait at least {count} second before trying again.', { count: error.retryAfterSeconds })
      : t('Too many attempts. Wait at least {count} seconds before trying again.', { count: error.retryAfterSeconds });
  }
  return error.message === 'Too many authentication attempts'
    ? t('Too many authentication attempts. Please wait a moment and try again.')
    : t('Too many requests. Please wait a moment and try again.');
};

export const localizeApiError = (error: ApiError, fallback: ErrorMessageKey): string =>
  error.statusCode === 429 ? localizeRateLimit(error) : translateKnownMessage(error.message, fallback);

export const localizeError = (feedback: ErrorFeedback | null): string => {
  if (!feedback) return '';
  return typeof feedback === 'string' ? t(feedback) : localizeApiError(feedback.error, feedback.fallback);
};

export const getErrorMessage = (error: unknown): string => {
  return handleApiError(error).message;
};

// Error message formatting for user display
export const formatErrorMessage = (error: unknown): string => {
  const apiError = handleApiError(error);

  switch (apiError.statusCode) {
    case 400:
      return t('Invalid request. Please check your input and try again.');
    case 401:
      return t('Authentication required. Please sign in to continue.');
    case 403:
      return t("You don't have permission to perform this action.");
    case 404:
      return t('The requested resource was not found.');
    case 408:
      return t('Request timeout. Please check your connection and try again.');
    case 429:
      return localizeRateLimit(apiError);
    case 500:
      return t('Server error. Please try again later.');
    case 502:
      return t('Bad gateway. The server is temporarily unavailable.');
    case 503:
      return t("Service unavailable. We're working to restore service.");
    case 504:
      return t('Gateway timeout. The server is taking too long to respond.');
    default:
      return apiError.message
        ? translateKnownMessage(apiError.message, 'An unexpected error occurred.')
        : t('An unexpected error occurred.');
  }
};

// Helper to determine if error should show error page vs inline error
export const shouldShowErrorPage = (error: unknown): boolean => {
  const apiError = handleApiError(error);

  // Show error page for these status codes
  const errorPageCodes = [403, 404, 500, 502, 503, 504];
  return errorPageCodes.includes(apiError.statusCode);
};
