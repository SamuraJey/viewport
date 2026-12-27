import { locale, t } from '../../i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { SharedFolderShare, SharedProjectShare } from '../../types/sharelink';
import type { PublicGalleryAppearance } from '../../types/sharelink';
import { toHeroObjectPosition } from '../../features/public-gallery/galleryAppearance';

const heroDateFormatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });

// Public delivery and the appearance preview return their calendar day as DD.MM.YYYY.
const formatHeroDate = (value: string) => {
  const parts = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  if (!parts) return value;
  const [, day, month, year] = parts;
  return heroDateFormatter.format(new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))));
};

interface PublicGalleryHeroProps {
  title: string;
  date?: string;
  photographer?: string;
  cover?: SharedFolderShare['cover'] | SharedProjectShare['cover'];
  appearance: PublicGalleryAppearance;
}

const titleStyles = {
  empty: {
    base: 'pg-hero__empty-title',
    classes: 'mb-4 text-text',
    medium: 46,
    long: 80,
  },
  centered_title: {
    base: 'pg-hero__centered-title',
    classes: 'text-white drop-shadow-xl',
    medium: 60,
    long: 90,
  },
  text_block: {
    base: 'pg-hero__text-block-title',
    classes: 'text-white drop-shadow-lg',
    medium: 40,
    long: 60,
  },
  minimalist: {
    base: 'pg-hero__minimalist-title',
    classes: 'max-w-2xl text-white drop-shadow-xl',
    medium: 40,
    long: 60,
  },
};

/**
 * Check whether the user prefers reduced motion.
 * Reads once on mount and listens for changes.
 */
const usePrefersReducedMotion = (): boolean => {
  const [prefersReduced, setPrefersReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handler = (event: MediaQueryListEvent) => setPrefersReduced(event.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  return prefersReduced;
};

/**
 * Check whether Save-Data header is present.
 * Reads once on mount and listens for changes.
 */
const useSaveData = (): boolean => {
  const [saveData, setSaveData] = useState(() => {
    if (typeof navigator === 'undefined') return false;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
      .connection;
    return connection?.saveData === true;
  });

  useEffect(() => {
    if (typeof navigator === 'undefined') return;
    const connection = (
      navigator as Navigator & {
        connection?: {
          saveData?: boolean;
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      }
    ).connection;
    if (!connection || typeof connection.addEventListener !== 'function') return;
    const handler = () => setSaveData(Boolean(connection.saveData));
    connection.addEventListener('change', handler);
    return () => {
      if (typeof connection.removeEventListener !== 'function') return;
      connection.removeEventListener('change', handler);
    };
  }, []);

  return saveData;
};

export const PublicGalleryHero = ({
  title,
  date,
  photographer,
  cover,
  appearance,
}: PublicGalleryHeroProps) => {
  const [isHeroFullLoaded, setIsHeroFullLoaded] = useState(false);
  const [videoAutoplayFailed, setVideoAutoplayFailed] = useState(false);
  const heroImgRef = useRef<HTMLImageElement>(null);
  const heroVideoRef = useRef<HTMLVideoElement>(null);
  const heroContainerRef = useRef<HTMLDivElement>(null);
  const heroUrl = cover?.full_url;
  const galleryTitle = title || t('Shared Gallery');
  const displayOption = appearance.cover_display_option ?? 'centered_title';
  const prefersReducedMotion = usePrefersReducedMotion();
  const saveData = useSaveData();

  const isVideo = cover?.media_type === 'video' && Boolean(cover?.playback_url);
  const shouldAutoplayVideo = isVideo && !prefersReducedMotion && !saveData && !videoAutoplayFailed;

  // Reset per-cover state during render when the cover identity changes, so a
  // failed autoplay or stale load state never carries over between covers.
  const [lastCoverKey, setLastCoverKey] = useState('');
  const coverKey = `${cover?.playback_url ?? ''}|${heroUrl ?? ''}|${isVideo}`;
  if (lastCoverKey !== coverKey) {
    setLastCoverKey(coverKey);
    setVideoAutoplayFailed(false);
    setIsHeroFullLoaded(false);
  }

  // For image covers: preload and track load state. Cached images resolve in
  // a microtask; freshly loaded ones via the load event.
  useEffect(() => {
    if (!heroUrl || isVideo) return;

    const preload = new Image();
    preload.src = heroUrl;

    if (preload.complete && preload.naturalWidth > 0) {
      queueMicrotask(() => setIsHeroFullLoaded(true));
      return;
    }

    const handlePreload = () => {
      setIsHeroFullLoaded(true);
    };

    preload.addEventListener('load', handlePreload, { once: true });

    return () => {
      preload.removeEventListener('load', handlePreload);
    };
  }, [heroUrl, isVideo]);

  // IntersectionObserver: pause video when out of viewport
  useEffect(() => {
    const video = heroVideoRef.current;
    const container = heroContainerRef.current;
    if (!video || !container || !shouldAutoplayVideo) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            video.play().catch(() => {
              // Play may fail if still loading; no need to mark as failed
            });
          } else {
            video.pause();
          }
        }
      },
      { threshold: 0.1 },
    );

    observer.observe(container);
    return () => observer.disconnect();
  }, [shouldAutoplayVideo]);

  // Handle video autoplay error
  const handleVideoError = useCallback(() => {
    setVideoAutoplayFailed(true);
  }, []);

  // For video: poster is loaded (thumbnail shown), then video starts playing on top
  // We use the poster as the base, video fades in on successful play
  const handleVideoLoaded = useCallback(() => {
    setIsHeroFullLoaded(true);
  }, []);

  const { base, classes, medium, long } = titleStyles[cover ? displayOption : 'empty'];
  const size = galleryTitle.length > long ? 'long' : galleryTitle.length > medium ? 'medium' : 'short';
  const heading = (
    <h1 data-title-font={appearance.title_font} className={`${base} ${base}--${size} ${classes}`}>
      {galleryTitle}
    </h1>
  );

  if (!cover) {
    return (
      <div className="pg-hero__empty mb-8 px-6 py-24 text-center">
        {heading}
        {photographer && (
          <p className="text-lg font-medium text-muted sm:text-xl">{t('By {name}', { name: photographer })}</p>
        )}
      </div>
    );
  }

  const objectPosition = toHeroObjectPosition(appearance);

  return (
    <div
      ref={heroContainerRef}
      className="pg-hero relative w-full text-accent-foreground bg-surface-foreground/15 overflow-hidden shadow-md"
    >
      {/* Thumbnail / poster layer — always visible as base */}
      <img
        src={cover.thumbnail_url}
        alt=""
        aria-hidden="true"
        loading="eager"
        fetchPriority="high"
        className="absolute inset-0 w-full h-full object-cover"
        style={{ objectPosition }}
      />

      {isVideo ? (
        <>
          {/* Video layer — fades in when autoplay succeeds */}
          {shouldAutoplayVideo && (
            <video
              ref={heroVideoRef}
              src={cover.playback_url!}
              poster={cover.thumbnail_url}
              autoPlay
              muted
              loop
              playsInline
              preload="metadata"
              aria-hidden="true"
              onCanPlay={handleVideoLoaded}
              onError={handleVideoError}
              className={`absolute inset-0 w-full h-full object-cover motion-safe:transition-opacity motion-safe:duration-700 ${isHeroFullLoaded ? 'opacity-100' : 'opacity-0'}`}
              style={{ objectPosition }}
            />
          )}
        </>
      ) : (
        /* Image layer — progressive full-res load */
        <img
          ref={heroImgRef}
          src={cover.full_url}
          alt=""
          aria-hidden="true"
          loading="eager"
          fetchPriority="high"
          decoding="async"
          onLoad={() => setIsHeroFullLoaded(true)}
          className={`absolute inset-0 w-full h-full object-cover motion-safe:transition-opacity motion-safe:duration-700 ${isHeroFullLoaded ? 'opacity-100' : 'opacity-0'}`}
          style={{ objectPosition }}
        />
      )}

      <div className="pg-hero__overlay bg-linear-to-t from-black/80 via-black/40 to-black/10" />
      <div
        className="pg-hero__content relative z-10 mx-auto flex w-full max-w-5xl flex-col"
        data-title-position={appearance.title_position}
      >
        {displayOption === 'minimalist' ? (
          <>
            {heading}
            <div className="pg-hero__meta-row mt-2 flex max-w-2xl items-center gap-3 font-medium text-white/70 drop-shadow-md">
              {date && <span className="uppercase tracking-wider">{formatHeroDate(date)}</span>}
              {date && photographer && <span aria-hidden="true">·</span>}
              {photographer && <span>{photographer}</span>}
            </div>
          </>
        ) : displayOption === 'text_block' ? (
          <div className="pg-hero__text-block w-full max-w-md rounded-2xl bg-black/60 backdrop-blur-md">
            {date && (
              <p className="pg-hero__date mb-2 font-medium uppercase tracking-wider text-white/70">
                {formatHeroDate(date)}
              </p>
            )}
            {heading}
            {photographer && (
              <p className="pg-hero__photographer mt-3 font-medium text-white/80 drop-shadow-md">
                {t('By {name}', { name: photographer })}
              </p>
            )}
          </div>
        ) : (
          <div className="w-full">
            {date && (
              <p className="pg-hero__date mb-3 font-medium uppercase tracking-wider text-white/80">
                {formatHeroDate(date)}
              </p>
            )}
            {heading}
            <div className="pg-hero__byline mt-4 font-medium text-white/90 drop-shadow-md">
              {photographer && <span>{t('By {name}', { name: photographer })}</span>}
            </div>
          </div>
        )}
      </div>

      {/* Animated scroll button */}
      <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-10">
        <div
          className="motion-safe:opacity-0 motion-safe:animate-fade-in"
          style={{ animationDelay: '0.8s', animationFillMode: 'forwards' }}
        >
          <a
            href="#gallery-content"
            aria-label={t('Scroll to photos')}
            className="flex h-12 w-12 items-center justify-center rounded-full border-2 border-white/50 backdrop-blur-xs motion-safe:transition-all motion-safe:duration-300 motion-safe:hover:scale-110 hover:border-white hover:bg-white/20 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-white"
            onClick={(event) => {
              event.preventDefault();
              const doc = event.currentTarget.ownerDocument;
              const target = doc.getElementById('gallery-content');
              const view = doc.defaultView;
              if (!target || !view) return;

              // scrollIntoView would also scroll the studio around the preview frame.
              target.focus({ preventScroll: true });
              view.scrollTo({
                top: view.scrollY + target.getBoundingClientRect().top,
                behavior: prefersReducedMotion ? 'instant' : 'smooth',
              });
            }}
          >
            <ChevronDown className="h-6 w-6 text-white" />
          </a>
        </div>
      </div>
    </div>
  );
};
