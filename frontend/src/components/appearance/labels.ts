import { t } from '../../i18n';
import type { AppearanceDraft, TitlePosition } from '../../types/appearance';

export const getTitlePositionLabels = (): Record<TitlePosition, string> => ({
  auto: t('Auto'),
  top_left: t('Top left'),
  top_center: t('Top center'),
  top_right: t('Top right'),
  middle_left: t('Middle left'),
  middle_center: t('Middle center'),
  middle_right: t('Middle right'),
  bottom_left: t('Bottom left'),
  bottom_center: t('Bottom center'),
  bottom_right: t('Bottom right'),
});

export const getSchemeLabels = (): Record<AppearanceDraft['public_color_scheme'], string> => ({
  light: t('Light theme'),
  dark: t('Dark theme'),
});

export const getSpacingLabels = (): Record<AppearanceDraft['public_photo_spacing'], string> => ({
  small: t('Small spacing'),
  medium: t('Medium spacing'),
  large: t('Large spacing'),
});
