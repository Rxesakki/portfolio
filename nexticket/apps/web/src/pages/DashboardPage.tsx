import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Plus } from 'lucide-react';
import type { TicketStatus } from '@nexticket/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatMinutes, formatMonth, formatNumber, monthTicks, timeAgo } from '../lib/format';
import { BarList, ChartCard, ColumnChart, StatTile } from '../components/charts';
import { StatusBadge } from '../components/badges';
import { PageHeader } from '../components/layout';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '../components/ui';
import { NewTicketButton } from './NewTicket';

interface Queue { total: number; open: number; inProgress: number; waitingForResponse: number; completed: number; reopened?: number }
interface Overdue { total: number; slaBreached: number; followUpDue: number }
type Dashboard =
  | {
      kind: 'admin';
      users: { total: number; active: number; inactive: number; engineers: number; admins: number; normalUsers: number };
      tickets: Queue & { reopened: number };
      overdue: Overdue;
      unassigned: number;
      workload: { id: number; fullName: string; open: number; inProgress: number; waitingForResponse: number; total: number }[];
      monthlyGrowth: { month: string; count: number }[];
    }
  | {
      kind: 'engineer';
      mine: { assigned: number; open: number; inProgress: number; waitingForResponse: number; completedLast30Days: number; averageResolutionMinutes: number | null; oldestOpenSince: string | null };
      availableTickets: number;
      queue: Queue;
      overdue: Overdue;
    }
  | {
      kind: 'requester';
      tickets: Queue;
      recent: { id: number; ticketNumber: string; title: string; status: TicketStatus; updatedAt: string }[];
    };

const n = formatNumber;
const OPEN_FILTER = 'status=OPEN,REOPENED';

function TileGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">{children}</div>;
}

function LoadingTiles() {
  return (
    <div className="flex flex-col gap-4 px-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-20" />)}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}

export function DashboardPage() {
  const { user } = useAuth();
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get<Dashboard>('/dashboard'), refetchInterval: 60_000 });
  const firstName = user?.fullName.split(/\s+/)[0] ?? '';

  return (
    <div className="pb-10">
      <PageHeader title={`Hello, ${firstName}`} actions={<NewTicketButton />} />
      {q.isPending ? (
        <LoadingTiles />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.kind === 'admin' ? (
        <AdminDashboard d={q.data} />
      ) : q.data.kind === 'engineer' ? (
        <EngineerDashboard d={q.data} />
      ) : (
        <RequesterDashboard d={q.data} />
      )}
    </div>
  );
}

function AdminDashboard({ d }: { d: Extract<Dashboard, { kind: 'admin' }> }) {
  const ticks = monthTicks(d.monthlyGrowth.map((m) => m.month));
  const months = d.monthlyGrowth.map((m, i) => ({ key: m.month, label: formatMonth(m.month), tick: ticks[i], value: m.count }));
  return (
    <div className="flex flex-col gap-6 px-6">
      <section aria-label="Tickets" className="flex flex-col gap-3">
        <TileGrid>
          <StatTile label="Total tickets" value={n(d.tickets.total)} to="/tickets" />
          <StatTile label="Open" value={n(d.tickets.open)} sub={d.unassigned ? `${n(d.unassigned)} unassigned` : undefined} to={`/tickets?${OPEN_FILTER}`} />
          <StatTile label="In progress" value={n(d.tickets.inProgress)} to="/tickets?status=IN_PROGRESS" />
          <StatTile label="Waiting for response" value={n(d.tickets.waitingForResponse)} to="/tickets?status=WAITING_FOR_RESPONSE" />
          <StatTile label="Completed" value={n(d.tickets.completed)} to="/tickets?status=COMPLETED" />
          <StatTile label="Overdue" value={n(d.overdue.total)} tone={d.overdue.total ? 'critical' : undefined} sub={overdueSub(d.overdue)} to={d.overdue.followUpDue ? '/tickets?followUpDue=true' : undefined} />
        </TileGrid>
      </section>
      <section aria-label="Users" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatTile label="Total users" value={n(d.users.total)} />
        <StatTile label="Engineers" value={n(d.users.engineers)} />
        <StatTile label="Active users" value={n(d.users.active)} />
        <StatTile label="Inactive users" value={n(d.users.inactive)} />
      </section>
      <div className="grid gap-6 lg:grid-cols-5">
        <ChartCard
          className="lg:col-span-3"
          title="Monthly ticket growth"
          table={{ columns: ['Month', 'Tickets'], rows: d.monthlyGrowth.map((m) => [formatMonth(m.month), m.count]) }}
        >
          <ColumnChart data={months} valueLabel="tickets" label="Tickets created per month" />
        </ChartCard>
        <ChartCard
          className="lg:col-span-2"
          title="Engineer workload"
          table={{ columns: ['Engineer', 'Open', 'In progress', 'Waiting', 'Total'], rows: d.workload.map((w) => [w.fullName, w.open, w.inProgress, w.waitingForResponse, w.total]) }}
        >
          {d.workload.length ? (
            <BarList items={d.workload.map((w) => ({ key: String(w.id), label: w.fullName, value: w.total, to: `/tickets?assignee=${w.id}` }))} empty="No open tickets are assigned" />
          ) : (
            <EmptyState title="No active engineers" />
          )}
        </ChartCard>
      </div>
    </div>
  );
}

function overdueSub(o: Overdue): string | undefined {
  const parts = [o.slaBreached && `${n(o.slaBreached)} past SLA`, o.followUpDue && `${n(o.followUpDue)} follow-ups due`].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

function EngineerDashboard({ d }: { d: Extract<Dashboard, { kind: 'engineer' }> }) {
  return (
    <div className="flex flex-col gap-6 px-6">
      <section aria-labelledby="mine-h" className="flex flex-col gap-3">
        <h2 id="mine-h" className="text-sm font-semibold text-ink-2">My tickets</h2>
        <TileGrid>
          <StatTile label="Assigned to me" value={n(d.mine.assigned)} to="/tickets?assignee=me&status=OPEN,REOPENED,IN_PROGRESS,WAITING_FOR_RESPONSE" />
          <StatTile label="Open" value={n(d.mine.open)} to={`/tickets?assignee=me&${OPEN_FILTER}`} />
          <StatTile label="In progress" value={n(d.mine.inProgress)} to="/tickets?assignee=me&status=IN_PROGRESS" />
          <StatTile label="Waiting for response" value={n(d.mine.waitingForResponse)} to="/tickets?assignee=me&status=WAITING_FOR_RESPONSE" />
          <StatTile label="Completed (30 days)" value={n(d.mine.completedLast30Days)} to="/tickets?assignee=me&status=COMPLETED" />
          <StatTile label="Avg resolution (30 days)" value={formatMinutes(d.mine.averageResolutionMinutes)} />
        </TileGrid>
      </section>
      <section aria-labelledby="queue-h" className="flex flex-col gap-3">
        <h2 id="queue-h" className="text-sm font-semibold text-ink-2">Service desk</h2>
        <TileGrid>
          <StatTile label="Available to pick up" value={n(d.availableTickets)} to="/tickets?assignee=none&status=OPEN,REOPENED,IN_PROGRESS,WAITING_FOR_RESPONSE" />
          <StatTile label="Open" value={n(d.queue.open)} to={`/tickets?${OPEN_FILTER}`} />
          <StatTile label="In progress" value={n(d.queue.inProgress)} to="/tickets?status=IN_PROGRESS" />
          <StatTile label="Waiting for response" value={n(d.queue.waitingForResponse)} to="/tickets?status=WAITING_FOR_RESPONSE" />
          <StatTile label="Completed" value={n(d.queue.completed)} to="/tickets?status=COMPLETED" />
          <StatTile label="Overdue" value={n(d.overdue.total)} tone={d.overdue.total ? 'critical' : undefined} sub={overdueSub(d.overdue)} to={d.overdue.followUpDue ? '/tickets?followUpDue=true' : undefined} />
        </TileGrid>
      </section>
      {d.mine.oldestOpenSince && (
        <p className="text-sm text-ink-2">
          Oldest ticket in my queue was raised {timeAgo(d.mine.oldestOpenSince)}.
        </p>
      )}
    </div>
  );
}

function RequesterDashboard({ d }: { d: Extract<Dashboard, { kind: 'requester' }> }) {
  return (
    <div className="flex flex-col gap-6 px-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatTile label="My tickets" value={n(d.tickets.total)} to="/tickets" />
        <StatTile label="Open" value={n(d.tickets.open)} to={`/tickets?${OPEN_FILTER}`} />
        <StatTile label="In progress" value={n(d.tickets.inProgress + d.tickets.waitingForResponse)} to="/tickets?status=IN_PROGRESS,WAITING_FOR_RESPONSE" />
        <StatTile label="Completed" value={n(d.tickets.completed)} to="/tickets?status=COMPLETED" />
      </div>
      <Card title="Recent requests" bodyClassName="p-0">
        {d.recent.length ? (
          <ul className="divide-y divide-line">
            {d.recent.map((t) => (
              <li key={t.id}>
                <Link to={`/tickets/${t.ticketNumber}`} className="flex items-center gap-3 px-4 py-3 hover:bg-surface-2/60">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{t.title}</span>
                    <span className="text-xs text-ink-2 tabular">{t.ticketNumber} · updated {timeAgo(t.updatedAt)}</span>
                  </span>
                  <StatusBadge status={t.status} />
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="You haven’t raised any tickets yet">
            <NewTicketButton>
              <Button variant="primary" icon={<Plus className="size-4" />}>New ticket</Button>
            </NewTicketButton>
          </EmptyState>
        )}
      </Card>
    </div>
  );
}
