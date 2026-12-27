import { useTranslation } from '../../i18n';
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

const STATUS_LABEL = { active: 'Active', inactive: 'Inactive', expired: 'Expired' } as const;

export const ShareLinkStatusBadge = ({ status }: ShareLinkStatusBadgeProps) => {
  const t = useTranslation();
  return (
    <AppBadge tone={STATUS_TONE[status]} variant="subtle" size="xs">
      {t(STATUS_LABEL[status])}
    </AppBadge>
  );
};
