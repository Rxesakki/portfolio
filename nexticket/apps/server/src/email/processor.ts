import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { senderVerified } from './sender-auth.js';
import type { Logger } from 'pino';
import { parseTicketNumber } from '@nexticket/shared';
import { withTransaction } from '../db/pool.js';
import { allocateTicketNumber } from '../db/ticket-sequence.js';
import { categorize, loadCategoryRules } from '../services/categorize.js';
import type { SettingsService } from '../services/settings.js';
import { addHistory, categoryId, priorityId, type HistoryEntry } from '../services/tickets.js';
import { attachmentProblem, executableContent, loadAttachmentPolicy } from '../storage/attachment-policy.js';
import { AttachmentStore, safeFileName, type StoredFile } from '../storage/attachment-store.js';
import { evaluateFilters, type FilterRule } from './filters.js';
import { GraphError, type GraphClient, type GraphCredentials, type GraphMessageContent } from './graph-client.js';
import { htmlToText, normaliseText, stripQuotedReply } from './html.js';
import type { MailboxRow } from './mailboxes.js';

/** Attempts before a failing email is left for an administrator to retry by hand. */
export const MAX_ATTEMPTS = 5;
/** Emails turned into tickets per sync run; the rest wait for the next run. */
export const MAX_PER_RUN = 100;
const MAX_ATTACHMENTS = 50;
const MAX_DESCRIPTION = 60_000;
const MAX_STORED_HTML = 4_000_000;
const TICKET_TOKEN = /\bTKT-\d{4}-\d{6,}\b/i;
const MESSAGE_ID = /<[^<>\s]{1,500}>/g;

const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.length > n ? s.slice(0, n) : s);

export interface ProcessCounts {
  ticketsCreated: number;
  messagesAppended: number;
  filtered: number;
  failed: number;
  morePending: boolean;
}

interface LedgerRow extends RowDataPacket {
  id: number;
  provider_message_id: string;
  internet_message_id: string | null;
  conversation_id: string | null;
  processing_status: 'PENDING' | 'FAILED';
  attempts: number;
  received_at: Date;
}

interface Sender {
  email: string;
  name: string;
  userId: number | null;
  departmentId: number | null;
  isStaff: boolean;
  /** Exchange vouched for the From address (see sender-auth.ts). */
  verified: boolean;
}

interface SavedAttachment extends StoredFile {
  name: string;
  mimeType: string;
  isInline: boolean;
  contentId: string | null;
  providerId: string;
}

/** Message-IDs referenced by a reply (In-Reply-To first, then References, newest first). */
export function referencedIds(headers: Map<string, string>): string[] {
  const ids: string[] = [];
  for (const h of [headers.get('in-reply-to') ?? '', ...(headers.get('references') ?? '').split(/\s+/).reverse()]) {
    for (const m of h.match(MESSAGE_ID) ?? []) if (!ids.includes(m)) ids.push(m);
  }
  return ids.slice(0, 50);
}

/** Ticket number mentioned in a subject, e.g. "RE: [TKT-2026-000123] Printer". */
export function subjectTicketNumber(subject: string | null): string | null {
  const m = TICKET_TOKEN.exec(subject ?? '');
  return m && parseTicketNumber(m[0].toUpperCase()) ? m[0].toUpperCase() : null;
}

function bodyText(type: 'html' | 'text', content: string): string {
  return type === 'html' ? htmlToText(content) : normaliseText(content);
}

/**
 * Turns PENDING ledger emails into tickets (Module 04) or appends them to an existing ticket.
 *
 * Threading, first match wins: In-Reply-To / References pointing at a message we know, the ticket
 * number in the subject, then the Outlook conversation within the same mailbox. A match is used
 * only when the sender already takes part in that ticket (requester, someone on an earlier message,
 * or support staff); otherwise a new ticket is opened, so nobody can push text into another
 * person's ticket by quoting its number.
 *
 * Effects of a requester's reply: a WAITING ticket goes back to IN_PROGRESS; a COMPLETED ticket is
 * reopened within the requester reopen window, otherwise a new ticket is opened that refers to it.
 *
 * Runs inside the mailbox's sync lock, so one email is never processed twice at the same time; the
 * ledger row is re-checked under a row lock in the same transaction that writes the ticket.
 */
export class EmailProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly graph: GraphClient,
    private readonly store: AttachmentStore,
    private readonly settings: SettingsService,
    private readonly logger: Logger,
  ) {}

  async processMailbox(
    mailbox: MailboxRow,
    creds: GraphCredentials,
    rules: FilterRule[],
    own: Set<string>,
    skipIds: readonly number[] = [],
    heartbeat: () => Promise<void> = async () => {},
  ): Promise<ProcessCounts> {
    const counts: ProcessCounts = { ticketsCreated: 0, messagesAppended: 0, filtered: 0, failed: 0, morePending: false };
    const [rows] = await this.pool.query<LedgerRow[]>(
      `SELECT id, provider_message_id, internet_message_id, conversation_id, processing_status, attempts, received_at
       FROM inbound_emails
       WHERE mailbox_id = ? AND (processing_status = 'PENDING' OR (processing_status = 'FAILED' AND attempts < ?))
         AND id NOT IN (?)
       ORDER BY received_at, id LIMIT ?`,
      [mailbox.id, MAX_ATTEMPTS, skipIds.length ? skipIds : [0], MAX_PER_RUN + 1],
    );
    if (rows.length > MAX_PER_RUN) {
      counts.morePending = true;
      rows.pop();
    }
    for (const row of rows) {
      const outcome = await this.processOne(mailbox, creds, row, rules, own);
      if (outcome === 'created') counts.ticketsCreated++;
      else if (outcome === 'appended') counts.messagesAppended++;
      else if (outcome === 'filtered') counts.filtered++;
      else if (outcome === 'failed') counts.failed++;
      await heartbeat(); // keeps the mailbox lock while a long batch runs
    }
    return counts;
  }

  private async fail(row: LedgerRow, message: string, final = false): Promise<'failed'> {
    await this.pool.query(
      `UPDATE inbound_emails SET processing_status = 'FAILED', attempts = ?, last_error = ? WHERE id = ? AND processing_status IN ('PENDING','FAILED')`,
      [final ? MAX_ATTEMPTS : Number(row.attempts) + 1, clip(message, 1000), row.id],
    );
    return 'failed';
  }

  private async processOne(
    mailbox: MailboxRow,
    creds: GraphCredentials,
    row: LedgerRow,
    rules: FilterRule[],
    own: Set<string>,
  ): Promise<'created' | 'appended' | 'filtered' | 'failed' | 'skipped'> {
    let content: GraphMessageContent;
    try {
      content = await this.graph.getMessageContent(creds, mailbox.email_address, row.provider_message_id);
    } catch (err) {
      if (err instanceof GraphError && (err.kind === 'auth' || err.kind === 'forbidden')) throw err;
      if (err instanceof GraphError && err.kind === 'not_found') {
        return this.fail(row, 'The email is no longer in the mailbox (deleted or moved before it was processed)', true);
      }
      return this.fail(row, err instanceof GraphError ? err.message : 'Could not read the email');
    }

    // Emails whose headers couldn't be read at sync time were never filtered: do it now.
    if (row.processing_status === 'FAILED') {
      const verdict = evaluateFilters({ senderEmail: content.message.from?.address ?? null, subject: content.message.subject, headers: content.headers }, rules, own);
      if (!verdict.accept) {
        await this.pool.query(
          "UPDATE inbound_emails SET processing_status = 'FILTERED', filter_reason = ?, last_error = NULL, processed_at = UTC_TIMESTAMP(3) WHERE id = ?",
          [clip(verdict.reason, 255), row.id],
        );
        return 'filtered';
      }
    }

    const saved: SavedAttachment[] = [];
    const skipped: { name: string; reason: string }[] = [];
    try {
      if (content.message.hasAttachments) await this.downloadAttachments(mailbox, creds, row, saved, skipped);
    } catch (err) {
      await this.removeFiles(saved);
      if (err instanceof GraphError && (err.kind === 'auth' || err.kind === 'forbidden')) throw err;
      return this.fail(row, err instanceof GraphError ? `Attachment download failed: ${err.message}` : 'Attachment could not be stored');
    }

    try {
      return await withTransaction(this.pool, async (conn) => {
        const [locked] = await conn.query<RowDataPacket[]>('SELECT processing_status FROM inbound_emails WHERE id = ? FOR UPDATE', [row.id]);
        const status = locked[0]?.processing_status;
        if (status !== 'PENDING' && status !== 'FAILED') return 'skipped' as const;
        return this.writeTicket(conn, mailbox, row, content, saved, skipped);
      }).then(async (outcome) => {
        if (outcome === 'skipped') await this.removeFiles(saved);
        return outcome;
      });
    } catch (err) {
      await this.removeFiles(saved);
      this.logger.error({ err, inboundEmailId: row.id }, 'Could not turn email into a ticket');
      return this.fail(row, 'Could not save the ticket (see server log)');
    }
  }

  private async removeFiles(files: StoredFile[]): Promise<void> {
    await Promise.all(files.map((f) => this.store.remove(f.storageKey).catch(() => undefined)));
  }

  private async downloadAttachments(
    mailbox: MailboxRow,
    creds: GraphCredentials,
    row: LedgerRow,
    saved: SavedAttachment[],
    skipped: { name: string; reason: string }[],
  ): Promise<void> {
    const policy = await loadAttachmentPolicy(this.settings);
    const list = await this.graph.listAttachments(creds, mailbox.email_address, row.provider_message_id);
    for (const [n, a] of list.entries()) {
      const name = safeFileName(a.name);
      if (n >= MAX_ATTACHMENTS) { skipped.push({ name, reason: `more than ${MAX_ATTACHMENTS} attachments` }); continue; }
      if (a.kind !== 'file') { skipped.push({ name, reason: a.kind === 'item' ? 'attached email or calendar item' : 'cloud link' }); continue; }
      const before = attachmentProblem(policy, name, a.size);
      if (before) { skipped.push({ name, reason: before }); continue; }
      const file = await this.graph.getFileAttachment(creds, mailbox.email_address, row.provider_message_id, a.id);
      if (file.kind !== 'file') { skipped.push({ name, reason: 'not a file' }); continue; }
      const after = attachmentProblem(policy, name, file.bytes.length);
      if (after) { skipped.push({ name, reason: after }); continue; }
      if (executableContent(file.bytes)) { skipped.push({ name, reason: 'executable program content' }); continue; }
      const stored = await this.store.put(file.bytes);
      saved.push({
        ...stored, name, providerId: a.id, isInline: a.isInline, contentId: file.contentId,
        mimeType: clip((a.contentType ?? 'application/octet-stream').toLowerCase().replace(/[^a-z0-9.+/-]/g, ''), 127) || 'application/octet-stream',
      });
    }
  }

  private async sender(conn: PoolConnection, content: GraphMessageContent): Promise<Sender> {
    const email = (content.message.from?.address ?? '').toLowerCase();
    const [u] = await conn.query<RowDataPacket[]>(
      `SELECT u.id, u.full_name, u.department_id, u.status,
              EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                      WHERE ur.user_id = u.id AND r.code IN ('IT_ENGINEER','SUPER_ADMIN')) AS staff
       FROM users u WHERE u.email = ? AND u.deleted_at IS NULL`,
      [email],
    );
    const user = u[0];
    // An unauthenticated From address could be anyone's: it is never treated as a staff member,
    // a participant of an existing ticket, or a user account (the mail becomes a new ticket).
    const verified = !(await this.settings.get('email.require_verified_sender', true)) || senderVerified(content.headers, email);
    return {
      email,
      name: clip(content.message.from?.name || user?.full_name || email.split('@')[0] || email, 150)!,
      userId: user && verified ? Number(user.id) : null,
      departmentId: verified ? (user?.department_id ?? null) : null,
      isStaff: verified && !!user && user.status === 'ACTIVE' && !!Number(user.staff),
      verified,
    };
  }

  /** Candidate ticket ids, best first. */
  private async threadCandidates(conn: PoolConnection, mailbox: MailboxRow, content: GraphMessageContent): Promise<number[]> {
    const out: number[] = [];
    const push = (rows: RowDataPacket[]) => rows.forEach((r) => !out.includes(Number(r.ticket_id)) && out.push(Number(r.ticket_id)));

    const refs = referencedIds(content.headers);
    if (refs.length) {
      const [byRef] = await conn.query<RowDataPacket[]>(
        `SELECT ticket_id FROM (
           SELECT m.ticket_id, m.created_at AS at FROM ticket_messages m WHERE m.internet_message_id IN (?)
           UNION ALL
           SELECT t.id, t.created_at FROM tickets t WHERE t.email_message_id IN (?)
         ) x ORDER BY at DESC`,
        [refs, refs],
      );
      push(byRef);
    }
    const number = subjectTicketNumber(content.message.subject);
    if (number) {
      const [byNumber] = await conn.query<RowDataPacket[]>('SELECT id AS ticket_id FROM tickets WHERE ticket_number = ?', [number]);
      push(byNumber);
    }
    if (content.message.conversationId) {
      const [byConversation] = await conn.query<RowDataPacket[]>(
        `SELECT ticket_id FROM (
           SELECT t.id AS ticket_id, t.created_at AS at FROM tickets t WHERE t.mailbox_id = ? AND t.email_conversation_id = ?
           UNION ALL
           SELECT m.ticket_id, m.created_at FROM ticket_messages m JOIN inbound_emails e ON e.id = m.inbound_email_id
           WHERE e.mailbox_id = ? AND e.conversation_id = ?
         ) x ORDER BY at DESC LIMIT 5`,
        [mailbox.id, content.message.conversationId, mailbox.id, content.message.conversationId],
      );
      push(byConversation);
    }
    return out;
  }

  /** Is the sender already part of this ticket's conversation? */
  private async isParticipant(conn: PoolConnection, ticketId: number, sender: Sender): Promise<boolean> {
    if (!sender.verified) return false;
    if (sender.isStaff) return true;
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT 1 FROM tickets t WHERE t.id = ? AND (t.requester_email = ? OR (? IS NOT NULL AND t.requester_user_id = ?))
       UNION ALL
       SELECT 1 FROM ticket_messages m WHERE m.ticket_id = ?
         AND (m.from_email = ? OR JSON_CONTAINS(m.to_recipients, JSON_QUOTE(?)) OR JSON_CONTAINS(m.cc_recipients, JSON_QUOTE(?)))
       LIMIT 1`,
      [ticketId, sender.email, sender.userId, sender.userId, ticketId, sender.email, sender.email, sender.email],
    );
    return rows.length > 0;
  }

  private async writeTicket(
    conn: PoolConnection,
    mailbox: MailboxRow,
    row: LedgerRow,
    content: GraphMessageContent,
    saved: SavedAttachment[],
    skipped: { name: string; reason: string }[],
  ): Promise<'created' | 'appended'> {
    const sender = await this.sender(conn, content);
    const fullText = bodyText(content.bodyType, content.body);
    const newText = content.uniqueBody !== null ? bodyText(content.uniqueBodyType, content.uniqueBody) : stripQuotedReply(fullText);

    let target: RowDataPacket | null = null;
    let unverified: number | null = null;
    for (const id of await this.threadCandidates(conn, mailbox, content)) {
      if (await this.isParticipant(conn, id, sender)) {
        const [t] = await conn.query<RowDataPacket[]>('SELECT * FROM tickets WHERE id = ? FOR UPDATE', [id]);
        target = t[0] ?? null;
        break;
      }
      unverified ??= id;
    }

    let related: RowDataPacket | null = null;
    if (target && target.status === 'COMPLETED' && !sender.isStaff) {
      const days = await this.settings.getNumber('tickets.requester_reopen_days', 7);
      const completed = target.completed_at as Date | null;
      if (!completed || Date.now() > completed.getTime() + days * 86_400_000) {
        related = target; // too old to reopen: the reply starts a new ticket that points back
        target = null;
      }
    }

    // A reply keeps only its new text (quoted history removed); the full email stays in body_html.
    const messageId = target
      ? await this.insertMessage(conn, Number(target.id), 'REQUESTER_REPLY', row, content, sender, newText || fullText)
      : null;

    let ticketId: number;
    let outcome: 'created' | 'appended';
    if (target) {
      ticketId = Number(target.id);
      outcome = 'appended';
      const history: HistoryEntry[] = [
        { action: 'email_received', internal: sender.isStaff, metadata: { messageId, inboundEmailId: row.id, from: sender.email, staff: sender.isStaff } },
      ];
      const set: Record<string, unknown> = {};
      if (!sender.isStaff && target.status === 'WAITING_FOR_RESPONSE') {
        Object.assign(set, { status: 'IN_PROGRESS', waiting_reason: null, follow_up_at: null });
        history.push({ action: 'status_changed', field: 'status', oldValue: 'WAITING_FOR_RESPONSE', newValue: 'IN_PROGRESS', metadata: { automatic: true, cause: 'requester_email' } });
      } else if (!sender.isStaff && target.status === 'COMPLETED') {
        Object.assign(set, {
          status: 'REOPENED', completed_at: null, resolution_minutes: null, resolution_notes: null,
          reopened_count: Number(target.reopened_count) + 1, last_reopened_at: new Date(),
        });
        history.push({
          action: 'status_changed', field: 'status', oldValue: 'COMPLETED', newValue: 'REOPENED',
          metadata: {
            automatic: true, cause: 'requester_email',
            previousCompletedAt: (target.completed_at as Date | null)?.toISOString() ?? null,
            previousResolutionNotes: target.resolution_notes ?? null,
          },
        });
      }
      if (Object.keys(set).length) await conn.query('UPDATE tickets SET ?, row_version = row_version + 1 WHERE id = ?', [set, ticketId]);
      else await conn.query('UPDATE tickets SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [ticketId]);
      await addHistory(conn, ticketId, null, history);
      await this.insertAttachments(conn, ticketId, messageId, saved, skipped);
    } else {
      ticketId = await this.createTicket(conn, mailbox, row, content, sender, fullText, related, unverified);
      outcome = 'created';
      const firstMessage = await this.insertMessage(conn, ticketId, 'ORIGINAL', row, content, sender, fullText);
      await this.insertAttachments(conn, ticketId, firstMessage, saved, skipped);
    }

    await conn.query(
      `UPDATE inbound_emails SET processing_status = ?, ticket_id = ?, last_error = NULL, processed_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [outcome === 'created' ? 'TICKET_CREATED' : 'APPENDED_TO_TICKET', ticketId, row.id],
    );
    return outcome;
  }

  private async createTicket(
    conn: PoolConnection,
    mailbox: MailboxRow,
    row: LedgerRow,
    content: GraphMessageContent,
    sender: Sender,
    text: string,
    related: RowDataPacket | null,
    unverified: number | null,
  ): Promise<number> {
    const m = content.message;
    const title = clip((m.subject ?? '').replace(/\s+/g, ' ').trim() || '(no subject)', 500)!;
    const description = text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION)}\n\n[Truncated: the full email is in the conversation.]` : text || null;
    const priorityCode = await this.settings.get<string>('tickets.default_priority', 'MEDIUM');
    const categoryCode = categorize(`${title}\n${text.slice(0, 20_000)}`, await loadCategoryRules(conn)) ?? (await this.settings.get<string>('tickets.default_category', 'OTHER'));
    // Received time is the ticket's created time (Module 04), and decides the ticket year.
    const createdAt = new Date(row.received_at);
    const ticketNumber = await allocateTicketNumber(conn, createdAt);
    const [ins] = await conn.query<ResultSetHeader>('INSERT INTO tickets SET ?', [
      {
        ticket_number: ticketNumber,
        title,
        description,
        status: 'OPEN',
        priority_id: await priorityId(conn, priorityCode),
        category_id: await categoryId(conn, categoryCode),
        category_source: 'AUTO',
        source: 'EMAIL',
        requester_user_id: sender.userId,
        requester_name: sender.name,
        requester_email: sender.email,
        department_id: sender.departmentId,
        created_by: null,
        mailbox_id: mailbox.id,
        email_conversation_id: clip(m.conversationId, 255),
        email_message_id: clip(m.internetMessageId, 512),
        created_at: createdAt,
      },
    ]);
    await addHistory(conn, ins.insertId, null, [
      {
        action: 'created',
        newValue: ticketNumber,
        metadata: {
          source: 'EMAIL', inboundEmailId: row.id, mailbox: mailbox.email_address, priority: priorityCode, category: categoryCode,
          ...(related ? { relatedTicket: related.ticket_number, reason: 'reply to a ticket completed outside the reopen window' } : {}),
          ...(unverified ? { unverifiedThreadTicketId: unverified } : {}),
          ...(sender.verified ? {} : { senderVerified: false }),
        },
      },
    ]);
    return ins.insertId;
  }

  private async insertMessage(
    conn: PoolConnection,
    ticketId: number,
    type: 'ORIGINAL' | 'REQUESTER_REPLY',
    row: LedgerRow,
    content: GraphMessageContent,
    sender: Sender,
    text: string,
  ): Promise<number> {
    const m = content.message;
    const [ins] = await conn.query<ResultSetHeader>('INSERT INTO ticket_messages SET ?', [
      {
        ticket_id: ticketId,
        direction: 'INBOUND',
        message_type: type,
        inbound_email_id: row.id,
        provider_message_id: clip(m.id, 255),
        internet_message_id: clip(m.internetMessageId, 512),
        in_reply_to: clip(content.headers.get('in-reply-to')?.trim() || null, 512),
        conversation_id: clip(m.conversationId, 255),
        from_name: clip(sender.name, 255),
        from_email: clip(sender.email, 254),
        sender_verified: sender.verified ? 1 : 0,
        to_recipients: JSON.stringify(m.to.map((r) => r.address)),
        cc_recipients: JSON.stringify(m.cc.map((r) => r.address)),
        subject: clip(m.subject, 998),
        body_html: content.bodyType === 'html' && content.body.length <= MAX_STORED_HTML ? content.body : null,
        body_text: text,
        importance: m.importance,
        categories: JSON.stringify(m.categories),
        author_user_id: sender.userId,
        send_status: 'RECEIVED',
        received_at: new Date(row.received_at),
        created_at: new Date(),
      },
    ]);
    return ins.insertId;
  }

  private async insertAttachments(
    conn: PoolConnection,
    ticketId: number,
    messageId: number | null,
    saved: SavedAttachment[],
    skipped: { name: string; reason: string }[],
  ): Promise<void> {
    if (saved.length) {
      await conn.query(
        `INSERT INTO ticket_attachments (ticket_id, message_id, uploaded_by, original_filename, storage_key, mime_type, size_bytes,
                                         sha256, is_inline, content_id, provider_attachment_id, visibility, scan_status) VALUES ?`,
        [saved.map((a) => [ticketId, messageId, null, a.name, a.storageKey, a.mimeType, a.sizeBytes, a.sha256, a.isInline ? 1 : 0, a.contentId, clip(a.providerId, 255), 'PUBLIC', 'PENDING'])],
      );
    }
    const history: HistoryEntry[] = [];
    if (saved.length) history.push({ action: 'attachments_added', metadata: { count: saved.length, names: saved.map((a) => a.name).slice(0, 20) } });
    if (skipped.length) history.push({ action: 'attachments_skipped', internal: true, metadata: { skipped: skipped.slice(0, 50) } });
    await addHistory(conn, ticketId, null, history);
  }
}

