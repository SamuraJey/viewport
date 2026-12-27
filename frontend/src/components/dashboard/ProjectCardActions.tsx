import { ExternalLink, FolderPlus, Link2 } from 'lucide-react';
import { t } from '../../i18n';

interface ProjectCardActionsProps {
  canOpenShare: boolean;
  onCopyLink: () => void;
  onOpenShare: () => void;
  onAddGallery: () => void;
}

const actionClassName =
  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold text-text transition-colors hover:bg-surface-2 hover:text-accent-text focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-surface-dark-2 can-hover:min-h-9';

export const ProjectCardActions = ({
  canOpenShare,
  onCopyLink,
  onOpenShare,
  onAddGallery,
}: ProjectCardActionsProps) => (
  <div className="-mx-2 flex flex-wrap items-center justify-between gap-1 @2xl/project:justify-start @2xl/project:gap-3">
    <button
      type="button"
      className={actionClassName}
      onClick={onCopyLink}
      disabled={!canOpenShare}
      aria-label={t('Copy latest project share link')}
    >
      <Link2 className="hidden h-3.5 w-3.5 @xs/project:block" aria-hidden="true" />
      {t('Copy link')}
    </button>
    <button
      type="button"
      className={actionClassName}
      onClick={onOpenShare}
      disabled={!canOpenShare}
      aria-label={t('Client view using the latest project share link')}
    >
      <ExternalLink className="hidden h-3.5 w-3.5 @xs/project:block" aria-hidden="true" />
      {t('Client view')}
    </button>
    <button
      type="button"
      className={actionClassName}
      onClick={onAddGallery}
      aria-label={t('Add gallery to project')}
    >
      <FolderPlus className="hidden h-3.5 w-3.5 @xs/project:block" aria-hidden="true" />
      {t('Add gallery')}
    </button>
  </div>
);
