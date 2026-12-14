import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatMinutes } from '../lib/format';
import type { TicketDetail } from '../lib/types';
import { PriorityBadge, StatusBadge } from '../components/badges';
import { firstResponseState, resolutionState, SlaState } from '../components/sla';
import { Card, ErrorState, InlineError, Select, Spinner, Tabs } from '../components/ui';
import { useCatalog } from './NewTicket';
import { AssignButton, Attachments, Conversation, History, Notes, StatusActions, ticketKey } from './ticket-parts';

export function TicketDetailPage() {
  const { ref = '' } = useParams();
  const { can } = useAuth();
  const staff = can('tickets.view_all') || can('tickets.view_assigned');
  const q = useQuery({ queryKey: ticketKey(ref), queryFn: () => api.get<TicketDetail>(`/tickets/${encodeURIComponent(ref)}`) });
  const [tab, setTab] = useState<'conversation' | 'notes' | 'history'>('conversation');

  if (q.isPending) return <Spinner />;
  if (q.isError) {
    return (
      <div className="p-6">
        <BackLink />
        <ErrorState error={q.error} onRetry={q.error instanceof ApiError && q.error.status < 500 ? undefined : () => void q.refetch()} />
      </div>
    );
  }
  const t = q.data;
  const a = t.allowedActions;
  const tabs = [
    { value: 'conversation' as const, label: 'Conversation' },
    ...(a.viewInternalNotes ? [{ value: 'notes' as const, label: 'Internal notes' }] : []),
    ...(a.viewHistory ? [{ value: 'history' as const, label: 'History' }] : []),
  ];

  return (
    <div className="px-6 pb-10 pt-5">
      <BackLink />
      <header className="mt-3 flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
          <span className="tabular">{t.ticketNumber}</span>
          <StatusBadge status={t.status} />
          <PriorityBadge code={t.priority.code} name={t.priority.name} />
          <span>{t.category.name}</span>
        </div>
        <h1 className="text-xl font-semibold tracking-tight break-words">{t.title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <StatusActions ticket={t} refKey={ref} />
          {a.assign && <AssignButton ticket={t} refKey={ref} mode="assign" />}
          {a.transfer && <AssignButton ticket={t} refKey={ref} mode="transfer" />}
        </div>
      </header>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          {tabs.length > 1 && <Tabs label="Ticket sections" value={tab} onChange={setTab} tabs={tabs} />}
          {tab === 'conversation' && <Conversation ticket={t} refKey={ref} staff={staff} />}
          {tab === 'notes' && a.viewInternalNotes && <Notes ticket={t} refKey={ref} />}
          {tab === 'history' && a.viewHistory && <History ticket={t} refKey={ref} />}
        </div>
        <aside className="flex flex-col gap-4">
          <Details ticket={t} refKey={ref} />
          <Attachments ticket={t} refKey={ref} staff={staff} />
        </aside>
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/tickets" className="inline-flex items-center gap-1 text-sm text-ink-2 hover:text-ink">
      <ArrowLeft className="size-4" aria-hidden /> Tickets
    </Link>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-2">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Details({ ticket: t, refKey }: { ticket: TicketDetail; refKey: string }) {
  const { categories, priorities } = useCatalog();
  const qc = useQueryClient();
  const edit = useMutation({
    mutationFn: (body: Record<string, string>) => api.patch(`/tickets/${t.id}`, { ...body, rowVersion: t.rowVersion }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ticketKey(refKey) });
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
  return (
    <Card title="Details">
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2 text-sm">
        <Row label="Requester">
          {t.requester.name}
          <span className="block text-xs text-ink-2">{t.requester.email}</span>
        </Row>
        {t.department && <Row label="Department">{t.department.name}</Row>}
        <Row label="Assignee">{t.assignee?.fullName ?? <span className="text-ink-2">Unassigned</span>}</Row>
        <Row label="Priority">
          {t.allowedActions.edit ? (
            <Select aria-label="Priority" className="h-8" value={t.priority.code} disabled={edit.isPending} onChange={(e) => edit.mutate({ priority: e.target.value })}>
              {priorities.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
            </Select>
          ) : (
            t.priority.name
          )}
        </Row>
        <Row label="Category">
          {t.allowedActions.edit ? (
            <Select aria-label="Category" className="h-8" value={t.category.code} disabled={edit.isPending} onChange={(e) => edit.mutate({ category: e.target.value })}>
              {categories.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
            </Select>
          ) : (
            t.category.name
          )}
        </Row>
        {t.sla && (
          <>
            <Row label="First response"><SlaState state={firstResponseState(t.sla)} /></Row>
            <Row label="Resolution"><SlaState state={resolutionState(t.sla, t.status === 'COMPLETED')} /></Row>
          </>
        )}
        <Row label="Source">{{ EMAIL: 'Email', MANUAL: 'Raised by support', PORTAL: 'Portal' }[t.source]}</Row>
        <Row label="Created">{formatDateTime(t.createdAt)}</Row>
        {t.firstResponseAt && <Row label="First response">{formatDateTime(t.firstResponseAt)}</Row>}
        {t.workStartedAt && <Row label="Work started">{formatDateTime(t.workStartedAt)}</Row>}
        {t.status === 'WAITING_FOR_RESPONSE' && (
          <>
            <Row label="Waiting for">{t.waitingReason}</Row>
            {t.followUpAt && <Row label="Follow up">{formatDateTime(t.followUpAt)}</Row>}
          </>
        )}
        {t.completedAt && (
          <>
            <Row label="Completed">{formatDateTime(t.completedAt)}</Row>
            <Row label="Resolution time">{formatMinutes(t.resolutionMinutes)}</Row>
            {t.resolutionNotes && <Row label="Resolution"><span className="whitespace-pre-wrap">{t.resolutionNotes}</span></Row>}
          </>
        )}
        {t.reopenedCount > 0 && <Row label="Reopened">{t.reopenedCount}×</Row>}
      </dl>
      {edit.error ? <div className="mt-3"><InlineError error={edit.error} /></div> : null}
    </Card>
  );
}
