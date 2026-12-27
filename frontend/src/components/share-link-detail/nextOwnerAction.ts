import { t } from '../../i18n';
export type NextOwnerActionType =
  | 'edit-expiration'
  | 'edit-link'
  | 'review-selections'
  | 'review-exports'
  | 'open-analytics'
  | 'copy-client-link';

export interface NextOwnerAction {
  hint: string;
  label: string;
  action: NextOwnerActionType;
}

export interface NextOwnerActionInput {
  status: 'active' | 'inactive' | 'expired';
  inProgressSessions: number;
  submittedSessions: number;
  totalViews: number;
}

const ACTIONS = {
  editExpiration: {
    hint: t('Extend the expiration date before sending this link again.'),
    label: t('Edit expiration'),
    action: 'edit-expiration',
  },
  editLink: {
    hint: t('Review the link settings before sharing it with clients.'),
    label: t('Edit link'),
    action: 'edit-link',
  },
  reviewSelections: {
    hint: t('Review live selection sessions and close them when the client confirms.'),
    label: t('Review selections'),
    action: 'review-selections',
  },
  reviewExports: {
    hint: t('Export submitted favorites for delivery or Lightroom.'),
    label: t('Review exports'),
    action: 'review-exports',
  },
  openAnalytics: {
    hint: t('Review recent client activity and download engagement.'),
    label: t('Open analytics'),
    action: 'open-analytics',
  },
  copyClientLink: {
    hint: t('Copy the public URL and send it to your client.'),
    label: t('Copy client link'),
    action: 'copy-client-link',
  },
} as const satisfies Record<string, NextOwnerAction>;

export const getNextOwnerAction = ({
  status,
  inProgressSessions,
  submittedSessions,
  totalViews,
}: NextOwnerActionInput): NextOwnerAction => {
  if (status === 'expired') {
    return ACTIONS.editExpiration;
  }

  if (status === 'inactive') {
    return ACTIONS.editLink;
  }

  if (inProgressSessions > 0) {
    return ACTIONS.reviewSelections;
  }

  if (submittedSessions > 0) {
    return ACTIONS.reviewExports;
  }

  if (totalViews > 0) {
    return ACTIONS.openAnalytics;
  }

  return ACTIONS.copyClientLink;
};
