import type { ReactNode } from 'react';
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation } from 'react-router';
import type { PermissionCode } from '@nexticket/shared';
import { useAuth } from './lib/auth';
import { AppLayout } from './components/layout';
import { EmptyState, Spinner } from './components/ui';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { ChangePasswordPage, LoginPage, SetupPage } from './pages/auth';
import { DashboardPage } from './pages/DashboardPage';
import { TicketDetailPage } from './pages/TicketDetailPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { ReportsPage } from './pages/ReportsPage';
import { SlaSettingsPage } from './pages/SlaSettingsPage';
import { TicketsPage } from './pages/TicketsPage';

/** Signed-in area. A pending password change allows nothing else. */
function RequireUser() {
  const { state } = useAuth();
  const location = useLocation();
  if (state.status === 'loading') return <Spinner />;
  if (state.status === 'signedOut') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (state.user.mustChangePassword) return <Navigate to="/change-password" replace />;
  return <Outlet />;
}

function SignedOutOnly() {
  const { state } = useAuth();
  if (state.status === 'loading') return <Spinner />;
  if (state.status === 'signedIn') return <Navigate to={state.user.mustChangePassword ? '/change-password' : '/'} replace />;
  return <Outlet />;
}

function PendingPasswordOnly() {
  const { state } = useAuth();
  if (state.status === 'loading') return <Spinner />;
  if (state.status === 'signedOut') return <Navigate to="/login" replace />;
  if (!state.user.mustChangePassword) return <Navigate to="/" replace />;
  return <Outlet />;
}

/** Hides screens the user has no permission for (the API enforces this independently). */
function RequireAny({ perms, children }: { perms: PermissionCode[]; children: ReactNode }) {
  const { canAny } = useAuth();
  return canAny(...perms) ? <>{children}</> : <NotFound />;
}

function NotFound() {
  return <EmptyState title="Page not found" />;
}

const router = createBrowserRouter([
  { element: <SignedOutOnly />, children: [{ path: '/login', element: <LoginPage /> }, { path: '/setup', element: <SetupPage /> }] },
  { element: <PendingPasswordOnly />, children: [{ path: '/change-password', element: <ChangePasswordPage /> }] },
  {
    element: <RequireUser />,
    children: [
      {
        element: <AppLayout />,
        children: [
          { path: '/', element: <DashboardPage /> },
          { path: '/tickets', element: <RequireAny perms={['tickets.view_all', 'tickets.view_assigned', 'tickets.view_own']}><TicketsPage /></RequireAny> },
          { path: '/tickets/:ref', element: <RequireAny perms={['tickets.view_all', 'tickets.view_assigned', 'tickets.view_own']}><TicketDetailPage /></RequireAny> },
          { path: '/analytics', element: <RequireAny perms={['analytics.view_all', 'analytics.view_engineering']}><AnalyticsPage /></RequireAny> },
          { path: '/reports', element: <RequireAny perms={['reports.view']}><ReportsPage /></RequireAny> },
          { path: '/reports/:id', element: <RequireAny perms={['reports.view']}><ReportsPage /></RequireAny> },
          { path: '/notifications', element: <RequireAny perms={['notifications.view']}><NotificationsPage /></RequireAny> },
          { path: '/settings/sla', element: <RequireAny perms={['sla.manage']}><SlaSettingsPage /></RequireAny> },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
