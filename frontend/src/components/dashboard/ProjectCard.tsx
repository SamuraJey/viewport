import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';

import type { Project } from '../../types';
import { CollectionCard, CollectionCardTitle } from '../../shared/CollectionCard';
import { ProjectCardActions } from './ProjectCardActions';
import { ProjectCardContextMenu } from './ProjectCardContextMenu';
import { ProjectCardHeader } from './ProjectCardHeader';
import { ProjectCardMetrics } from './ProjectCardMetrics';
import { t, useLocale } from '../../i18n';

interface ProjectCardProps {
  project: Project;
  dragHandle?: ReactNode;
  onCopyLink: (project: Project) => void;
  onOpenProject: (project: Project) => void;
  onOpenShare: (project: Project) => void;
  onRename: (project: Project) => void;
  onAddGallery: (project: Project) => void;
  onCreateShareLink: (project: Project) => void;
  onSettings: (project: Project) => void;
  onDelete: (project: Project) => void;
}

const formatRelativeActivity = (value: string, locale: string): string => {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return t('recently');
  const deltaSeconds = Math.round((timestamp - Date.now()) / 1000);
  const ranges: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['week', 604_800],
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  for (const [unit, seconds] of ranges) {
    if (Math.abs(deltaSeconds) >= seconds) {
      return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
        Math.round(deltaSeconds / seconds),
        unit,
      );
    }
  }
  return t('just now');
};

export const ProjectCard = ({
  project,
  dragHandle,
  onCopyLink,
  onOpenProject,
  onOpenShare,
  onRename,
  onAddGallery,
  onCreateShareLink,
  onSettings,
  onDelete,
}: ProjectCardProps) => {
  const locale = useLocale();
  const projectPath = `/projects/${project.id}`;
  const activityLabel = useMemo(
    () => formatRelativeActivity(project.last_activity_at, locale),
    [project.last_activity_at, locale],
  );

  const galleries = project.gallery_count === 1
    ? t('{count} gallery', { count: project.gallery_count })
    : t('{count} galleries', { count: project.gallery_count });
  const articleLabel = t('{name}. {galleries}, {photos}, {links}. Last activity {activity}.', {
    name: project.name,
    galleries,
    photos: t('{count} photos', { count: project.total_photo_count }),
    links: project.active_share_link_count === 1
      ? t('{count} active share link', { count: project.active_share_link_count })
      : t('{count} active share links', { count: project.active_share_link_count }),
    activity: activityLabel,
  });

  return (
    <CollectionCard
      ariaLabel={articleLabel}
      className="@2xl/project:grid @2xl/project:grid-cols-[minmax(0,1.35fr)_minmax(20rem,1fr)] @2xl/project:grid-rows-[1fr_auto]"
      bodyClassName="relative flex min-w-0 flex-1 flex-col justify-center gap-3 p-4 @2xl/project:gap-6 @2xl/project:p-7"
      cover={<ProjectCardHeader project={project} linkTo={projectPath} dragHandle={dragHandle} />}
      body={
        <>
          <div className="flex min-w-0 items-start gap-3 pr-8">
            <Link to={projectPath} className="min-w-0 flex-1 rounded-md focus:outline-none">
              <CollectionCardTitle as="h2" title={project.name} className="@2xl/project:text-3xl @2xl/project:leading-tight @5xl/project:text-4xl">
                {project.name}
              </CollectionCardTitle>
              <p className="mt-1.5 text-sm text-muted">
                {galleries}
                <span aria-hidden="true"> · </span>
                {t('Last activity {activity}', { activity: activityLabel })}
              </p>
            </Link>
          </div>
          <ProjectCardActions
            canOpenShare={Boolean(project.latest_share_link_id)}
            onCopyLink={() => onCopyLink(project)}
            onOpenShare={() => onOpenShare(project)}
            onAddGallery={() => onAddGallery(project)}
          />
          <div className="absolute right-3 top-3">
            <ProjectCardContextMenu
              projectName={project.name}
              canCopyLink={Boolean(project.latest_share_link_id)}
              onCopyLink={() => onCopyLink(project)}
              onOpenProject={() => onOpenProject(project)}
              onRename={() => onRename(project)}
              onAddGallery={() => onAddGallery(project)}
              onCreateShareLink={() => onCreateShareLink(project)}
              onSettings={() => onSettings(project)}
              onDelete={() => onDelete(project)}
            />
          </div>
        </>
      }
      footer={<ProjectCardMetrics project={project} />}
    />
  );
};
