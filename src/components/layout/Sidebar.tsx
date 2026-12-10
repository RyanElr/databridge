'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { BrandMark } from './BrandMark';
import { isActive, NAV_GROUPS } from './nav';
import { ServiceStatus } from './ServiceStatus';

interface SidebarProps {
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onNavigate?: () => void;
  /** Variante tiroir (mobile) : pas de bouton de repli. */
  variant?: 'rail' | 'drawer';
}

export function Sidebar({ collapsed = false, onToggleCollapsed, onNavigate, variant = 'rail' }: SidebarProps) {
  const pathname = usePathname();
  const isCollapsed = variant === 'rail' && collapsed;

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className={cn('flex h-14 items-center gap-2.5 px-4', isCollapsed && 'justify-center px-0')}>
        <BrandMark />
        {!isCollapsed && (
          <div className="flex min-w-0 flex-col leading-tight">
            <span className="truncate text-sm font-semibold tracking-tight text-foreground">DataBridge</span>
            <span className="truncate text-[11px] text-muted-foreground">MongoDB · local</span>
          </div>
        )}
      </div>

      <nav aria-label="Navigation principale" className="flex-1 overflow-y-auto px-2 py-2">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="mb-4 last:mb-0">
            {!isCollapsed ? (
              <div className="px-2 pb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground/80 uppercase">{group.label}</div>
            ) : (
              <div className="mx-auto mb-2 h-px w-6 bg-sidebar-border first:hidden" aria-hidden />
            )}
            <ul className="flex flex-col gap-0.5">
              {group.items.map((item) => {
                const active = isActive(pathname, item.href);
                const link = (
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? 'page' : undefined}
                    aria-label={isCollapsed ? item.label : undefined}
                    className={cn(
                      'group relative flex h-8 items-center gap-2.5 rounded-md px-2 text-sm transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/40',
                      active
                        ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                        : 'text-sidebar-foreground/80 hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground',
                      isCollapsed && 'justify-center px-0',
                    )}
                  >
                    {active && (
                      <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-full bg-sidebar-primary" aria-hidden />
                    )}
                    <item.icon
                      className={cn('size-4 shrink-0 transition-colors', active ? 'text-sidebar-primary' : 'text-muted-foreground group-hover:text-foreground')}
                      aria-hidden
                    />
                    {!isCollapsed && <span className="truncate">{item.label}</span>}
                  </Link>
                );
                return (
                  <li key={item.href}>
                    {isCollapsed ? (
                      <Tooltip>
                        <TooltipTrigger asChild>{link}</TooltipTrigger>
                        <TooltipContent side="right">{item.label}</TooltipContent>
                      </Tooltip>
                    ) : (
                      link
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className={cn('flex flex-col gap-1 border-t border-sidebar-border p-2', isCollapsed && 'items-center')}>
        <ServiceStatus collapsed={isCollapsed} />
        <div className={cn('flex items-center gap-1', isCollapsed ? 'flex-col' : 'justify-between')}>
          <ThemeToggle />
          {variant === 'rail' && onToggleCollapsed && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onToggleCollapsed}
                  aria-label={collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}
                  aria-expanded={!collapsed}
                >
                  {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">{collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  );
}
