import { toAppearanceDraft } from '../../features/appearance/style';
import type { ProjectDetail } from '../../types/project';
import { AppearanceSection, type AppearanceSectionControls } from './AppearanceSection';

export interface ProjectAppearanceSectionProps extends AppearanceSectionControls {
  project: ProjectDetail;
}

export const ProjectAppearanceSection = ({ project, ...controls }: ProjectAppearanceSectionProps) => (
  <AppearanceSection
    {...controls}
    scope="project"
    id={project.id}
    name={project.name}
    initialDraft={toAppearanceDraft(project)}
    galleryIds={project.galleries.map(({ id }) => id)}
  />
);
