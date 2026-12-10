import {
  Activity,
  ArchiveRestore,
  ArrowLeftRight,
  Archive,
  Cable,
  Database,
  GitCompareArrows,
  LayoutDashboard,
  Settings,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/** Navigation principale (intitulés imposés). */
export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Espace de travail',
    items: [
      { label: 'Vue d’ensemble', href: '/overview', icon: LayoutDashboard },
      { label: 'Connexions', href: '/connections', icon: Cable },
      { label: 'Explorateur', href: '/explorer', icon: Database },
    ],
  },
  {
    label: 'Opérations',
    items: [
      { label: 'Migrations', href: '/migrations', icon: ArrowLeftRight },
      { label: 'Sauvegardes', href: '/backups', icon: Archive },
      { label: 'Restauration', href: '/restore', icon: ArchiveRestore },
      { label: 'Comparaison', href: '/compare', icon: GitCompareArrows },
    ],
  },
  {
    label: 'Système',
    items: [
      { label: 'Activité', href: '/activity', icon: Activity },
      { label: 'Réglages', href: '/settings', icon: Settings },
    ],
  },
];

export function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
