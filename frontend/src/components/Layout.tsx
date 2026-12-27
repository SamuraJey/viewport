import type { ReactNode } from 'react';
import { AnimatePresence } from 'framer-motion';
import { Camera, ChevronDown, Home, LogOut, Search, Settings, Share2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

import { getAvatarInitials, stringToHue } from '../lib/avatar';
import { isDemoModeEnabled } from '../lib/demoMode';
import { isMacPlatform } from '../lib/platform';
import { NetworkStatus } from './ErrorDisplay';
import { AppPopover } from './ui/AppPopover';
import { ReadabilitySettingsButton } from './ReadabilitySettingsButton';
import { SkipToContentLink } from './a11y/SkipToContentLink';
import { WorkspaceSidebar } from './WorkspaceSidebar';
import { ProfileModal } from './ProfileModal';
import { ThemeSwitch } from './ThemeSwitch';
import { LanguageSelect } from './LanguageSelect';
import { useAuthStore } from '../stores/authStore';
import { t, useLocale } from '../i18n';

interface LayoutProps {
  children: ReactNode;
  onOpenCommandPalette?: () => void;
}

export const Layout = ({ children, onOpenCommandPalette }: LayoutProps) => {
  useLocale();
  const { user, logout } = useAuthStore();
  const navigate = useNavigate();
  const location = useLocation();
  const [isProfileOpen, setProfileOpen] = useState(false);
  const userMenuButtonRef = useRef<HTMLButtonElement>(null);
  const demoModeEnabled = isDemoModeEnabled();

  const closeProfile = () => setProfileOpen(false);

  const initials = useMemo(
    () => getAvatarInitials(user?.display_name, user?.email),
    [user?.display_name, user?.email],
  );
  const avatarHue = useMemo(
    () => stringToHue(user?.email || user?.display_name || 'user'),
    [user?.email, user?.display_name],
  );
  const navButtonBase =
    'inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold uppercase tracking-wide transition-all duration-200 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent/70 focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:focus-visible:ring-offset-surface-dark';
  const navButtonInactive =
    'border-border/40 bg-surface-1 text-text hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface-2 dark:border-border/60 dark:bg-surface-dark-1 dark:hover:bg-surface-dark-2';
  const navButtonActive =
    'border-accent/45 bg-accent/10 text-text shadow-sm dark:border-accent/55 dark:bg-accent/15';
  const isDashboardActive =
    location.pathname === '/dashboard' || location.pathname.startsWith('/projects/');
  const isShareLinksActive =
    location.pathname === '/share-links' || location.pathname.startsWith('/share-links/');
  const navItems = [
    { to: '/dashboard', label: t('Projects'), icon: Home, active: isDashboardActive },
    { to: '/share-links', label: t('Share Links'), icon: Share2, active: isShareLinksActive },
  ];

  return (
    <div className="owner-workspace min-h-screen bg-surface text-text dark:bg-surface-dark dark:text-accent-foreground">
      <SkipToContentLink />
      <header className="sticky top-0 z-40 border-b border-border/60 bg-surface/95 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 backdrop-blur-xl dark:bg-surface-dark/95 sm:pt-[max(0.625rem,env(safe-area-inset-top))] sm:pb-2.5 lg:h-16">
        <div className="mx-auto flex w-full items-center justify-between gap-2 px-3 sm:gap-3 sm:px-6">
          <Link
            to="/dashboard"
            className="flex shrink-0 items-center gap-2 rounded-xl font-oswald text-lg font-bold uppercase tracking-wide text-text transition-opacity hover:opacity-80 sm:gap-2.5 sm:text-xl sm:tracking-wider dark:text-accent-foreground"
            aria-label={t('Go to home')}
          >
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-accent/10 text-accent sm:h-9 sm:w-9 sm:rounded-2xl">
              <Camera className="h-4 w-4 sm:h-5 sm:w-5" />
            </span>
            <span className="hidden min-[360px]:inline">Viewport</span>
          </Link>

          <nav className="flex shrink-0 items-center gap-1.5 sm:gap-2" aria-label={t('Top navigation')}>
            {demoModeEnabled ? (
              <span className="hidden items-center rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-accent lg:inline-flex">
                {t('Demo')}
              </span>
            ) : null}
            <div className="hidden md:flex lg:hidden items-center gap-1.5">
              {navItems.map(({ to, label, icon: Icon, active }) => (
                <Link
                  key={to}
                  to={to}
                  aria-current={active ? 'page' : undefined}
                  className={`${navButtonBase} ${active ? navButtonActive : navButtonInactive}`}
                >
                  <Icon aria-hidden className="h-3.5 w-3.5" />
                  {label}
                </Link>
              ))}
            </div>

            {/* Divider between nav and utilities */}
            <div
              className="hidden h-6 w-px bg-border/40 dark:bg-border/30 md:block"
              aria-hidden="true"
            />

            {onOpenCommandPalette ? (
              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="hidden min-h-11 min-w-11 items-center justify-center gap-2 rounded-xl border border-border/40 bg-surface-1 px-2 text-xs text-muted transition-colors hover:border-accent/40 hover:text-text focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent/70 focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface md:inline-flex lg:px-3 dark:border-border/60 dark:bg-surface-dark-1 dark:hover:bg-surface-dark-2 dark:focus-visible:ring-offset-surface-dark"
                aria-label={t('Open command palette')}
              >
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">{t('Quick search')}</span>
                <span className="ml-1 hidden items-center gap-0.5 lg:flex">
                  <kbd className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-mono dark:bg-surface-dark-2">
                    {isMacPlatform ? '⌘' : 'Ctrl'}
                  </kbd>
                  <kbd className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-mono dark:bg-surface-dark-2">
                    K
                  </kbd>
                </span>
              </button>
            ) : null}

            <div className="flex items-center gap-1.5">
              <ReadabilitySettingsButton />
              <ThemeSwitch variant="inline" />
              <LanguageSelect />
            </div>

            {user ? (
              <AppPopover
                className="relative"
                buttonRef={userMenuButtonRef}
                buttonAriaLabel={t('User menu')}
                buttonClassName="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-xl border border-border/40 bg-surface-1 px-1.5 text-text shadow-sm transition-all duration-200 hover:border-accent/40 hover:bg-surface-2 hover:-translate-y-0.5 hover:shadow-md dark:border-border/60 dark:bg-surface-dark-1 dark:hover:bg-surface-dark-2 lg:px-2.5"
                buttonContent={(open) => (
                  <>
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white text-xs font-bold select-none"
                      style={{ background: `hsl(${avatarHue} 55% 50%)` }}
                    >
                      {initials}
                    </span>
                    <ChevronDown
                      aria-hidden
                      className={`hidden h-3.5 w-3.5 text-muted lg:block ${open ? 'rotate-180' : ''}`}
                    />
                  </>
                )}
                panelClassName="w-56 overflow-hidden rounded-2xl border border-border/50 bg-surface/98 shadow-xl backdrop-blur-xl dark:border-border/40 dark:bg-surface-dark/98"
                panel={(close) => (
                  <>
                    <div className="border-b border-border/40 px-4 py-3 dark:border-border/30">
                      <p className="truncate text-sm font-semibold text-text dark:text-accent-foreground">
                        {user.display_name || user.email}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted">{user.email}</p>
                    </div>
                    <div className="p-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          close();
                          setProfileOpen(true);
                        }}
                        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium text-text transition-colors hover:bg-surface-1 hover:text-accent dark:text-accent-foreground dark:hover:bg-surface-dark-1"
                      >
                        <Settings className="h-4 w-4 text-muted" />
                        {t('Account settings')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          close();
                          logout();
                          navigate('/auth/login');
                        }}
                        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium text-text transition-colors hover:bg-danger/8 hover:text-danger dark:text-accent-foreground dark:hover:text-danger"
                      >
                        <LogOut className="h-4 w-4 text-muted" />
                        {t('Sign out')}
                      </button>
                    </div>
                  </>
                )}
              />
            ) : null}
          </nav>
        </div>
      </header>
      <WorkspaceSidebar
        user={user}
        pathname={location.pathname}
        onOpenSettings={() => setProfileOpen(true)}
      />
      <div className="min-w-0 lg:pl-60">
        <main
          id="main-content"
          tabIndex={-1}
          className="mx-auto max-w-400 px-4 py-5 pb-[calc(5rem+env(safe-area-inset-bottom))] sm:px-6 sm:pt-8 md:pb-8 xl:px-10 xl:pt-10"
        >
          <NetworkStatus />
          {children}
        </main>
        <nav
          aria-label={t('Primary mobile navigation')}
          className="fixed inset-x-3 bottom-[calc(0.5rem+env(safe-area-inset-bottom))] z-40 rounded-2xl border border-border/60 bg-surface/95 p-1 shadow-lg backdrop-blur-xl dark:border-border/40 dark:bg-surface-dark/95 md:hidden"
        >
          <div className="grid grid-cols-2 gap-1">
            {navItems.map(({ to, label, icon: Icon, active }) => (
              <Link
                key={to}
                to={to}
                aria-current={active ? 'page' : undefined}
                className={`flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-xs font-bold transition-colors duration-150 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent ${
                  active
                    ? 'bg-accent text-accent-foreground shadow-sm active:bg-accent/85'
                    : 'text-muted hover:bg-surface-1 hover:text-text active:bg-surface-2 active:text-text dark:hover:bg-surface-dark-1 dark:active:bg-surface-dark-2'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span className="truncate">{label}</span>
              </Link>
            ))}
          </div>
        </nav>
        <footer className="border-t border-border/50 bg-surface/70 px-4 py-4 pb-[calc(6rem+env(safe-area-inset-bottom))] text-sm text-muted dark:bg-surface-dark/70 md:pb-4">
          <div className="mx-auto flex w-full max-w-7xl justify-end">
            <Link
              to="/accessibility"
              className="font-semibold text-accent hover:underline focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface dark:focus-visible:ring-offset-surface-dark"
            >
              {t('Accessibility')}
            </Link>
          </div>
        </footer>
      </div>
      <AnimatePresence>
        {isProfileOpen && <ProfileModal isOpen={isProfileOpen} onClose={closeProfile} />}
      </AnimatePresence>
    </div>
  );
};
