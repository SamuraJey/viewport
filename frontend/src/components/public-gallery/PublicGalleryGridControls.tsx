import { t, useLocale } from '../../i18n';
import { Maximize2, Minimize2 } from 'lucide-react';
import type { PublicGridDensity, PublicGridLayout } from '../../features/public-gallery/publicPhotoGridLayout';

interface PublicGalleryGridControlsProps {
  gridLayout: PublicGridLayout;
  gridDensity: PublicGridDensity;
  onLayoutChange: (mode: PublicGridLayout) => void;
  onDensityChange: (mode: PublicGridDensity) => void;
}

const inactiveLabelClass = 'text-text/80';
const mobileControlLabelClass = 'text-[11px] font-bold uppercase tracking-[0.18em] text-muted';

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: 'maximize' | 'minimize';
}

interface SegmentedControlProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  activeLayoutId: string;
  size: 'desktop' | 'mobile';
}


const SegmentedControl = <T extends string>({
  value,
  options,
  onChange,
  activeLayoutId,
  size,
}: SegmentedControlProps<T>) => {
  const wrapperClass =
    size === 'desktop'
      ? 'rounded-xl bg-surface/70'
      : 'rounded-lg bg-surface/60';

  const buttonClass =
    size === 'desktop'
      ? 'px-4 py-2 text-sm font-medium'
      : 'min-h-11 px-3 py-1.5 text-xs font-medium';

  return (
    <div className={`inline-flex min-w-0 max-w-full border border-border/40 ${wrapperClass}`}>
      {options.map((option, index) => {
        const isActive = value === option.value;

        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            className={`relative flex min-w-0 cursor-pointer items-center justify-center gap-2 first:rounded-s-[inherit] last:rounded-e-[inherit] transition-colors duration-200 hover:bg-surface-2/50 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${buttonClass} ${index > 0 ? 'border-s border-border/50' : ''}`}
            aria-pressed={isActive}
          >
            {isActive && (
              <div
                className="absolute inset-0 rounded-[inherit] bg-accent shadow-sm"
                data-layout-id={activeLayoutId}
              />
            )}
            {option.icon === 'maximize' && (
              <Maximize2
                className={`relative z-10 size-4 shrink-0 ${isActive ? 'text-accent-foreground' : inactiveLabelClass}`}
              />
            )}
            {option.icon === 'minimize' && (
              <Minimize2
                className={`relative z-10 size-4 shrink-0 ${isActive ? 'text-accent-foreground' : inactiveLabelClass}`}
              />
            )}
            <span
              className={`relative z-10 min-w-0 wrap-anywhere ${isActive ? 'font-semibold text-accent-foreground' : inactiveLabelClass}`}
            >
              {option.label}
            </span>
          </button>
        );
      })}
    </div>
  );
};

export const PublicGalleryGridControls = ({
  gridLayout,
  gridDensity,
  onLayoutChange,
  onDensityChange,
}: PublicGalleryGridControlsProps) => {
  useLocale();
  const layoutOptions: SegmentedOption<PublicGridLayout>[] = [
    { value: 'masonry', label: t('Masonry') },
    { value: 'uniform', label: t('Uniform') },
    { value: 'justified', label: t('Justified') },
  ];
  const densityOptions: SegmentedOption<PublicGridDensity>[] = [
    { value: 'large', label: t('Large'), icon: 'maximize' },
    { value: 'compact', label: t('Compact'), icon: 'minimize' },
  ];
  return (
    <>
      <div className="hidden min-w-0 max-w-full flex-wrap items-center gap-x-6 gap-y-3 md:flex" aria-label={t('Grid controls')}>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-2" aria-label={t('Layout controls')}>
          <span className="text-xs font-bold uppercase tracking-wider text-muted">{t('Layout')}</span>
          <SegmentedControl
            value={gridLayout}
            options={layoutOptions}
            onChange={onLayoutChange}
            activeLayoutId="layout-active"
            size="desktop"
          />
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-2" aria-label={t('Grid density controls')}>
          <span className="text-xs font-bold uppercase tracking-wider text-muted">{t('Grid size')}</span>
          <SegmentedControl
            value={gridDensity}
            options={densityOptions}
            onChange={onDensityChange}
            activeLayoutId="density-active"
            size="desktop"
          />
        </div>
      </div>

      <div className="min-w-0 max-w-full space-y-3 md:hidden" aria-label={t('Mobile grid controls')}>
        <p className="text-xs font-medium text-muted">
          {t('Pinch with two fingers to switch grid size.')}
        </p>

        <div className="flex flex-wrap gap-4">
          <div className="flex min-w-0 max-w-full flex-col items-start gap-2">
            <span className={mobileControlLabelClass}>{t('Layout')}</span>
            <SegmentedControl
              value={gridLayout}
              options={layoutOptions}
              onChange={onLayoutChange}
              activeLayoutId="mobile-layout-active"
              size="mobile"
            />
          </div>

          <div className="flex min-w-0 max-w-full flex-col items-start gap-2">
            <span className={mobileControlLabelClass}>{t('Grid size')}</span>
            <SegmentedControl
              value={gridDensity}
              options={densityOptions}
              onChange={onDensityChange}
              activeLayoutId="mobile-density-active"
              size="mobile"
            />
          </div>
        </div>
      </div>
    </>
  );
};
