import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import express, { type Request, type Response } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { DISPLAY_TIMEZONE } from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { GraphError, type OutboundAttachment } from '../email/graph-client.js';
import { credentialsOf, loadMailbox, ownAddresses, type MailboxRow } from '../email/mailboxes.js';
import { escapeHtml, sanitizeEmailHtml, textToHtml } from '../email/sanitize.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { emailSchema, idParam, parseId, requiredString } from '../lib/validation.js';
import { hasPermission, requireAuth, type AuthContext, type SecureRouter } from '../security/access.js';
import { attachmentProblem, executableContent, HARD_MAX_UPLOAD_BYTES, loadAttachmentPolicy } from '../storage/attachment-policy.js';
import { safeFileName } from '../storage/attachment-store.js';
import { addHistory, isStaffViewer, loadVisibleTicket, lockTicket, resolveTicketRef } from '../services/tickets.js';

/** Graph accepts attachments inline in the send request only up to about 3-4 MB in total. */
const MAX_OUTBOUND_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const MAX_RECIPIENTS = 50;

const recipients = z.array(emailSchema).max(MAX_RECIPIENTS);
const CreateReply = z
  .object({
    type: z.enum(['REPLY', 'REPLY_ALL', 'FORWARD']),
    /** The ticket message being answered or forwarded. Default: the latest message from outside. */
    replyToMessageId: idParam.optional(),
    to: recipients.optional(),
    cc: recipients.optional(),
    bcc: recipients.optional(),
    body: requiredString(50_000),
    attachmentIds: z.array(idParam).max(20).default([]),
  })
  .strict();
const UpdateReply = z
  .object({ to: recipients, cc: recipients, bcc: recipients, body: requiredString(50_000), attachmentIds: z.array(idParam).max(20) })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'No changes supplied');
const SendReply = z.object({ confirm: z.literal(true, { message: 'Sending needs explicit confirmation: { "confirm": true }' }) }).strict();

const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const json = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const dedupe = (list: string[], drop: Set<string>) => [...new Set(list.map((a) => a.toLowerCase()))].filter((a) => !drop.has(a));

/** "RE: [TKT-2026-000001] Subject": one RE/FW prefix and the ticket token, for threading by subject. */
export function outboundSubject(kind: 'REPLY' | 'REPLY_ALL' | 'FORWARD' | 'NEW', base: string, ticketNumber: string): string {
  let subject = base.replace(/\s+/g, ' ').trim();
  const prefix = kind === 'FORWARD' ? 'FW:' : 'RE:';
  if (kind !== 'NEW') {
    subject = subject.replace(/^((re|fw|fwd|aw|wg)\s*:\s*)+/i, '');
    if (!subject.toUpperCase().includes(ticketNumber)) subject = `[${ticketNumber}] ${subject}`;
    return `${prefix} ${subject}`.trim().slice(0, 998);
  }
  return (subject.toUpperCase().includes(ticketNumber) ? subject : `[${ticketNumber}] ${subject}`).slice(0, 998);
}

function quoteBlock(base: RowDataPacket | null): string {
  if (!base) return '';
  const when = new Intl.DateTimeFormat('en-IN', { timeZone: DISPLAY_TIMEZONE, dateStyle: 'medium', timeStyle: 'short' })
    .format(new Date(base.received_at ?? base.sent_at ?? base.created_at));
  const who = base.from_name ? `${base.from_name} <${base.from_email ?? ''}>` : (base.from_email ?? 'the requester');
  return `\n<hr>\n<p>On ${escapeHtml(when)} (IST), ${escapeHtml(who)} wrote:</p>\n<blockquote>${textToHtml(base.body_text ?? '')}</blockquote>`;
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function registerTicketMailRoutes(r: SecureRouter, ctx: AppContext): void {
  const ticketId = (req: Request) => resolveTicketRef(ctx.pool, String(req.params.ref));

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------

  async function defaultMailbox(conn: PoolConnection, ticket: RowDataPacket, base: RowDataPacket | null): Promise<MailboxRow> {
    // Answer from the mailbox the email arrived in, then the ticket's mailbox, then the first configured one.
    const ids = [base?.inbound_mailbox_id, ticket.mailbox_id].filter((v) => v != null).map(Number);
    for (const id of ids) {
      const m = await loadMailbox(conn, id).catch(() => null);
      if (m?.client_secret_enc) return m;
    }
    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT id FROM mailboxes WHERE provider = 'GRAPH' AND client_secret_enc IS NOT NULL ORDER BY id LIMIT 1",
    );
    if (!rows[0]) throw conflict('No mailbox is configured for sending email');
    return loadMailbox(conn, Number(rows[0].id));
  }

  async function loadBase(conn: PoolConnection, ticketIdValue: number, messageId: number | undefined): Promise<RowDataPacket | null> {
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT m.*, e.mailbox_id AS inbound_mailbox_id FROM ticket_messages m
       LEFT JOIN inbound_emails e ON e.id = m.inbound_email_id
       WHERE m.ticket_id = ? ${messageId ? 'AND m.id = ?' : "AND m.direction = 'INBOUND'"}
         AND (m.direction = 'INBOUND' OR m.send_status = 'SENT')
       ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
      messageId ? [ticketIdValue, messageId] : [ticketIdValue],
    );
    if (messageId && !rows[0]) throw badRequest('replyToMessageId is not a received or sent message of this ticket');
    return rows[0] ?? null;
  }

  async function checkAttachments(conn: PoolConnection, ticketIdValue: number, ids: number[]): Promise<number[]> {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT id, size_bytes, scan_status FROM ticket_attachments WHERE ticket_id = ? AND id IN (?) AND deleted_at IS NULL',
      [ticketIdValue, unique],
    );
    if (rows.length !== unique.length) throw badRequest('Some attachments do not belong to this ticket');
    if (rows.some((a) => a.scan_status === 'INFECTED')) throw badRequest('An attachment failed the malware scan and cannot be sent');
    const total = rows.reduce((n, a) => n + Number(a.size_bytes), 0);
    if (total > MAX_OUTBOUND_ATTACHMENT_BYTES) throw badRequest('Attachments on one email are limited to 3 MB in total');
    return unique;
  }

  function canManageDraft(auth: AuthContext, msg: RowDataPacket): boolean {
    return Number(msg.author_user_id) === auth.userId || hasPermission(auth, 'tickets.assign');
  }

  async function replyView(id: number) {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT m.*, a.full_name AS author_name, ap.full_name AS approver_name, mb.email_address AS mailbox_address
       FROM ticket_messages m LEFT JOIN users a ON a.id = m.author_user_id LEFT JOIN users ap ON ap.id = m.approved_by
       LEFT JOIN mailboxes mb ON mb.id = m.mailbox_id WHERE m.id = ?`,
      [id],
    );
    const m = rows[0]!;
    const attIds = json(m.outbound_attachment_ids).map(Number);
    const [atts] = attIds.length
      ? await ctx.pool.query<RowDataPacket[]>('SELECT id, original_filename, size_bytes FROM ticket_attachments WHERE id IN (?)', [attIds])
      : [[] as RowDataPacket[]];
    return {
      id: Number(m.id),
      ticketId: Number(m.ticket_id),
      type: m.message_type,
      status: m.send_status,
      from: { name: m.from_name, email: m.from_email },
      mailbox: m.mailbox_id ? { id: Number(m.mailbox_id), emailAddress: m.mailbox_address } : null,
      to: json(m.to_recipients),
      cc: json(m.cc_recipients),
      bcc: json(m.bcc_recipients),
      subject: m.subject,
      bodyText: m.body_text,
      /** Built by NexTicket from escaped text, so it is safe to show as the send preview. */
      bodyHtml: m.body_html,
      replyToMessageId: m.reply_to_message_id ? Number(m.reply_to_message_id) : null,
      attachments: atts.map((a) => ({ id: Number(a.id), name: a.original_filename, sizeBytes: Number(a.size_bytes) })),
      author: m.author_user_id ? { id: Number(m.author_user_id), fullName: m.author_name } : null,
      approvedBy: m.approved_by ? { id: Number(m.approved_by), fullName: m.approver_name } : null,
      approvedAt: m.approved_at ?? null,
      sentAt: m.sent_at ?? null,
      sendError: m.send_error ?? null,
      createdAt: m.created_at,
      updatedAt: m.updated_at ?? null,
    };
  }

  // ------------------------------------------------------------------------------------------
  // Replies: draft -> explicit approval -> send (Module 06). Nothing is ever sent automatically.
  // ------------------------------------------------------------------------------------------

  r.post('/:ref/replies', { permission: 'tickets.reply_email' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const b = CreateReply.parse(req.body);
    const draftId = await withTransaction(ctx.pool, async (conn) => {
      const ticket = await lockTicket(conn, id, auth);
      const base = await loadBase(conn, id, b.replyToMessageId);
      const mailbox = await defaultMailbox(conn, ticket, base);
      const own = await ownAddresses(conn);

      let to: string[];
      if (b.to) to = b.to;
      else if (b.type === 'FORWARD') throw badRequest('Forwarding needs at least one "to" recipient');
      else if (b.type === 'REPLY') to = [base?.from_email ?? ticket.requester_email];
      else to = [base?.from_email ?? ticket.requester_email, ...json(base?.to_recipients)];
      let cc = b.cc ?? (b.type === 'REPLY_ALL' ? json(base?.cc_recipients) : []);
      const bcc = dedupe(b.bcc ?? [], own);
      to = dedupe(to, own);
      cc = dedupe(cc, new Set([...own, ...to]));
      if (!to.length) throw badRequest('The email needs at least one recipient outside NexTicket\'s own mailboxes');
      if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw badRequest(`At most ${MAX_RECIPIENTS} recipients`);
      const attachmentIds = await checkAttachments(conn, id, b.attachmentIds);

      const subject = outboundSubject(base ? b.type : 'NEW', base?.subject ?? ticket.title, ticket.ticket_number);
      const [ins] = await conn.query<ResultSetHeader>('INSERT INTO ticket_messages SET ?', [
        {
          ticket_id: id,
          direction: 'OUTBOUND',
          message_type: b.type,
          reply_to_message_id: base?.id ?? null,
          mailbox_id: mailbox.id,
          in_reply_to: base?.internet_message_id ?? null,
          conversation_id: base?.conversation_id ?? ticket.email_conversation_id ?? null,
          from_name: mailbox.display_name,
          from_email: mailbox.email_address,
          to_recipients: JSON.stringify(to),
          cc_recipients: JSON.stringify(cc),
          bcc_recipients: JSON.stringify(bcc),
          outbound_attachment_ids: JSON.stringify(attachmentIds),
          subject,
          body_text: b.body,
          body_html: textToHtml(b.body) + quoteBlock(base),
          author_user_id: auth.userId,
          send_status: 'DRAFT',
          created_at: new Date(),
        },
      ]);
      return ins.insertId;
    });
    res.status(201).json(await replyView(draftId));
  });

  /** Loads an outbound message of this ticket that the user may still change. */
  async function lockDraft(conn: PoolConnection, req: Request, auth: AuthContext) {
    const id = await ticketId(req);
    const ticket = await lockTicket(conn, id, auth);
    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT * FROM ticket_messages WHERE id = ? AND ticket_id = ? AND direction = 'OUTBOUND' FOR UPDATE",
      [parseId(req.params.messageId), id],
    );
    const msg = rows[0];
    if (!msg) throw notFound('Reply not found');
    if (!canManageDraft(auth, msg)) throw forbidden('Only the author or a supervisor can change this reply');
    return { ticket, msg, ticketIdValue: id };
  }

  r.patch('/:ref/replies/:messageId', { permission: 'tickets.reply_email' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = UpdateReply.parse(req.body);
    const messageId = await withTransaction(ctx.pool, async (conn) => {
      const { msg, ticketIdValue } = await lockDraft(conn, req, auth);
      if (msg.send_status !== 'DRAFT' && msg.send_status !== 'FAILED') throw conflict('Only drafts and failed replies can be edited');
      const own = await ownAddresses(conn);
      const to = b.to ? dedupe(b.to, own) : json(msg.to_recipients);
      const cc = b.cc ? dedupe(b.cc, new Set([...own, ...to])) : json(msg.cc_recipients);
      const bcc = b.bcc ? dedupe(b.bcc, own) : json(msg.bcc_recipients);
      if (!to.length) throw badRequest('The email needs at least one recipient outside NexTicket\'s own mailboxes');
      if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw badRequest(`At most ${MAX_RECIPIENTS} recipients`);
      const set: Record<string, unknown> = {
        to_recipients: JSON.stringify(to),
        cc_recipients: JSON.stringify(cc),
        bcc_recipients: JSON.stringify(bcc),
        // Any edit withdraws an earlier approval: what is approved is exactly what is sent.
        send_status: 'DRAFT', approved_by: null, approved_at: null, send_error: null,
      };
      if (b.attachmentIds) set.outbound_attachment_ids = JSON.stringify(await checkAttachments(conn, ticketIdValue, b.attachmentIds));
      if (b.body !== undefined) {
        const base = msg.reply_to_message_id ? await loadBase(conn, ticketIdValue, Number(msg.reply_to_message_id)).catch(() => null) : null;
        set.body_text = b.body;
        set.body_html = textToHtml(b.body) + quoteBlock(base);
      }
      await conn.query('UPDATE ticket_messages SET ? WHERE id = ?', [set, msg.id]);
      return Number(msg.id);
    });
    res.json(await replyView(messageId));
  });

  r.delete('/:ref/replies/:messageId', { permission: 'tickets.reply_email' }, async (req, res) => {
    const auth = requireAuth(req);
    await withTransaction(ctx.pool, async (conn) => {
      const { msg } = await lockDraft(conn, req, auth);
      if (msg.send_status !== 'DRAFT' && msg.send_status !== 'FAILED') throw conflict('Only drafts and failed replies can be discarded');
      await conn.query('DELETE FROM ticket_messages WHERE id = ?', [msg.id]);
    });
    res.status(204).end();
  });

  r.get('/:ref/replies/:messageId', { permission: 'tickets.reply_email' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      "SELECT id FROM ticket_messages WHERE id = ? AND ticket_id = ? AND direction = 'OUTBOUND'",
      [parseId(req.params.messageId), id],
    );
    if (!rows[0]) throw notFound('Reply not found');
    res.json(await replyView(Number(rows[0].id)));
  });

  /**
   * Approves and sends. The request must say { confirm: true }: the approval (who, when) is
   * recorded on the message before anything leaves, and the database refuses a QUEUED/SENT
   * outbound message without it. A draft is sent at most once: concurrent sends get 409.
   */
  r.post('/:ref/replies/:messageId/send', { permission: 'tickets.reply_email' }, async (req, res) => {
    const auth = requireAuth(req);
    SendReply.parse(req.body);
    const approved = await withTransaction(ctx.pool, async (conn) => {
      const { msg, ticket } = await lockDraft(conn, req, auth);
      if (msg.send_status !== 'DRAFT' && msg.send_status !== 'FAILED') {
        throw conflict(msg.send_status === 'SENT' ? 'This reply was already sent' : 'This reply is already being sent');
      }
      await conn.query(
        "UPDATE ticket_messages SET send_status = 'QUEUED', approved_by = ?, approved_at = UTC_TIMESTAMP(3), send_error = NULL WHERE id = ?",
        [auth.userId, msg.id],
      );
      return { msg, ticket };
    });
    const { msg, ticket } = approved;

    let fallback = false;
    try {
      const mailbox = await loadMailbox(ctx.pool, Number(msg.mailbox_id));
      const creds = credentialsOf(mailbox, ctx.secrets);
      const attachments: OutboundAttachment[] = [];
      for (const attId of json(msg.outbound_attachment_ids).map(Number)) {
        const [a] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM ticket_attachments WHERE id = ? AND deleted_at IS NULL', [attId]);
        if (!a[0]) throw new HttpError(409, 'CONFLICT', 'An attachment was removed; edit the reply');
        attachments.push({ name: a[0].original_filename, contentType: a[0].mime_type, bytes: await readVerified(a[0]) });
      }
      const mail = {
        to: json(msg.to_recipients), cc: json(msg.cc_recipients), bcc: json(msg.bcc_recipients),
        subject: msg.subject, html: msg.body_html, attachments,
      };
      const [base] = msg.reply_to_message_id
        ? await ctx.pool.query<RowDataPacket[]>(
            `SELECT m.provider_message_id, e.mailbox_id FROM ticket_messages m JOIN inbound_emails e ON e.id = m.inbound_email_id
             WHERE m.id = ?`, [msg.reply_to_message_id])
        : [[] as RowDataPacket[]];
      const original = base[0] && Number(base[0].mailbox_id) === Number(mailbox.id) ? String(base[0].provider_message_id) : null;
      if (original) {
        const action = msg.message_type === 'FORWARD' ? 'forward' : msg.message_type === 'REPLY_ALL' ? 'replyAll' : 'reply';
        try {
          await ctx.graph.replyTo(creds, mailbox.email_address, original, action, mail);
        } catch (err) {
          // The original was deleted or moved in Outlook: send as a new email in the thread
          // (the [TKT-…] subject token still threads replies back to the ticket).
          if (!(err instanceof GraphError && err.kind === 'not_found')) throw err;
          fallback = true;
          await ctx.graph.sendMail(creds, mailbox.email_address, mail);
        }
      } else {
        await ctx.graph.sendMail(creds, mailbox.email_address, mail);
      }
    } catch (err) {
      const message = err instanceof GraphError || err instanceof HttpError ? err.message : 'Sending failed (see server log)';
      if (!(err instanceof GraphError || err instanceof HttpError)) ctx.logger.error({ err, messageId: msg.id }, 'Reply send failed');
      await withTransaction(ctx.pool, async (conn) => {
        await conn.query("UPDATE ticket_messages SET send_status = 'FAILED', send_error = ? WHERE id = ?", [message.slice(0, 1000), msg.id]);
        await addHistory(conn, Number(ticket.id), auth.userId, [{ action: 'reply_failed', internal: true, metadata: { messageId: Number(msg.id), error: message } }]);
      });
      throw new HttpError(502, 'SEND_FAILED', `The email was not sent: ${message}`, { reply: await replyView(Number(msg.id)) });
    }

    await withTransaction(ctx.pool, async (conn) => {
      await conn.query("UPDATE ticket_messages SET send_status = 'SENT', sent_at = UTC_TIMESTAMP(3) WHERE id = ?", [msg.id]);
      // The first reply to the requester is the first response (SLA, Module 12).
      await conn.query('UPDATE tickets SET first_response_at = COALESCE(first_response_at, UTC_TIMESTAMP(3)) WHERE id = ?', [ticket.id]);
      await addHistory(conn, Number(ticket.id), auth.userId, [
        {
          action: 'reply_sent',
          metadata: {
            messageId: Number(msg.id), type: msg.message_type, to: json(msg.to_recipients), cc: json(msg.cc_recipients),
            attachments: json(msg.outbound_attachment_ids).length, ...(fallback ? { sentAsNewEmail: true } : {}),
          },
        },
      ]);
    });
    res.json(await replyView(Number(msg.id)));
  });

  // ------------------------------------------------------------------------------------------
  // View original email (sanitised)
  // ------------------------------------------------------------------------------------------

  r.get('/:ref/messages/:messageId/original', { anyPermission: ['tickets.view_all', 'tickets.view_assigned', 'tickets.view_own'] }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const staff = isStaffViewer(auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT * FROM ticket_messages WHERE id = ? AND ticket_id = ?
       ${staff ? '' : "AND (direction = 'INBOUND' OR (send_status = 'SENT' AND message_type <> 'FORWARD'))"}`,
      [parseId(req.params.messageId), id],
    );
    const m = rows[0];
    if (!m) throw notFound('Message not found');
    const clean = m.body_html ? sanitizeEmailHtml(m.body_html) : null;
    const [inline] = clean?.inlineImageCids.length
      ? await ctx.pool.query<RowDataPacket[]>(
          `SELECT id, content_id FROM ticket_attachments WHERE message_id = ? AND content_id IN (?) AND deleted_at IS NULL
           ${staff ? '' : "AND visibility = 'PUBLIC'"}`,
          [m.id, clean.inlineImageCids],
        )
      : [[] as RowDataPacket[]];
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.json({
      id: Number(m.id),
      direction: m.direction,
      subject: m.subject ?? null,
      from: { name: m.from_name ?? null, email: m.from_email ?? null },
      to: json(m.to_recipients),
      cc: json(m.cc_recipients),
      ...(staff ? { bcc: json(m.bcc_recipients), internetMessageId: m.internet_message_id ?? null } : {}),
      date: m.received_at ?? m.sent_at ?? m.created_at,
      text: m.body_text ?? null,
      html: clean?.html ?? null,
      blockedRemoteImages: clean?.blockedRemoteImages ?? 0,
      inlineImages: inline.map((a) => ({ contentId: a.content_id, attachmentId: Number(a.id) })),
    });
  });

  // ------------------------------------------------------------------------------------------
  // Attachments (Module 17)
  // ------------------------------------------------------------------------------------------

  async function readVerified(a: RowDataPacket): Promise<Buffer> {
    const bytes = await readFile(ctx.storage.resolve(a.storage_key));
    if (createHash('sha256').update(bytes).digest('hex') !== a.sha256) {
      ctx.logger.error({ attachmentId: a.id }, 'Attachment failed its integrity check');
      throw new HttpError(500, 'ATTACHMENT_CORRUPT', 'The stored file does not match its checksum');
    }
    return bytes;
  }

  function attachmentView(a: RowDataPacket, staff: boolean) {
    return {
      id: Number(a.id),
      name: a.original_filename,
      mimeType: a.mime_type,
      sizeBytes: Number(a.size_bytes),
      isInline: !!a.is_inline,
      contentId: a.content_id ?? null,
      messageId: a.message_id ? Number(a.message_id) : null,
      scanStatus: a.scan_status,
      ...(staff ? { visibility: a.visibility, sha256: a.sha256 } : {}),
      uploadedBy: a.uploaded_by ? { id: Number(a.uploaded_by), fullName: a.uploader_name } : null,
      createdAt: a.created_at,
    };
  }

  async function visibleAttachment(req: Request, auth: AuthContext) {
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const staff = isStaffViewer(auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT a.*, u.full_name AS uploader_name FROM ticket_attachments a LEFT JOIN users u ON u.id = a.uploaded_by
       WHERE a.id = ? AND a.ticket_id = ? AND a.deleted_at IS NULL ${staff ? '' : "AND a.visibility = 'PUBLIC'"}`,
      [parseId(req.params.attachmentId), id],
    );
    if (!rows[0]) throw notFound('Attachment not found');
    return { a: rows[0], staff, ticketIdValue: id };
  }

  r.get('/:ref/attachments', { permission: 'attachments.download' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const staff = isStaffViewer(auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT a.*, u.full_name AS uploader_name FROM ticket_attachments a LEFT JOIN users u ON u.id = a.uploaded_by
       WHERE a.ticket_id = ? AND a.deleted_at IS NULL ${staff ? '' : "AND a.visibility = 'PUBLIC'"} ORDER BY a.created_at, a.id`,
      [id],
    );
    res.json({ items: rows.map((a) => attachmentView(a, staff)) });
  });

  r.get('/:ref/attachments/:attachmentId/download', { permission: 'attachments.download' }, async (req, res: Response) => {
    const auth = requireAuth(req);
    const { a } = await visibleAttachment(req, auth);
    if (a.scan_status === 'INFECTED') throw new HttpError(403, 'ATTACHMENT_BLOCKED', 'This file failed the malware scan and cannot be downloaded');
    const bytes = await readVerified(a);
    const inline = req.query.inline === '1' && INLINE_TYPES.has(a.mime_type);
    // Everything else is served as an opaque download so a browser never renders or runs it.
    res.setHeader('Content-Type', inline ? a.mime_type : 'application/octet-stream');
    res.setHeader('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', a.original_filename));
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-NexTicket-Scan-Status', a.scan_status);
    res.setHeader('X-NexTicket-SHA256', a.sha256);
    res.end(bytes);
  });

  r.post(
    '/:ref/attachments',
    { permission: 'attachments.upload' },
    express.raw({ type: 'application/octet-stream', limit: HARD_MAX_UPLOAD_BYTES }),
    async (req, res) => {
      const auth = requireAuth(req);
      if (!req.is('application/octet-stream') || !Buffer.isBuffer(req.body)) {
        throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the file as the request body with Content-Type: application/octet-stream');
      }
      const q = z
        .object({ filename: z.string().min(1).max(500), visibility: z.enum(['PUBLIC', 'INTERNAL']).default('PUBLIC') })
        .parse(req.query);
      const bytes = req.body as Buffer;
      if (bytes.length === 0) throw badRequest('The file is empty');
      const staff = isStaffViewer(auth);
      if (q.visibility === 'INTERNAL' && !staff) throw forbidden('Only support staff can add internal files');
      const name = safeFileName(q.filename);
      const policy = await loadAttachmentPolicy(ctx.settings);
      const problem = attachmentProblem(policy, name, bytes.length);
      if (problem) throw badRequest(`File refused: ${problem}`);
      if (executableContent(bytes)) throw badRequest('File refused: it contains an executable program');

      const id = await ticketId(req);
      const stored = await ctx.storage.put(bytes);
      // Scan now when a scanner is configured: an infected file is refused outright. If the
      // scanner can't be reached the file stays PENDING and the scan worker retries it.
      let scan: { status: 'PENDING' | 'CLEAN'; at: Date | null } = { status: 'PENDING', at: null };
      if (ctx.scanner) {
        const result = await ctx.scanner.scanFile(ctx.storage.resolve(stored.storageKey)).catch((err) => {
          ctx.logger.warn({ source: 'malware-scan', err }, 'Upload could not be scanned now; it will be scanned later');
          return null;
        });
        if (result && !result.clean) {
          await ctx.storage.remove(stored.storageKey).catch(() => undefined);
          ctx.logger.warn({ source: 'malware-scan', ticketId: id, userId: auth.userId, signature: result.signature }, 'Infected upload refused');
          throw new HttpError(422, 'MALWARE_FOUND', 'File refused: the malware scanner found a threat in it');
        }
        if (result) scan = { status: 'CLEAN', at: new Date() };
      }
      try {
        const attId = await withTransaction(ctx.pool, async (conn) => {
          const ticket = await lockTicket(conn, id, auth);
          if (!staff) {
            if (Number(ticket.requester_user_id) !== auth.userId) throw forbidden('You can only add files to tickets you raised');
            if (ticket.status === 'COMPLETED') throw conflict('This ticket is completed; reopen it to add files');
          }
          const [ins] = await conn.query<ResultSetHeader>('INSERT INTO ticket_attachments SET ?', [
            {
              ticket_id: id, uploaded_by: auth.userId, original_filename: name, storage_key: stored.storageKey,
              // The declared type is informational; downloads are served as octet-stream anyway.
              mime_type: String(req.get('x-file-type') ?? 'application/octet-stream').toLowerCase().replace(/[^a-z0-9.+/-]/g, '').slice(0, 127) || 'application/octet-stream',
              size_bytes: stored.sizeBytes, sha256: stored.sha256, visibility: q.visibility, scan_status: scan.status, scanned_at: scan.at,
            },
          ]);
          await conn.query('UPDATE tickets SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id]);
          await addHistory(conn, id, auth.userId, [
            { action: 'attachment_uploaded', internal: q.visibility === 'INTERNAL', metadata: { attachmentId: ins.insertId, name, sizeBytes: stored.sizeBytes } },
          ]);
          return ins.insertId;
        });
        const [rows] = await ctx.pool.query<RowDataPacket[]>(
          'SELECT a.*, u.full_name AS uploader_name FROM ticket_attachments a LEFT JOIN users u ON u.id = a.uploaded_by WHERE a.id = ?',
          [attId],
        );
        res.status(201).json(attachmentView(rows[0]!, staff));
      } catch (err) {
        await ctx.storage.remove(stored.storageKey).catch(() => undefined);
        throw err;
      }
    },
  );

  r.delete('/:ref/attachments/:attachmentId', { permission: 'tickets.edit' }, async (req, res) => {
    const auth = requireAuth(req);
    const { a, ticketIdValue } = await visibleAttachment(req, auth);
    await withTransaction(ctx.pool, async (conn) => {
      await lockTicket(conn, ticketIdValue, auth);
      // Soft delete: the file stays for audit and for emails it was already sent with.
      await conn.query('UPDATE ticket_attachments SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [a.id]);
      await addHistory(conn, ticketIdValue, auth.userId, [
        { action: 'attachment_removed', internal: a.visibility === 'INTERNAL', metadata: { attachmentId: Number(a.id), name: a.original_filename } },
      ]);
    });
    res.status(204).end();
  });
}
