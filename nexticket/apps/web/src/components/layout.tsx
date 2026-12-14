import { useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { Activity, BarChart3, Bell, FileText, LayoutDashboard, LogOut, Menu, Monitor, Moon, Settings, Sun, Ticket, X } from 'lucide-react';
import type { PermissionCode } from '@nexticket/shared';
import { useAuth, useMe } from '../lib/auth';
import { useTheme, type ThemeChoice } from '../lib/theme';
import { useUnreadCount } from '../pages/NotificationsPage';
import { cx } from './ui';

export interface NavItem {
  to: string;
  label: string;
  icon: typeof Ticket;
  /** Shown when the user holds any of these (none = everyone). */
  anyOf?: PermissionCode[];
}

/** Navigation follows permissions (Module 19). Sections arrive with their phases. */
export const NAV: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/tickets', label: 'Tickets', icon: Ticket, anyOf: ['tickets.view_all', 'tickets.view_assigned', 'tickets.view_own'] },
  { to: '/analytics', label: 'Analytics', icon: BarChart3, anyOf: ['analytics.view_all', 'analytics.view_engineering'] },
  { to: '/reports', label: 'Reports', icon: FileText, anyOf: ['reports.view'] },
  { to: '/notifications', label: 'Notifications', icon: Bell, anyOf: ['notifications.view'] },
  { to: '/settings/sla', label: 'Settings', icon: Settings, anyOf: ['sla.manage'] },
  { to: '/system', label: 'System', icon: Activity, anyOf: ['system_health.view', 'backups.manage'] },
];

export function visibleNav(permissions: readonly string[]): NavItem[] {
  const set = new Set(permissions);
  return NAV.filter((n) => !n.anyOf || n.anyOf.some((p) => set.has(p)));
}

const ROLE_LABEL: Record<string, string> = { SUPER_ADMIN: 'Super Admin', IT_ENGINEER: 'IT Engineer', NORMAL_USER: 'User' };

const THEMES: { value: ThemeChoice; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
];

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const me = useMe();
  const unread = useUnreadCount(me.permissions.includes('notifications.view')).data?.unread ?? 0;
  const { logout } = useAuth();
  const { choice, setChoice } = useTheme();
  return (
    <nav aria-label="Main" className="flex h-full flex-col gap-1 p-3">
      <div className="mb-4 flex items-center gap-2 px-2 pt-1">
        <span className="grid size-7 place-items-center rounded-md bg-accent text-sm font-bold text-accent-contrast" aria-hidden>N</span>
        <span className="text-[15px] font-semibold tracking-tight">NexTicket</span>
      </div>
      {visibleNav(me.permissions).map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.to === '/'}
          onClick={onNavigate}
          className={({ isActive }) =>
            cx(
              'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors',
              isActive ? 'bg-surface-2 font-medium text-ink' : 'text-ink-2 hover:bg-surface-2/70 hover:text-ink',
            )
          }
        >
          <n.icon className="size-4" aria-hidden />
          {n.label}
          {n.to === '/notifications' && unread > 0 && (
            <span className="ml-auto rounded-full bg-accent px-1.5 text-[11px] font-semibold text-accent-contrast tabular" aria-label={`${unread} unread`}>
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </NavLink>
      ))}
      <div className="mt-auto flex flex-col gap-3 border-t border-line pt-3">
        <div role="radiogroup" aria-label="Theme" className="flex rounded-md bg-surface-2 p-0.5">
          {THEMES.map((t) => (
            <button
              key={t.value}
              type="button"
              role="radio"
              aria-checked={choice === t.value}
              aria-label={t.label}
              title={t.label}
              onClick={() => setChoice(t.value)}
              className={cx('flex flex-1 justify-center rounded py-1', choice === t.value ? 'bg-surface text-ink shadow-sm' : 'text-ink-2 hover:text-ink')}
            >
              <t.icon className="size-3.5" aria-hidden />
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 px-1">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-surface-2 text-xs font-semibold" aria-hidden>
            {me.fullName.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{me.fullName}</p>
            <p className="truncate text-xs text-ink-2">{ROLE_LABEL[me.role ?? ''] ?? me.role}</p>
          </div>
          <button type="button" onClick={() => void logout()} className="rounded p-1.5 text-ink-2 hover:bg-surface-2 hover:text-ink" aria-label="Sign out" title="Sign out">
            <LogOut className="size-4" />
          </button>
        </div>
      </div>
    </nav>
  );
}

export function AppLayout() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  return (
    <div className="flex h-full">
      <aside className="hidden w-60 shrink-0 border-r border-line bg-surface md:block">
        <Sidebar />
      </aside>
      {open && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} aria-hidden />
          <aside className="absolute inset-y-0 left-0 w-64 bg-surface shadow-xl">
            <button type="button" onClick={() => setOpen(false)} className="absolute right-2 top-2 rounded p-1.5 text-ink-2" aria-label="Close menu">
              <X className="size-4" />
            </button>
            <Sidebar onNavigate={() => setOpen(false)} />
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-line bg-surface px-3 py-2 md:hidden">
          <button type="button" onClick={() => setOpen(true)} className="rounded p-1.5 text-ink-2" aria-label="Open menu">
            <Menu className="size-5" />
          </button>
          <span className="text-sm font-semibold">NexTicket</span>
        </div>
        <main key={location.pathname} className="min-w-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export function PageHeader({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-6 pb-4 pt-6">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
