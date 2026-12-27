import type { Command } from '../../features/commands/command';
import {
  Home,
  Share2,
  FolderPlus,
  Search,
  Moon,
  Keyboard,
  Accessibility,
  LogOut,
} from 'lucide-react';
import { requestCreateProject } from '../../features/commands/commandActions';
import { t } from '../../i18n';

export interface CommandPerformers {
  navigate: (path: string) => void;
  toggleTheme: () => void;
  focusSearch: () => void;
  openShortcuts: () => void;
  signOut: () => void;
}

export function createStaticCommands(perf: CommandPerformers): Command[] {
  return [
    {
      id: 'go-dashboard',
      get label() { return t('Go to dashboard'); },
      group: 'navigation',
      icon: Home,
      shortcut: ['g', 'd'],
      keywords: ['dashboard', 'home', 'projects', 'galleries'],
      perform: () => perf.navigate('/dashboard'),
    },
    {
      id: 'go-share-links',
      get label() { return t('Go to share links'); },
      group: 'navigation',
      icon: Share2,
      shortcut: ['g', 's'],
      keywords: ['share', 'links', 'gallery'],
      perform: () => perf.navigate('/share-links'),
    },
    {
      id: 'new-project',
      get label() { return t('Create new project'); },
      group: 'actions',
      icon: FolderPlus,
      shortcut: ['n'],
      keywords: ['new', 'create', 'project', 'add'],
      perform: () => requestCreateProject(perf.navigate),
    },
    {
      id: 'focus-search',
      get label() { return t('Focus search'); },
      group: 'actions',
      icon: Search,
      shortcut: ['/'],
      keywords: ['search', 'find', 'focus'],
      perform: () => perf.focusSearch(),
    },
    {
      id: 'toggle-theme',
      get label() { return t('Toggle theme'); },
      group: 'theme',
      icon: Moon,
      shortcut: ['shift', 't'],
      keywords: ['theme', 'dark', 'light', 'mode'],
      perform: () => perf.toggleTheme(),
    },
    {
      id: 'open-shortcuts',
      get label() { return t('Keyboard shortcuts'); },
      group: 'settings',
      icon: Keyboard,
      shortcut: ['?'],
      keywords: ['shortcuts', 'help', 'keyboard'],
      perform: () => perf.openShortcuts(),
    },
    {
      id: 'go-accessibility',
      get label() { return t('Accessibility settings'); },
      group: 'settings',
      icon: Accessibility,
      keywords: ['accessibility', 'a11y', 'settings'],
      perform: () => perf.navigate('/accessibility'),
    },
    {
      id: 'sign-out',
      get label() { return t('Sign out'); },
      group: 'settings',
      icon: LogOut,
      keywords: ['sign out', 'logout', 'exit'],
      perform: () => perf.signOut(),
    },
  ];
}
