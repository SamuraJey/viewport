import type { CoverDisplayOption, PhotoSpacing, PublicColorScheme } from './gallery';
import type { PublicPhoto, PublicProjectGallery } from './sharelink';

export type TitleFont = 'pt_sans' | 'pt_serif' | 'oswald';
export type TitlePosition =
  'auto' | `${'top' | 'middle' | 'bottom'}_${'left' | 'center' | 'right'}`;
export interface AppearanceStyle {
  cover_display_option: CoverDisplayOption;
  public_photo_spacing: PhotoSpacing;
  public_color_scheme: PublicColorScheme;
  title_font: TitleFont;
  title_position: TitlePosition;
}
export interface AppearanceDraft extends AppearanceStyle {
  cover_photo_id: string | null;
  cover_focal_x: number;
  cover_focal_y: number;
}

export type AppearanceScope = 'gallery' | 'project';
export type MediaCover = PublicPhoto;
export interface PreviewOptions {
  gallery_id?: string;
  offset?: number;
}
export interface AppearancePreview {
  title: string;
  date: string;
  photographer: string;
  cover: MediaCover | null;
  automatic_cover: MediaCover | null;
  galleries: Pick<PublicProjectGallery, 'gallery_id' | 'gallery_name' | 'photo_count'>[];
  active_gallery_id: string | null;
  photos: PublicPhoto[];
  total_photos: number;
}

export interface AppearanceApplyConfirmation {
  style: AppearanceStyle;
  gallery_ids: string[];
}

export interface AppearanceTemplate {
  id: string;
  name: string;
  style: AppearanceStyle;
}
