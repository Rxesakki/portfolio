import { useState } from 'react';
import { useNavigate } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, CheckCircle2, Clock, MessageSquare, RotateCcw, UserPlus } from 'lucide-react';
import { api, qs } from '../lib/api';
import { timeAgo, formatDateTime } from '../lib/format';
import type { AppNotification, Paged } from '../lib/types';
import { PageHeader } from '../components/layout';
import { Button, cx, EmptyState, ErrorState, Segmented, Skeleton } from '../components/ui';

const ICON: Record<string, typeof Bell> = {
  TICKET_CREATED: Bell,
  TICKET_ASSIGNED: UserPlus,
  TICKET_REASSIGNED: UserPlus,
  TICKET_STATUS_CHANGED: Clock,
  REQUESTER_RESPONSE: MessageSquare,
  SLA_APPROACHING: Clock,
  SLA_BREACHED: AlertTriangle,
  TICKET_COMPLETED: CheckCircle2,
  TICKET_REOPENED: RotateCcw,
};

export const unreadKey = ['notifications', 'unread'] as const;

/** Unread count for the menu badge; refreshed every 30 seconds and when the window regains focus. */
export function useUnreadCount(enabled: boolean) {
  return useQuery({
    queryKey: unreadKey,
    queryFn: () => api.get<{ unread: number }>('/notifications/unread-count'),
    enabled,
    refetchInterval: 30_000,
  });
}

export function NotificationsPage() {
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [page, setPage] = useState(1);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const list = useQuery({
    queryKey: ['notifications', filter, page],
    queryFn: () => api.get<Paged<AppNotification>>(`/notifications${qs({ unread: filter === 'unread' ? 'true' : undefined, page, pageSize: 30 })}`),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['notifications'] });
  const readAll = useMutation({ mutationFn: () => api.post('/notifications/read-all'), onSuccess: refresh });

  async function open(n: AppNotification) {
    if (!n.isRead) {
      await api.post(`/notifications/${n.id}/read`).catch(() => undefined);
      refresh();
    }
    // Only in-app paths: never an external or protocol-relative address.
    if (n.link && n.link.startsWith('/') && !n.link.startsWith('//')) navigate(n.link);
  }

  return (
    <div className="pb-10">
      <PageHeader
        title="Notifications"
        actions={
          <>
            <Segmented label="Show" value={filter} onChange={(v) => { setFilter(v); setPage(1); }} options={[{ value: 'all', label: 'All' }, { value: 'unread', label: 'Unread' }]} />
            <Button busy={readAll.isPending} onClick={() => readAll.mutate()}>Mark all read</Button>
          </>
        }
      />
      <div className="px-6">
        <div className="overflow-hidden rounded-lg border border-line bg-surface">
          {list.isPending ? (
            <div className="flex flex-col gap-2 p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.items.length === 0 ? (
            <EmptyState title={filter === 'unread' ? 'No unread notifications' : 'No notifications yet'} />
          ) : (
            <ul className="divide-y divide-line">
              {list.data.items.map((n) => {
                const Icon = ICON[n.type] ?? Bell;
                return (
                  <li key={n.id}>
                    <button type="button" onClick={() => void open(n)} className={cx('flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-surface-2/60', !n.isRead && 'bg-accent/5')}>
                      <Icon className={cx('mt-0.5 size-4 shrink-0', n.type === 'SLA_BREACHED' ? 'text-danger' : 'text-ink-2')} aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className={cx('block text-sm', !n.isRead && 'font-semibold')}>{n.title}</span>
                        {n.body && <span className="block truncate text-xs text-ink-2">{n.body}</span>}
                      </span>
                      <span className="shrink-0 text-xs text-ink-2" title={formatDateTime(n.createdAt)}>{timeAgo(n.createdAt)}</span>
                      {!n.isRead && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-accent" aria-label="Unread" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {list.data && list.data.totalPages > 1 && (
            <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2 text-xs text-ink-2">
              <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>Newer</Button>
              <Button size="sm" variant="ghost" disabled={page >= list.data.totalPages} onClick={() => setPage(page + 1)}>Older</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
