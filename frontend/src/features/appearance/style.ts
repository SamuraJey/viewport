import type { AppearanceDraft, AppearanceStyle, AppearanceTemplate } from '../../types/appearance';
import type { Gallery } from '../../types/gallery';
import type { Project } from '../../types/project';
import { t } from '../../i18n';

export const pickAppearanceStyle = (draft: AppearanceDraft): AppearanceStyle => ({
  cover_display_option: draft.cover_display_option,
  public_photo_spacing: draft.public_photo_spacing,
  public_color_scheme: draft.public_color_scheme,
  title_font: draft.title_font,
  title_position: draft.title_position,
});

export const toAppearanceDraft = (entity: Gallery | Project): AppearanceDraft => ({
  cover_photo_id: entity.cover_photo_id ?? null,
  cover_focal_x: entity.cover_focal_x ?? 50,
  cover_focal_y: entity.cover_focal_y ?? 50,
  cover_display_option: entity.cover_display_option ?? 'centered_title',
  public_photo_spacing: entity.public_photo_spacing ?? 'medium',
  public_color_scheme: entity.public_color_scheme ?? 'light',
  title_font: entity.title_font ?? 'pt_sans',
  title_position: entity.title_position ?? 'auto',
});

export const APPEARANCE_PRESETS = [
  { id: 'default', get name() { return t('Default'); }, style: { cover_display_option: 'centered_title', title_font: 'pt_sans', title_position: 'auto', public_color_scheme: 'light', public_photo_spacing: 'medium' } },
  { id: 'classic', get name() { return t('Classic'); }, style: { cover_display_option: 'centered_title', title_font: 'pt_sans', title_position: 'middle_center', public_color_scheme: 'light', public_photo_spacing: 'medium' } },
  { id: 'editorial', get name() { return t('Editorial'); }, style: { cover_display_option: 'minimalist', title_font: 'pt_serif', title_position: 'bottom_left', public_color_scheme: 'light', public_photo_spacing: 'large' } },
  { id: 'cinema', get name() { return t('Cinema'); }, style: { cover_display_option: 'text_block', title_font: 'oswald', title_position: 'bottom_left', public_color_scheme: 'dark', public_photo_spacing: 'small' } },
  { id: 'minimal', get name() { return t('Minimal'); }, style: { cover_display_option: 'minimalist', title_font: 'pt_sans', title_position: 'top_left', public_color_scheme: 'light', public_photo_spacing: 'small' } },
] satisfies Pick<AppearanceTemplate, 'id' | 'name' | 'style'>[];

export const sameStyle = (a: AppearanceStyle, b: AppearanceStyle) =>
  a.cover_display_option === b.cover_display_option &&
  a.public_color_scheme === b.public_color_scheme &&
  a.public_photo_spacing === b.public_photo_spacing &&
  a.title_font === b.title_font &&
  a.title_position === b.title_position;

export const getStyleName = (style: AppearanceStyle) =>
  APPEARANCE_PRESETS.find(preset => sameStyle(style, preset.style))?.name ?? t('Custom');

export function changedAppearance(baseline: AppearanceDraft, draft: AppearanceDraft): Partial<AppearanceDraft> {
  const patch: Partial<AppearanceDraft> = {};
  function copyIfChanged<K extends keyof AppearanceDraft>(key: K) {
    if (baseline[key] !== draft[key]) patch[key] = draft[key];
  }
  (Object.keys(draft) as (keyof AppearanceDraft)[]).forEach(copyIfChanged);
  return patch;
}
