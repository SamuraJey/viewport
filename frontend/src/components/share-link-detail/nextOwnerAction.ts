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
  'edit-expiration': ['Edit expiration', 'Extend the expiration date before sending this link again.'],
  'edit-link': ['Edit link', 'Review the link settings before sharing it with clients.'],
  'review-selections': ['Review selections', 'Review live selection sessions and close them when the client confirms.'],
  'review-exports': ['Review exports', 'Export submitted favorites for delivery or Lightroom.'],
  'open-analytics': ['Open analytics', 'Review recent client activity and download engagement.'],
  'copy-client-link': ['Copy client link', 'Copy the public URL and send it to your client.'],
} as const satisfies Record<NextOwnerActionType, readonly [string, string]>;

export const getNextOwnerAction = ({
  status,
  inProgressSessions,
  submittedSessions,
  totalViews,
}: NextOwnerActionInput): NextOwnerAction => {
  let action: NextOwnerActionType;
  if (status === 'expired') action = 'edit-expiration';
  else if (status === 'inactive') action = 'edit-link';
  else if (inProgressSessions > 0) action = 'review-selections';
  else if (submittedSessions > 0) action = 'review-exports';
  else if (totalViews > 0) action = 'open-analytics';
  else action = 'copy-client-link';

  const [label, hint] = ACTIONS[action];
  return { action, label: t(label), hint: t(hint) };
};
