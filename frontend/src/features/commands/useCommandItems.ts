import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { FolderOpen, Share2 } from 'lucide-react';
import type { Command } from './command';
import { projectService } from '../../services/projectService';
import { shareLinkService } from '../../services/shareLinkService';
import { useTranslation } from '../../i18n';
import type { ShareLinkDashboardItem } from '../../types';

export interface UseCommandItemsResult {
  projects: Command[];
  shareLinks: Command[];
  isLoading: boolean;
  error: string | null;
}

export function useCommandItems(options: { enabled: boolean }): UseCommandItemsResult {
  const { enabled } = options;
  const t = useTranslation();
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Command[]>([]);
  const [links, setLinks] = useState<ShareLinkDashboardItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [lastEnabled, setLastEnabled] = useState(enabled);

  // Drop cached commands as soon as the palette becomes disabled.
  if (enabled !== lastEnabled) {
    setLastEnabled(enabled);
    if (!enabled) {
      setProjects([]);
      setLinks([]);
      setIsLoading(false);
      setFailed(false);
    }
  }

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let cancelled = false;

    const fetchCommands = async () => {
      setIsLoading(true);
      setFailed(false);

      try {
        const [projectsSettled, shareLinksSettled] = await Promise.allSettled([
          projectService.getProjects(1, 5, { sort_by: 'created_at', order: 'desc' }),
          shareLinkService.getOwnerShareLinks(1, 5, undefined, 'active'),
        ]);

        if (cancelled) return;

        let failed = false;

        if (projectsSettled.status === 'fulfilled') {
          setProjects(
            projectsSettled.value.projects.map((p) => ({
              id: 'project:' + p.id,
              label: p.name,
              group: 'navigation',
              icon: FolderOpen,
              keywords: [p.name],
              perform: () => navigate('/projects/' + p.id),
            })),
          );
        } else {
          failed = true;
        }

        if (shareLinksSettled.status === 'fulfilled') {
          setLinks(shareLinksSettled.value.share_links);
        } else {
          failed = true;
        }

        if (failed) {
          setFailed(true);
        }
      } catch {
        if (!cancelled) {
          setFailed(true);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };

    fetchCommands();

    return () => {
      cancelled = true;
    };
  }, [enabled, navigate]);

  const unnamedShareLink = t('Share link');
  const shareLinks = useMemo<Command[]>(() => links.map((link) => ({
    id: 'sharelink:' + link.id,
    label: link.label || link.project_name || link.gallery_name || unnamedShareLink,
    group: 'navigation',
    icon: Share2,
    keywords: [link.label, link.project_name, link.gallery_name].filter(
      (value): value is string => Boolean(value),
    ),
    perform: () => navigate('/share-links/' + link.id),
  })), [links, navigate, unnamedShareLink]);

  return { projects, shareLinks, isLoading, error: failed ? t('Failed to load commands') : null };
}
