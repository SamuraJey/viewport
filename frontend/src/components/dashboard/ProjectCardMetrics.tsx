import type { Project } from '../../types';
import { formatFileSize } from '../../lib/utils';
import { CollectionCardMetrics } from '../../shared/CollectionCard';
import { t } from '../../i18n';

interface ProjectCardMetricsProps {
  project: Project;
}

export const ProjectCardMetrics = ({ project }: ProjectCardMetricsProps) => (
  <CollectionCardMetrics
    items={[
      {
        label: t('Photos'),
        value: new Intl.NumberFormat().format(project.total_photo_count),
      },
      {
        label: t('Storage'),
        value: formatFileSize(project.total_size_bytes),
      },
      {
        emphasized: project.active_share_link_count > 0,
        label: t('Links'),
        value: new Intl.NumberFormat().format(project.active_share_link_count),
      },
    ]}
  />
);
