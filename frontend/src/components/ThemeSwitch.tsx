import { useTheme } from '../hooks/useTheme';
import { Sun, Moon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AppSwitch } from './ui/AppSwitch';
import { t } from '../i18n';

type ThemeSwitchVariant = 'floating' | 'inline';

interface ThemeSwitchProps {
  className?: string;
  variant?: ThemeSwitchVariant;
}

export const ThemeSwitch = ({ className = '', variant = 'floating' }: ThemeSwitchProps) => {
  const { theme, setTheme } = useTheme();
  const [isAnimating, setIsAnimating] = useState(false);
  const animationTimeoutRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (animationTimeoutRef.current !== null) {
        window.clearTimeout(animationTimeoutRef.current);
      }
    },
    [],
  );

  const handleToggle = (checked: boolean) => {
    if (isAnimating) return;
    setIsAnimating(true);
    setTheme(checked ? 'dark' : 'light');
    animationTimeoutRef.current = window.setTimeout(() => {
      animationTimeoutRef.current = null;
      setIsAnimating(false);
    }, 400);
  };

  const baseClasses =
    'flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl border border-border/40 dark:border-border/40 transition-all duration-200 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface disabled:opacity-50 disabled:cursor-not-allowed';
  const variantClasses =
    variant === 'floating'
      ? 'fixed top-4 right-4 z-50 bg-surface/80 dark:bg-surface/80 backdrop-blur-md shadow-lg hover:shadow-xl hover:scale-110'
      : 'relative z-auto bg-surface-1 dark:bg-surface-dark-1 shadow-xs hover:shadow-sm hover:-translate-y-0.5';

  return (
    <AppSwitch
      checked={theme === 'dark'}
      onChange={handleToggle}
      disabled={isAnimating}
      className={`${baseClasses} ${variantClasses} ${className}`}
      showThumb={false}
      aria-label={t('Dark mode')}
    >
      <div className={`${isAnimating ? 'animate-spin-once' : ''}`}>
        {theme === 'dark' ? (
          <Sun className="h-5 w-5 text-yellow-500 fill-yellow-500/20" />
        ) : (
          <Moon className="h-5 w-5 text-indigo-600 fill-indigo-600/10" />
        )}
      </div>
    </AppSwitch>
  );
};
