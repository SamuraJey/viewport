import type { LucideIcon } from 'lucide-react';

export interface Command {
  id: string;
  label: string;
  group: 'navigation' | 'actions' | 'settings' | 'theme';
  icon: LucideIcon;
  shortcut?: string[];
  keywords?: string[];
  perform: () => void | Promise<void>;
  when?: () => boolean;
}
