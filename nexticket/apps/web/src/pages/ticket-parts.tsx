import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Eye, Lock, Paperclip, ShieldAlert, Upload } from 'lucide-react';
import type { TicketStatus } from '@nexticket/shared';
import { api, ApiError, saveBlob } from '../lib/api';
import { formatBytes, formatDateTime, timeAgo } from '../lib/format';
import type { Assignee, Attachment, HistoryEntry, Message, Note, OriginalEmail, Reply, TicketDetail } from '../lib/types';
import { StatusBadge } from '../components/badges';
import { Button, Card, cx, Dialog, EmptyState, ErrorState, Field, InlineError, Input, Segmented, Select, Spinner, Textarea } from '../components/ui';

export const ticketKey = (ref: string) => ['ticket', ref] as const;

function useInvalidateTicket(ref: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ticketKey(ref) });
    void qc.invalidateQueries({ queryKey: ['tickets'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
  };
}

// ---------------------------------------------------------------------------------------------
// Status changes
// ---------------------------------------------------------------------------------------------

const ACTION_LABEL: Record<TicketStatus, (from: TicketStatus) => string> = {
  IN_PROGRESS: (from) => (from === 'WAITING_FOR_RESPONSE' ? 'Resume work' : 'Start work'),
  WAITING_FOR_RESPONSE: () => 'Wait for response',
  COMPLETED: () => 'Mark completed',
  REOPENED: () => 'Reopen',
  OPEN: () => 'Back to queue',
};

export function StatusActions({ ticket, refKey }: { ticket: TicketDetail; refKey: string }) {
  const [dialog, setDialog] = useState<TicketStatus | null>(null);
  const invalidate = useInvalidateTicket(refKey);
  const change = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post<TicketDetail>(`/tickets/${ticket.id}/status`, { ...body, rowVersion: ticket.rowVersion }),
    onSuccess: () => {
      setDialog(null);
      invalidate();
    },
  });
  const order: TicketStatus[] = ['IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED', 'REOPENED', 'OPEN'];
  const allowed = order.filter((s) => ticket.allowedActions.statusChanges.includes(s));
  if (!allowed.length) return null;

  return (
    <>
      {allowed.map((s) =>
        s === 'IN_PROGRESS' ? (
          <Button key={s} variant="primary" busy={change.isPending && !dialog} onClick={() => change.mutate({ status: s })}>
            {ACTION_LABEL[s](ticket.status)}
          </Button>
        ) : (
          <Button key={s} variant={s === 'COMPLETED' ? 'primary' : 'secondary'} onClick={() => { change.reset(); setDialog(s); }}>
            {ACTION_LABEL[s](ticket.status)}
          </Button>
        ),
      )}
      {!dialog && change.error && <span className="basis-full"><InlineError error={change.error} /></span>}
      {dialog && <StatusDialog status={dialog} busy={change.isPending} error={change.error} onClose={() => setDialog(null)} onSubmit={(b) => change.mutate({ status: dialog, ...b })} />}
    </>
  );
}

function StatusDialog({ status, busy, error, onClose, onSubmit }: { status: TicketStatus; busy: boolean; error: unknown; onClose: () => void; onSubmit: (b: Record<string, unknown>) => void }) {
  const [text, setText] = useState('');
  const [followUp, setFollowUp] = useState('');
  const spec = {
    WAITING_FOR_RESPONSE: { title: 'Wait for response', field: 'Waiting for', key: 'waitingReason', required: true, button: 'Set waiting' },
    COMPLETED: { title: 'Mark completed', field: 'Resolution', key: 'resolutionNotes', required: true, button: 'Mark completed' },
    REOPENED: { title: 'Reopen ticket', field: 'Reason', key: 'reason', required: true, button: 'Reopen' },
    OPEN: { title: 'Back to queue', field: 'Reason', key: 'reason', required: false, button: 'Move to queue' },
    IN_PROGRESS: { title: '', field: '', key: '', required: false, button: '' },
  }[status];

  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit({
      ...(text.trim() ? { [spec.key]: text.trim() } : {}),
      ...(status === 'WAITING_FOR_RESPONSE' && followUp ? { followUpAt: new Date(followUp).toISOString() } : {}),
    });
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={spec.title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="status-form" busy={busy} disabled={spec.required && !text.trim()}>
            {spec.button}
          </Button>
        </>
      }
    >
      <form id="status-form" onSubmit={submit} className="flex flex-col gap-4">
        <Field label={spec.field}>{(id) => <Textarea id={id} value={text} onChange={(e) => setText(e.target.value)} required={spec.required} autoFocus rows={4} />}</Field>
        {status === 'WAITING_FOR_RESPONSE' && (
          <Field label="Follow up on">{(id) => <Input id={id} type="datetime-local" value={followUp} onChange={(e) => setFollowUp(e.target.value)} />}</Field>
        )}
        <InlineError error={error} />
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Assign / transfer
// ---------------------------------------------------------------------------------------------

export function AssignButton({ ticket, refKey, mode }: { ticket: TicketDetail; refKey: string; mode: 'assign' | 'transfer' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>{mode === 'assign' ? (ticket.assignee ? 'Reassign' : 'Assign') : 'Transfer'}</Button>
      {open && <AssignDialog ticket={ticket} refKey={refKey} mode={mode} onClose={() => setOpen(false)} />}
    </>
  );
}

function AssignDialog({ ticket, refKey, mode, onClose }: { ticket: TicketDetail; refKey: string; mode: 'assign' | 'transfer'; onClose: () => void }) {
  const people = useQuery({ queryKey: ['assignees'], queryFn: () => api.get<{ items: Assignee[] }>('/tickets/assignees') });
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const invalidate = useInvalidateTicket(refKey);
  const save = useMutation({
    mutationFn: () =>
      api.post(`/tickets/${ticket.id}/${mode}`, {
        assigneeId: to === 'none' ? null : Number(to),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        rowVersion: ticket.rowVersion,
      }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  const options = (people.data?.items ?? []).filter((p) => p.id !== ticket.assignee?.id);
  return (
    <Dialog
      open
      onClose={onClose}
      title={mode === 'assign' ? 'Assign ticket' : 'Transfer ticket'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={save.isPending} disabled={!to || (mode === 'transfer' && !reason.trim())} onClick={() => save.mutate()}>
            {mode === 'assign' ? 'Assign' : 'Transfer'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Assign to">
          {(id) => (
            <Select id={id} value={to} onChange={(e) => setTo(e.target.value)} autoFocus>
              <option value="" disabled>Choose an engineer</option>
              {mode === 'assign' && ticket.assignee && <option value="none">Nobody (unassign)</option>}
              {options.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.fullName} · {p.openTickets} open{p.maxOpenTickets ? ` / ${p.maxOpenTickets}` : ''}{p.isAvailable ? '' : ' · away'}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={mode === 'transfer' ? 'Reason' : 'Reason (optional)'}>{(id) => <Textarea id={id} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
        <InlineError error={save.error ?? people.error} />
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Conversation
// ---------------------------------------------------------------------------------------------

const TYPE_LABEL: Record<Message['type'], string> = {
  ORIGINAL: 'Email', REQUESTER_REPLY: 'Email reply', REPLY: 'Reply', REPLY_ALL: 'Reply all', FORWARD: 'Forward', PORTAL: 'Added in portal',
};

export function Conversation({ ticket, refKey, staff }: { ticket: TicketDetail; refKey: string; staff: boolean }) {
  const messages = useQuery({ queryKey: [...ticketKey(refKey), 'messages'], queryFn: () => api.get<{ items: Message[] }>(`/tickets/${ticket.id}/messages`) });
  const [original, setOriginal] = useState<number | null>(null);
  const [review, setReview] = useState<number | null>(null);

  return (
    <div className="flex flex-col gap-4">
      {ticket.description && (
        <article className="rounded-lg border border-line bg-surface p-4">
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{ticket.description}</p>
        </article>
      )}
      {messages.isPending ? (
        <Spinner />
      ) : messages.isError ? (
        <ErrorState error={messages.error} onRetry={() => void messages.refetch()} />
      ) : (
        messages.data.items.map((m) => {
          const draft = m.sendStatus === 'DRAFT' || m.sendStatus === 'FAILED';
          const emailed = m.type !== 'PORTAL' && !draft;
          return (
            <article key={m.id} className={cx('rounded-lg border bg-surface p-4', m.direction === 'OUTBOUND' ? 'border-accent/30' : 'border-line', draft && 'border-dashed')}>
              <header className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
                <span className="text-sm font-medium text-ink">{m.direction === 'OUTBOUND' ? (m.author?.fullName ?? m.from.name) : (m.from.name ?? m.from.email)}</span>
                {m.senderVerified === false && (
                  // A display name proves nothing here: show the address and say it wasn't verified.
                  <span className="inline-flex items-center gap-1 font-medium text-danger" title="Email security checks couldn't confirm this message really came from this address">
                    <ShieldAlert className="size-3.5" aria-hidden />
                    Sender not verified{m.from.name && m.from.email ? ` (${m.from.email})` : ''}
                  </span>
                )}
                <span>{TYPE_LABEL[m.type]}</span>
                {m.to.length > 0 && <span className="truncate">to {m.to.join(', ')}{m.cc.length ? `, cc ${m.cc.join(', ')}` : ''}</span>}
                <span className="ml-auto" title={formatDateTime(m.at)}>{timeAgo(m.at)}</span>
              </header>
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{m.bodyText}</p>
              <footer className="mt-3 flex items-center gap-2">
                {draft && (
                  <>
                    <span className={cx('text-xs font-medium', m.sendStatus === 'FAILED' ? 'text-danger' : 'text-ink-2')}>
                      {m.sendStatus === 'FAILED' ? 'Not sent' : 'Draft'}
                    </span>
                    {staff && <Button size="sm" variant="primary" onClick={() => setReview(m.id)}>Review and send</Button>}
                  </>
                )}
                {emailed && (
                  <Button size="sm" variant="ghost" icon={<Eye className="size-3.5" />} onClick={() => setOriginal(m.id)}>
                    View original
                  </Button>
                )}
              </footer>
            </article>
          );
        })
      )}
      {ticket.allowedActions.replyByEmail && <ReplyComposer ticket={ticket} refKey={refKey} onDrafted={setReview} />}
      {ticket.allowedActions.addInformation && <AddInformation ticket={ticket} refKey={refKey} />}
      {original !== null && <OriginalEmailDialog ticketId={ticket.id} messageId={original} onClose={() => setOriginal(null)} />}
      {review !== null && <ReviewReplyDialog ticket={ticket} refKey={refKey} replyId={review} onClose={() => setReview(null)} />}
    </div>
  );
}

/**
 * Document for a sandboxed email frame. Emails are designed for a light background; declaring
 * the colour scheme stops a dark app theme from leaking in (white text on a white frame).
 */
function emailDoc(html: string): string {
  return `<!doctype html><html><head><meta name="color-scheme" content="light"><base target="_blank"><style>:root{color-scheme:light}body{margin:12px;background:#fff;color:#191919;font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}img{max-width:100%;height:auto}blockquote{margin:8px 0 8px 4px;padding-left:10px;border-left:3px solid #ddd;color:#555}</style></head><body>${html}</body></html>`;
}

function splitEmails(s: string): string[] {
  return s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
}

function ReplyComposer({ ticket, refKey, onDrafted }: { ticket: TicketDetail; refKey: string; onDrafted: (id: number) => void }) {
  const [type, setType] = useState<'REPLY' | 'REPLY_ALL' | 'FORWARD'>('REPLY');
  const [to, setTo] = useState('');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<number[]>([]);
  const attachments = useQuery({ queryKey: [...ticketKey(refKey), 'attachments'], queryFn: () => api.get<{ items: Attachment[] }>(`/tickets/${ticket.id}/attachments`) });
  const invalidate = useInvalidateTicket(refKey);
  const draft = useMutation({
    mutationFn: () =>
      api.post<Reply>(`/tickets/${ticket.id}/replies`, {
        type, body, attachmentIds: files, ...(type === 'FORWARD' ? { to: splitEmails(to) } : {}),
      }),
    onSuccess: (r) => {
      setBody('');
      setTo('');
      setFiles([]);
      invalidate();
      onDrafted(r.id);
    },
  });
  const sendable = (attachments.data?.items ?? []).filter((a) => !a.isInline && a.scanStatus !== 'INFECTED');

  return (
    <Card title="Reply by email">
      <form onSubmit={(e) => { e.preventDefault(); draft.mutate(); }} className="flex flex-col gap-3">
        <div><Segmented label="Reply type" value={type} onChange={setType} options={[{ value: 'REPLY', label: 'Reply' }, { value: 'REPLY_ALL', label: 'Reply all' }, { value: 'FORWARD', label: 'Forward' }]} /></div>
        {type === 'FORWARD' && <Field label="To">{(id) => <Input id={id} value={to} onChange={(e) => setTo(e.target.value)} placeholder="name@company.com" required />}</Field>}
        <Field label="Message">{(id) => <Textarea id={id} rows={5} value={body} onChange={(e) => setBody(e.target.value)} required />}</Field>
        {sendable.length > 0 && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-xs font-medium text-ink-2">Attach</legend>
            {sendable.map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={files.includes(a.id)} onChange={(e) => setFiles(e.target.checked ? [...files, a.id] : files.filter((x) => x !== a.id))} />
                {a.name} <span className="text-xs text-ink-2">{formatBytes(a.sizeBytes)}</span>
              </label>
            ))}
          </fieldset>
        )}
        <InlineError error={draft.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" busy={draft.isPending} disabled={!body.trim() || (type === 'FORWARD' && !to.trim())}>
            Review before sending
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** The explicit confirmation step: recipients, subject and the exact email are shown before Send. */
function ReviewReplyDialog({ ticket, refKey, replyId, onClose }: { ticket: TicketDetail; refKey: string; replyId: number; onClose: () => void }) {
  const reply = useQuery({ queryKey: ['reply', replyId], queryFn: () => api.get<Reply>(`/tickets/${ticket.id}/replies/${replyId}`) });
  const invalidate = useInvalidateTicket(refKey);
  const qc = useQueryClient();
  const send = useMutation({
    mutationFn: () => api.post<Reply>(`/tickets/${ticket.id}/replies/${replyId}/send`, { confirm: true }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: () => {
      invalidate();
      void qc.invalidateQueries({ queryKey: ['reply', replyId] });
    },
  });
  const discard = useMutation({
    mutationFn: () => api.delete(`/tickets/${ticket.id}/replies/${replyId}`),
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  const r = reply.data;
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="Send this email?"
      footer={
        r && (
          <>
            <Button variant="ghost" busy={discard.isPending} onClick={() => discard.mutate()} className="mr-auto">Discard</Button>
            <Button onClick={onClose}>Keep as draft</Button>
            <Button variant="primary" busy={send.isPending} onClick={() => send.mutate()}>Send email</Button>
          </>
        )
      }
    >
      {reply.isPending ? (
        <Spinner />
      ) : reply.isError || !r ? (
        <ErrorState error={reply.error} />
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          <dl className="grid grid-cols-[4rem_1fr] gap-x-3 gap-y-1">
            <dt className="text-ink-2">To</dt><dd className="break-words">{r.to.join(', ')}</dd>
            {r.cc.length > 0 && <><dt className="text-ink-2">Cc</dt><dd className="break-words">{r.cc.join(', ')}</dd></>}
            {r.bcc.length > 0 && <><dt className="text-ink-2">Bcc</dt><dd className="break-words">{r.bcc.join(', ')}</dd></>}
            <dt className="text-ink-2">Subject</dt><dd className="break-words">{r.subject}</dd>
            {r.attachments.length > 0 && <><dt className="text-ink-2">Files</dt><dd>{r.attachments.map((a) => a.name).join(', ')}</dd></>}
          </dl>
          {r.sendError && <InlineError error={new ApiError(502, 'SEND_FAILED', `Last attempt failed: ${r.sendError}`)} />}
          <iframe title="Email preview" sandbox="" srcDoc={emailDoc(r.bodyHtml)} className="h-72 w-full rounded-md border border-line bg-white" />
          <InlineError error={send.error ?? discard.error} />
        </div>
      )}
    </Dialog>
  );
}

function AddInformation({ ticket, refKey }: { ticket: TicketDetail; refKey: string }) {
  const [body, setBody] = useState('');
  const invalidate = useInvalidateTicket(refKey);
  const add = useMutation({
    mutationFn: () => api.post(`/tickets/${ticket.id}/messages`, { body }),
    onSuccess: () => {
      setBody('');
      invalidate();
    },
  });
  return (
    <Card title="Add information">
      <form onSubmit={(e) => { e.preventDefault(); add.mutate(); }} className="flex flex-col gap-3">
        <Textarea aria-label="Information for the support team" rows={4} value={body} onChange={(e) => setBody(e.target.value)} required />
        <InlineError error={add.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" busy={add.isPending} disabled={!body.trim()}>Send</Button>
        </div>
      </form>
    </Card>
  );
}

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

/** Sanitised on the server; shown in a sandboxed frame (no scripts, no same-origin access). */
function OriginalEmailDialog({ ticketId, messageId, onClose }: { ticketId: number; messageId: number; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['original', ticketId, messageId],
    queryFn: async () => {
      const mail = await api.get<OriginalEmail>(`/tickets/${ticketId}/messages/${messageId}/original`);
      let html = mail.html;
      if (html) {
        for (const img of mail.inlineImages) {
          const data = await api.download(`/tickets/${ticketId}/attachments/${img.attachmentId}/download?inline=1`).then(blobToDataUrl).catch(() => '');
          html = html.split(`cid:${img.contentId}`).join(data);
        }
      }
      return { ...mail, html };
    },
  });
  const m = q.data;
  return (
    <Dialog open wide onClose={onClose} title={m?.subject || 'Original email'}>
      {q.isPending ? (
        <Spinner />
      ) : q.isError || !m ? (
        <ErrorState error={q.error} />
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          <dl className="grid grid-cols-[4rem_1fr] gap-x-3 gap-y-1">
            <dt className="text-ink-2">From</dt><dd className="break-words">{m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email}</dd>
            {m.to.length > 0 && <><dt className="text-ink-2">To</dt><dd className="break-words">{m.to.join(', ')}</dd></>}
            {m.cc.length > 0 && <><dt className="text-ink-2">Cc</dt><dd className="break-words">{m.cc.join(', ')}</dd></>}
            <dt className="text-ink-2">Date</dt><dd>{formatDateTime(m.date)}</dd>
          </dl>
          {m.blockedRemoteImages > 0 && <p className="text-xs text-ink-2">{m.blockedRemoteImages} remote image{m.blockedRemoteImages > 1 ? 's' : ''} blocked</p>}
          {m.html ? (
            <iframe title="Original email" sandbox="" srcDoc={emailDoc(m.html)} className="h-[60vh] w-full rounded-md border border-line bg-white" />
          ) : (
            <pre className="whitespace-pre-wrap break-words rounded-md bg-surface-2 p-3 font-sans">{m.text}</pre>
          )}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Notes and history
// ---------------------------------------------------------------------------------------------

export function Notes({ ticket, refKey }: { ticket: TicketDetail; refKey: string }) {
  const notes = useQuery({ queryKey: [...ticketKey(refKey), 'notes'], queryFn: () => api.get<{ items: Note[] }>(`/tickets/${ticket.id}/notes`) });
  const [body, setBody] = useState('');
  const qc = useQueryClient();
  const add = useMutation({
    mutationFn: () => api.post(`/tickets/${ticket.id}/notes`, { body }),
    onSuccess: () => {
      setBody('');
      void qc.invalidateQueries({ queryKey: ticketKey(refKey) });
    },
  });
  return (
    <div className="flex flex-col gap-3">
      <p className="flex items-center gap-1.5 text-xs text-ink-2"><Lock className="size-3.5" aria-hidden /> Not visible to the requester</p>
      {notes.isPending ? <Spinner /> : notes.isError ? <ErrorState error={notes.error} /> : notes.data.items.length === 0 ? null : (
        <ul className="flex flex-col gap-3">
          {notes.data.items.map((n) => (
            <li key={n.id} className="rounded-lg border border-line bg-surface-2/50 p-3">
              <p className="mb-1 text-xs text-ink-2"><span className="font-medium text-ink">{n.author?.fullName ?? 'Unknown'}</span> · {formatDateTime(n.createdAt)}</p>
              <p className="whitespace-pre-wrap break-words text-sm">{n.body}</p>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={(e) => { e.preventDefault(); add.mutate(); }} className="flex flex-col gap-2">
        <Textarea aria-label="Internal note" rows={3} value={body} onChange={(e) => setBody(e.target.value)} required />
        <InlineError error={add.error} />
        <div className="flex justify-end"><Button type="submit" busy={add.isPending} disabled={!body.trim()}>Add note</Button></div>
      </form>
    </div>
  );
}

const FIELD_LABEL: Record<string, string> = { title: 'subject', description: 'description', priority: 'priority', category: 'category', department: 'department' };

function describe(h: HistoryEntry): React.ReactNode {
  const md = (h.metadata ?? {}) as Record<string, unknown>;
  switch (h.action) {
    case 'created': return md.source === 'EMAIL' ? 'Created from email' : 'Created the ticket';
    case 'updated': return h.field === 'description' ? 'Edited the description' : `Changed ${FIELD_LABEL[h.field ?? ''] ?? h.field} from ${h.oldValue ?? 'none'} to ${h.newValue ?? 'none'}`;
    case 'status_changed':
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          {h.oldValue && <StatusBadge status={h.oldValue as TicketStatus} />}→{h.newValue && <StatusBadge status={h.newValue as TicketStatus} />}
          {typeof md.reason === 'string' && <span className="text-ink-2">“{md.reason}”</span>}
          {typeof md.waitingReason === 'string' && <span className="text-ink-2">“{md.waitingReason}”</span>}
        </span>
      );
    case 'assigned': return `Assigned to ${String(md.toName ?? 'an engineer')}`;
    case 'reassigned': return `Reassigned to ${String(md.toName ?? 'an engineer')}`;
    case 'unassigned': return 'Unassigned';
    case 'transferred': return `Transferred to ${String(md.toName ?? 'an engineer')}${md.reason ? ` — “${String(md.reason)}”` : ''}`;
    case 'note_added': return 'Added an internal note';
    case 'requester_responded': return 'Added information';
    case 'email_received': return md.staff ? 'Replied from Outlook' : 'Email received';
    case 'reply_sent': return `Sent an email to ${(md.to as string[] | undefined)?.join(', ') ?? 'the requester'}`;
    case 'reply_failed': return 'Email could not be sent';
    case 'attachments_added': return `Attached ${String(md.count)} file${md.count === 1 ? '' : 's'} from email`;
    case 'attachments_skipped': return `Skipped ${(md.skipped as unknown[] | undefined)?.length ?? 0} email attachment(s)`;
    case 'attachment_uploaded': return `Uploaded ${String(md.name ?? 'a file')}`;
    case 'attachment_removed': return `Removed ${String(md.name ?? 'a file')}`;
    default: return h.action.replace(/_/g, ' ');
  }
}

export function History({ ticket, refKey }: { ticket: TicketDetail; refKey: string }) {
  const q = useQuery({ queryKey: [...ticketKey(refKey), 'history'], queryFn: () => api.get<{ items: HistoryEntry[] }>(`/tickets/${ticket.id}/history`) });
  if (q.isPending) return <Spinner />;
  if (q.isError) return <ErrorState error={q.error} />;
  return (
    <ol className="flex flex-col">
      {[...q.data.items].reverse().map((h) => (
        <li key={h.id} className="flex gap-3 border-l border-line py-2 pl-4 text-sm">
          <div className="min-w-0 flex-1">
            <p className="text-ink">{describe(h)}</p>
            <p className="mt-0.5 text-xs text-ink-2">
              {h.actor?.fullName ?? 'System'} · {formatDateTime(h.createdAt)}
              {h.isInternal && <> · <Lock className="inline size-3" aria-label="Internal" /></>}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------------------------

export function Attachments({ ticket, refKey, staff }: { ticket: TicketDetail; refKey: string; staff: boolean }) {
  const q = useQuery({ queryKey: [...ticketKey(refKey), 'attachments'], queryFn: () => api.get<{ items: Attachment[] }>(`/tickets/${ticket.id}/attachments`) });
  const input = useRef<HTMLInputElement>(null);
  const [internal, setInternal] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const invalidate = useInvalidateTicket(refKey);
  const upload = useMutation({
    mutationFn: (file: File) => api.upload(`/tickets/${ticket.id}/attachments?filename=${encodeURIComponent(file.name)}${internal ? '&visibility=INTERNAL' : ''}`, file),
    onSuccess: () => invalidate(),
    onError: setError,
  });
  useEffect(() => setError(null), [ticket.id]);

  async function download(a: Attachment) {
    setError(null);
    try {
      saveBlob(await api.download(`/tickets/${ticket.id}/attachments/${a.id}/download`), a.name);
    } catch (err) {
      setError(err);
    }
  }

  const files = (q.data?.items ?? []).filter((a) => !a.isInline);
  return (
    <Card
      title={<span className="flex items-center gap-1.5"><Paperclip className="size-4" aria-hidden /> Files</span>}
      actions={
        ticket.allowedActions.uploadAttachment && (
          <>
            {staff && (
              <label className="flex items-center gap-1.5 text-xs text-ink-2">
                <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal
              </label>
            )}
            <input
              ref={input}
              type="file"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) upload.mutate(f);
                e.target.value = '';
              }}
            />
            <Button size="sm" icon={<Upload className="size-3.5" />} busy={upload.isPending} onClick={() => { setError(null); input.current?.click(); }}>
              Upload
            </Button>
          </>
        )
      }
      bodyClassName="p-0"
    >
      {q.isPending ? <Spinner /> : files.length === 0 ? <EmptyState title="No files" /> : (
        <ul className="divide-y divide-line">
          {files.map((a) => (
            <li key={a.id} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{a.name}</p>
                <p className="text-xs text-ink-2">
                  {formatBytes(a.sizeBytes)} · {a.uploadedBy?.fullName ?? 'From email'} · {timeAgo(a.createdAt)}
                  {a.visibility === 'INTERNAL' && <> · <span className="font-medium">Internal</span></>}
                </p>
              </div>
              {a.scanStatus === 'INFECTED' ? (
                <span className="text-xs font-medium text-danger">Blocked: failed virus scan</span>
              ) : (
                <Button size="sm" variant="ghost" aria-label={`Download ${a.name}`} icon={<Download className="size-4" />} onClick={() => void download(a)} />
              )}
            </li>
          ))}
        </ul>
      )}
      {error ? <div className="p-3"><InlineError error={error} /></div> : null}
    </Card>
  );
}
