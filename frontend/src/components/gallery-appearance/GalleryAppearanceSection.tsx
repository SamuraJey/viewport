import { toAppearanceDraft } from '../../features/appearance/style';
import type { GalleryDetail } from '../../types/gallery';
import { AppearanceSection, type AppearanceSectionControls } from '../appearance/AppearanceSection';

export interface GalleryAppearanceSectionProps extends AppearanceSectionControls {
  gallery: GalleryDetail;
}

export const GalleryAppearanceSection = ({ gallery, ...controls }: GalleryAppearanceSectionProps) => (
  <AppearanceSection
    {...controls}
    scope="gallery"
    id={gallery.id}
    name={gallery.name}
    initialDraft={toAppearanceDraft(gallery)}
  />
);
