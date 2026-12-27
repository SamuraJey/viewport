import { Eye, ImageIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Link } from 'react-router';

import type { Project } from '../../types';
import { CollectionCardCover, CollectionShareBadge } from '../../shared/CollectionCard';
import { t } from '../../i18n';

interface ProjectCardHeaderProps {
  dragHandle?: ReactNode;
  project: Project;
  linkTo?: string;
}

export const ProjectCardHeader = ({
  dragHandle,
  project,
  linkTo,
}: ProjectCardHeaderProps) => {
  const coverUrl = project.cover_photo_thumbnail_url;
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);
  const hasCover = !!coverUrl && coverUrl !== failedCoverUrl;
  const previewUrls = project.preview_thumbnail_urls;

  const media = (
    <>
      {hasCover ? (
        <img
          src={coverUrl}
          alt=""
          aria-hidden="true"
          loading="lazy"
          onError={() => setFailedCoverUrl(coverUrl)}
          className="absolute inset-0 h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-500 motion-safe:ease-out motion-safe:group-hover/card:scale-[1.035]"
          style={{
            objectPosition: `${project.cover_focal_x}% ${project.cover_focal_y}%`,
          }}
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-surface-2 pb-4 dark:bg-surface-dark-2">
          <div className="flex flex-col items-center gap-3 text-muted">
            <ImageIcon className="h-9 w-9" aria-hidden="true" />
            <span className="text-sm font-semibold">
              {coverUrl ? t('Project preview unavailable') : t('Add a project cover')}
            </span>
          </div>
        </div>
      )}

      {hasCover ? (
        <div className="absolute inset-0 bg-linear-to-t from-black/45 via-transparent to-black/10" />
      ) : null}

      {hasCover && previewUrls.length > 0 ? (
        <div className="pointer-events-none absolute inset-x-4 bottom-4 @2xl/project:inset-x-6 @2xl/project:bottom-6" aria-hidden="true">
          <div className="flex gap-1.5 @2xl/project:gap-2">
            {previewUrls.map((url, index) => (
              <div
                key={`${url}-${index}`}
                className="aspect-[4/3] w-14 min-w-0 overflow-hidden rounded-lg border-2 border-white/90 bg-surface shadow-md @2xl/project:w-20"
              >
                <img
                  src={url}
                  alt=""
                  aria-hidden="true"
                  loading="lazy"
                  className="h-full w-full object-cover"
                />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );

  const statusBadge =
    project.active_viewers_count > 0 ? (
      <span className="inline-flex items-center gap-2 rounded-full bg-black/75 px-2.5 py-1 text-xs font-bold text-white shadow-sm">
        <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
        {t('{count} watching', { count: project.active_viewers_count })}
      </span>
    ) : project.has_active_share_links ? (
      <CollectionShareBadge
        label={t('Delivery live')}
        icon={<Eye className="h-3.5 w-3.5" aria-hidden="true" />}
      />
    ) : null;

  return (
    <CollectionCardCover
      className="@2xl/project:row-span-2 @2xl/project:h-full @2xl/project:min-h-80 @5xl/project:min-h-96"
      persistentTopRightOverlay={dragHandle}
      topOverlay={statusBadge}
    >
      {linkTo ? (
        <Link
          to={linkTo}
          className="absolute inset-0 block focus:outline-none"
          aria-label={t('Open {name}', { name: project.name })}
        >
          {media}
        </Link>
      ) : (
        media
      )}
    </CollectionCardCover>
  );
};
