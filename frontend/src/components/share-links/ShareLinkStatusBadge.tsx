import { t } from '../../i18n';
import { AppBadge } from '../ui/AppBadge';
import type { ShareLinkComputedStatus } from './shareLinkStatus';

interface ShareLinkStatusBadgeProps {
  status: ShareLinkComputedStatus;
}

const STATUS_TONE: Record<ShareLinkComputedStatus, 'success' | 'danger' | 'accent'> = {
  active: 'success',
  inactive: 'danger',
  expired: 'accent',
};

const STATUS_LABEL: Record<ShareLinkComputedStatus, string> = {
  active: t('Active'),
  inactive: t('Inactive'),
  expired: t('Expired'),
};

export const ShareLinkStatusBadge = ({ status }: ShareLinkStatusBadgeProps) => (
  <AppBadge tone={STATUS_TONE[status]} variant="subtle" size="xs">
    {STATUS_LABEL[status]}
  </AppBadge>
);
