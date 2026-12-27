import { RotateCcw, RotateCw } from 'lucide-react';
import { t } from '../i18n';

interface Props {
  onRotate: (direction: -90 | 90) => void;
  disabled?: boolean;
  className?: string;
  labelSuffix?: string;
  variant?: 'default' | 'card';
}

export function PhotoRotationButtons({
  onRotate,
  disabled,
  className = '',
  labelSuffix = t('photo'),
  variant = 'default',
}: Props) {
  return (
    <>
      {([-90, 90] as const).map((direction) => {
        const label = direction === 90
          ? t('Rotate {label} clockwise 90°', { label: labelSuffix })
          : t('Rotate {label} counterclockwise 90°', { label: labelSuffix });
        const Icon = direction === 90 ? RotateCw : RotateCcw;
        return (
          <button
            key={direction}
            type="button"
            disabled={disabled}
            aria-label={label}
            title={label}
            onClick={(event) => {
              event.stopPropagation();
              onRotate(direction);
            }}
            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center ${variant === 'card' ? 'rounded-2xl @min-[300px]/photo:h-12 @min-[300px]/photo:w-12 @min-[400px]/photo:h-16 @min-[400px]/photo:w-16' : 'rounded-xl'} transition-colors disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${className}`}
          >
            <Icon
              className={
                variant === 'card'
                  ? 'h-5 w-5 @min-[400px]/photo:h-6 @min-[400px]/photo:w-6'
                  : 'h-4 w-4'
              }
            />
          </button>
        );
      })}
    </>
  );
}
