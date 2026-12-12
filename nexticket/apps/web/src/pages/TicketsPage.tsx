import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { TICKET_STATUSES, type TicketStatus } from '@nexticket/shared';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatNumber, timeAgo } from '../lib/format';
import type { Paged, TicketSummary } from '../lib/types';
import { PriorityBadge, StatusBadge, statusLabel } from '../components/badges';
import { resolutionState, SlaState } from '../components/sla';
import { PageHeader } from '../components/layout';
import { Button, cx, EmptyState, ErrorState, Input, Select, Skeleton } from '../components/ui';
import { NewTicketButton, useCatalog } from './NewTicket';

const PAGE_SIZE = 25;
const FILTER_KEYS = ['q', 'status', 'priority', 'category', 'assignee', 'followUpDue', 'overdue'] as const;

export function TicketsPage() {
  const [params, setParams] = useSearchParams();
  const { can } = useAuth();
  const staff = can('tickets.view_all') || can('tickets.view_assigned');
  const { categories, priorities } = useCatalog();
  const navigate = useNavigate();

  const get = (k: string) => params.get(k) ?? '';
  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) (v ? next.set(k, v) : next.delete(k));
    if (!('page' in changes)) next.delete('page');
    setParams(next, { replace: true });
  };

  // Search box: typed text is applied after a short pause.
  const [search, setSearch] = useState(get('q'));
  useEffect(() => setSearch(get('q')), [params]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setTimeout(() => search !== get('q') && update({ q: search.trim() || null }), 300);
    return () => clearTimeout(t);
  }, [search]); // eslint-disable-line react-hooks/exhaustive-deps

  const statuses = new Set(get('status').split(',').filter(Boolean) as TicketStatus[]);
  const toggleStatus = (s: TicketStatus) => {
    const next = new Set(statuses);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    update({ status: [...next].join(',') || null });
  };
  const page = Math.max(1, Number(get('page')) || 1);
  const [sort, order] = (get('sort') || 'updated:desc').split(':') as [string, string];

  const query = {
    q: get('q'), status: get('status'), priority: get('priority'), category: get('category'), assignee: get('assignee'),
    followUpDue: get('followUpDue'), overdue: get('overdue'), sort, order, page, pageSize: PAGE_SIZE,
  };
  const tickets = useQuery({
    queryKey: ['tickets', query],
    queryFn: ({ signal }) => api.get<Paged<TicketSummary>>(`/tickets${qs(query)}`, signal),
    placeholderData: keepPreviousData,
  });
  const filtered = FILTER_KEYS.some((k) => params.has(k));

  return (
    <div className="pb-10">
      <PageHeader title="Tickets" actions={<NewTicketButton />} />
      <div className="flex flex-col gap-3 px-6">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-56 flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-2" aria-hidden />
            <Input aria-label="Search tickets" placeholder="Search number, subject, requester" value={search} onChange={(e) => setSearch(e.target.value)} className="w-full pl-8" />
          </div>
          <Select aria-label="Priority" value={get('priority')} onChange={(e) => update({ priority: e.target.value || null })} className="w-auto">
            <option value="">All priorities</option>
            {priorities.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
          </Select>
          <Select aria-label="Category" value={get('category')} onChange={(e) => update({ category: e.target.value || null })} className="w-auto">
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </Select>
          {staff && (
            <Select aria-label="Assignee" value={get('assignee')} onChange={(e) => update({ assignee: e.target.value || null })} className="w-auto">
              <option value="">Anyone</option>
              <option value="me">Assigned to me</option>
              <option value="none">Unassigned</option>
              {get('assignee') && !['me', 'none'].includes(get('assignee')) && <option value={get('assignee')}>Selected engineer</option>}
            </Select>
          )}
          <Select aria-label="Sort" value={`${sort}:${order}`} onChange={(e) => update({ sort: e.target.value === 'updated:desc' ? null : e.target.value })} className="w-auto">
            <option value="updated:desc">Recently updated</option>
            <option value="created:desc">Newest</option>
            <option value="created:asc">Oldest</option>
            <option value="priority:asc">Priority</option>
            <option value="number:desc">Ticket number</option>
          </Select>
          {filtered && (
            <Button variant="ghost" size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
              Clear filters
            </Button>
          )}
        </div>
        <div role="group" aria-label="Status" className="flex flex-wrap gap-1.5">
          {TICKET_STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={statuses.has(s)}
              onClick={() => toggleStatus(s)}
              className={cx('rounded-full border px-1 py-0.5 transition-colors', statuses.has(s) ? 'border-accent bg-accent/10' : 'border-line hover:border-ink-2/40')}
            >
              <StatusBadge status={s} className="bg-transparent" />
            </button>
          ))}
          {get('overdue') === 'true' && (
            <button type="button" onClick={() => update({ overdue: null })} className="rounded-full border border-accent bg-accent/10 px-3 text-xs">
              Overdue ✕
            </button>
          )}
          {get('followUpDue') === 'true' && (
            <button type="button" onClick={() => update({ followUpDue: null })} className="rounded-full border border-accent bg-accent/10 px-3 text-xs">
              Follow-up due ✕
            </button>
          )}
        </div>

        <div className="overflow-hidden rounded-lg border border-line bg-surface">
          {tickets.isPending ? (
            <div className="flex flex-col gap-2 p-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-10" />)}</div>
          ) : tickets.isError ? (
            <ErrorState error={tickets.error} onRetry={() => void tickets.refetch()} />
          ) : tickets.data.items.length === 0 ? (
            <EmptyState title={filtered ? 'No tickets match these filters' : 'No tickets yet'} />
          ) : (
            <div className="overflow-x-auto">
              <table className={cx('w-full text-sm', tickets.isFetching && 'opacity-70')}>
                <thead className="border-b border-line bg-surface-2/50 text-left text-xs text-ink-2">
                  <tr>
                    <th className="px-4 py-2 font-medium">Ticket</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Priority</th>
                    <th className="hidden px-3 py-2 font-medium lg:table-cell">Category</th>
                    <th className="hidden px-3 py-2 font-medium md:table-cell">Assignee</th>
                    {staff && <th className="hidden px-3 py-2 font-medium xl:table-cell">SLA</th>}
                    <th className="px-4 py-2 text-right font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {tickets.data.items.map((t) => (
                    <tr key={t.id} onClick={() => navigate(`/tickets/${t.ticketNumber}`)} className="cursor-pointer hover:bg-surface-2/60">
                      <td className="max-w-md px-4 py-2.5">
                        <Link to={`/tickets/${t.ticketNumber}`} onClick={(e) => e.stopPropagation()} className="block truncate font-medium text-ink hover:underline">
                          {t.title}
                        </Link>
                        <span className="block truncate text-xs text-ink-2">
                          <span className="tabular">{t.ticketNumber}</span>
                          {staff && <> · {t.requester.name}</>}
                        </span>
                      </td>
                      <td className="px-3 py-2.5"><StatusBadge status={t.status} /></td>
                      <td className="px-3 py-2.5"><PriorityBadge code={t.priority.code} name={t.priority.name} /></td>
                      <td className="hidden whitespace-nowrap px-3 py-2.5 text-ink-2 lg:table-cell">{t.category.name}</td>
                      <td className="hidden whitespace-nowrap px-3 py-2.5 md:table-cell">{t.assignee?.fullName ?? <span className="text-ink-2">Unassigned</span>}</td>
                      {staff && (
                        <td className="hidden px-3 py-2.5 xl:table-cell">
                          {t.sla ? <SlaState state={resolutionState(t.sla, t.status === 'COMPLETED')} /> : <span className="text-xs text-ink-2">—</span>}
                        </td>
                      )}
                      <td className="whitespace-nowrap px-4 py-2.5 text-right text-ink-2" title={new Date(t.updatedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}>
                        {timeAgo(t.updatedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {tickets.data && tickets.data.total > 0 && (
            <div className="flex items-center justify-between border-t border-line px-4 py-2 text-xs text-ink-2">
              <span className="tabular">
                {formatNumber((page - 1) * PAGE_SIZE + 1)}–{formatNumber(Math.min(page * PAGE_SIZE, tickets.data.total))} of {formatNumber(tickets.data.total)}
              </span>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" aria-label="Previous page" disabled={page <= 1} onClick={() => update({ page: String(page - 1) })} icon={<ChevronLeft className="size-4" />} />
                <Button size="sm" variant="ghost" aria-label="Next page" disabled={page >= tickets.data.totalPages} onClick={() => update({ page: String(page + 1) })} icon={<ChevronRight className="size-4" />} />
              </div>
            </div>
          )}
        </div>
        {statuses.size > 0 && <p className="sr-only">Filtered by {[...statuses].map(statusLabel).join(', ')}</p>}
      </div>
    </div>
  );
}
