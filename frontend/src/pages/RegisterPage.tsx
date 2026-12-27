import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { authService } from '../services/authService';
import { validateEmail, validatePassword } from '../lib/utils';
import { apiErrorFeedback, localizeError, type ErrorFeedback } from '../lib/errorHandling';
import { UserPlus, Mail, CircleCheck } from 'lucide-react';
import { AuthLayout } from '../components/AuthLayout';
import { AuthCard } from '../components/auth/AuthCard';
import { AuthPasswordField, AuthTextField } from '../components/auth/AuthFields';
import { disableDemoMode } from '../lib/demoMode';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { t, useLocale } from '../i18n';

export const RegisterPage = () => {
  useLocale();
  useDocumentTitle(t('Register · Viewport'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const [success, setSuccess] = useState(false);

  const navigate = useNavigate();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!validateEmail(email)) {
      setError('Please enter a valid email address.');
      return;
    }

    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      setError('Password must be at least 8 characters long');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    if (!inviteCode.trim()) {
      setError('Invite code is required.');
      return;
    }

    // Explicitly leave demo mode when user creates a real account.
    disableDemoMode();
    setIsLoading(true);

    try {
      await authService.register({ email, password, invite_code: inviteCode });
      setSuccess(true);
      setTimeout(() => {
        navigate('/auth/login', {
          state: { message: t('Registration successful! Please sign in.') },
        });
      }, 2000);
    } catch (err: unknown) {
      setError(apiErrorFeedback(err, 'Registration failed. Please try again.'));
    } finally {
      setIsLoading(false);
    }
  };

  const renderForm = () => (
    <AuthCard title={t('Create Account')} subtitle={t('Join Viewport and start sharing your moments.')}>
      <form onSubmit={handleSubmit} className="space-y-6">
        <AuthTextField
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          label={t('Email Address')}
          placeholder={t('Enter your email')}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-label={t('Email address')}
          rightAdornment={<Mail className="h-5 w-5" />}
        />
        <AuthTextField
          id="inviteCode"
          name="inviteCode"
          type="text"
          autoComplete="off"
          required
          label={t('Invite Code')}
          placeholder={t('Enter your invite code')}
          value={inviteCode}
          onChange={(e) => setInviteCode(e.target.value)}
          aria-label={t('Invite code')}
        />
        <AuthPasswordField
          id="password"
          name="password"
          autoComplete="new-password"
          required
          label={t('Password')}
          placeholder={t('Create a password')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-label={t('Password')}
        />
        <div>
          <AuthPasswordField
            id="confirmPassword"
            name="confirmPassword"
            autoComplete="new-password"
            required
            label={t('Confirm Password')}
            placeholder={t('Confirm your password')}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            aria-label={t('Confirm password')}
          />
          <p className="mt-2 text-xs text-muted">{t('Password must be at least 8 characters long.')}</p>
        </div>
        {error && (
          <div
            role="alert"
            className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-center text-sm font-semibold text-danger shadow-xs"
          >
            {localizeError(error)}
          </div>
        )}
        <button
          type="submit"
          disabled={isLoading}
          className="w-full cursor-pointer bg-accent text-accent-foreground font-semibold py-3.5 px-6 rounded-xl shadow-sm hover:shadow-accent/20 hover:-translate-y-0.5 active:translate-y-0 transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:shadow-sm flex items-center justify-center gap-2 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
        >
          {isLoading ? (
            <>
              <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin"></div>
              {t('Creating account...')}
            </>
          ) : (
            <>
              <UserPlus className="h-5 w-5" />
              {t('Create Account')}
            </>
          )}
        </button>
        <div className="relative my-8">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-border/60 dark:border-border/40"></div>
          </div>
          <div className="relative flex justify-center text-sm">
            <span className="px-4 bg-surface text-muted font-medium">{t('Already have an account?')}</span>
          </div>
        </div>
        <div className="text-center">
          <Link
            to="/auth/login"
            className="inline-flex items-center gap-2 rounded-lg p-2 text-sm font-semibold text-text transition-colors duration-200 hover:bg-surface-1/50 hover:text-accent focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent"
          >
            {t('Sign in to your account')}
          </Link>
        </div>
      </form>
    </AuthCard>
  );

  const renderSuccess = () => (
    <div className="relative z-10 flex w-full max-w-md flex-col gap-6 rounded-2xl border border-border/50 bg-surface p-10 text-center shadow-xl backdrop-blur-lg dark:border-white/10 dark:bg-surface-dark-1">
      <div className="w-20 h-20 mx-auto bg-green-50 dark:bg-green-500/10 rounded-full flex items-center justify-center mb-2">
        <CircleCheck className="h-10 w-10 text-green-500" />
      </div>
      <h2 className="text-3xl font-bold tracking-tight text-text">{t('Registration Successful!')}</h2>
      <p className="text-lg text-muted font-medium">{t('Redirecting you to sign in...')}</p>
    </div>
  );

  return (
    <AuthLayout>
      <div className="relative w-full max-w-md">{success ? renderSuccess() : renderForm()}</div>
    </AuthLayout>
  );
};
