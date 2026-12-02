import {
  BarChart3,
  Bot,
  CircleHelp,
  FolderKanban,
  Plug,
  Settings,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  /** Stable id, used by the guided tour (`data-tour="nav-<id>"`). */
  id: string;
  href: string;
  label: string;
  icon: LucideIcon;
  /** Two-key "g then x" shortcut. */
  shortcut: string;
}

export const NAV_ITEMS: NavItem[] = [
  { id: 'projects', href: '/', label: 'Projects', icon: FolderKanban, shortcut: 'p' },
  { id: 'agents', href: '/agents', label: 'Agents & Accounts', icon: Bot, shortcut: 'a' },
  { id: 'usage', href: '/usage', label: 'Usage', icon: BarChart3, shortcut: 'u' },
  { id: 'integrations', href: '/integrations', label: 'Integrations', icon: Plug, shortcut: 'i' },
  { id: 'settings', href: '/settings', label: 'Settings', icon: Settings, shortcut: 's' },
  { id: 'help', href: '/help', label: 'Help', icon: CircleHelp, shortcut: 'h' },
];

export const isActivePath = (pathname: string, href: string) =>
  href === '/' ? pathname === '/' || pathname.startsWith('/projects') : pathname.startsWith(href);

/** A project's workspace (`/projects/<id>`), not the new-project form. */
export const isProjectPath = (pathname: string) =>
  /^\/projects\/(?!new(?:\/|$))[^/]+/.test(pathname);
