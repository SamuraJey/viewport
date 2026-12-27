import { useState, useCallback } from 'react';
import { useNavigate } from 'react-router';
import { useLocale } from '../i18n';
import { handleApiError, shouldShowErrorPage, formatErrorMessage, type ApiError } from '../lib/errorHandling';

interface UseErrorHandlerResult {
  error: string | null;
  clearError: () => void;
  handleError: (error: unknown, options?: { redirect?: boolean }) => void;
  isLoading: boolean;
  setLoading: (loading: boolean) => void;
}

export const useErrorHandler = (): UseErrorHandlerResult => {
  useLocale();
  const [error, setError] = useState<ApiError | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const navigate = useNavigate();

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const handleError = useCallback(
    (error: unknown, options: { redirect?: boolean } = {}) => {
      console.error('Error handled:', error);

      const apiError = handleApiError(error);

      // For certain errors, redirect to error page
      if (options.redirect !== false && shouldShowErrorPage(apiError)) {
        navigate(`/error/${apiError.statusCode}`, { replace: true });
        return;
      }

      setError(apiError);
    },
    [navigate],
  );

  const setLoading = useCallback(
    (loading: boolean) => {
      setIsLoading(loading);
      if (loading) {
        clearError(); // Clear errors when starting new operation
      }
    },
    [clearError],
  );

  return {
    error: error ? formatErrorMessage(error) : null,
    clearError,
    handleError,
    isLoading,
    setLoading,
  };
};
