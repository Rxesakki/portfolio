import type { TicketStatus } from '@nexticket/shared';
import { cx } from './ui';

/** Spec colours: Open red, In Progress orange, Waiting yellow, Completed green, Reopened blue. Always shown with the label. */
const STATUS: Record<TicketStatus, { label: string; dot: string; tint: string }> = {
  OPEN: { label: 'Open', dot: 'bg-[#dc3c3d]', tint: 'bg-[#dc3c3d]/10 text-[#b3261e] dark:text-[#f28b82]' },
  IN_PROGRESS: { label: 'In Progress', dot: 'bg-[#f47230]', tint: 'bg-[#f47230]/12 text-[#a8430e] dark:text-[#f6a06c]' },
  WAITING_FOR_RESPONSE: { label: 'Waiting', dot: 'bg-[#f2a600]', tint: 'bg-[#f2a600]/15 text-[#8a5a00] dark:text-[#f5c451]' },
  COMPLETED: { label: 'Completed', dot: 'bg-[#0aac23]', tint: 'bg-[#0aac23]/12 text-[#006c10] dark:text-[#53c556]' },
  REOPENED: { label: 'Reopened', dot: 'bg-[#257de0]', tint: 'bg-[#257de0]/12 text-[#1757ac] dark:text-[#84b9f3]' },
};

export const statusLabel = (s: TicketStatus) => STATUS[s].label;

export function StatusBadge({ status, className }: { status: TicketStatus; className?: string }) {
  const s = STATUS[status];
  return (
    <span className={cx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', s.tint, className)}>
      <span className={cx('size-1.5 rounded-full', s.dot)} aria-hidden />
      {s.label}
    </span>
  );
}

const PRIORITY: Record<string, string> = {
  CRITICAL: 'text-[#b3261e] dark:text-[#f28b82]',
  HIGH: 'text-[#a8430e] dark:text-[#f6a06c]',
  MEDIUM: 'text-ink',
  LOW: 'text-ink-2',
};
const BARS: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };

/** Signal-strength bars plus the word, so priority never relies on colour. */
export function PriorityBadge({ code, name }: { code: string; name: string }) {
  const level = BARS[code] ?? 0;
  return (
    <span className={cx('inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium', PRIORITY[code])}>
      <span className="flex h-3 items-end gap-px" aria-hidden>
        {[1, 2, 3, 4].map((i) => (
          <span key={i} className={cx('w-[3px] rounded-[1px]', i <= level ? 'bg-current' : 'bg-current/20')} style={{ height: `${i * 25}%` }} />
        ))}
      </span>
      {name}
    </span>
  );
}
