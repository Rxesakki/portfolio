import type { Request } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import {
  CATEGORY_CODES,
  PRIORITY_CODES,
  TICKET_SOURCES,
  TICKET_STATUSES,
  type TicketStatus,
} from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { allocateTicketNumber } from '../db/ticket-sequence.js';
import { badRequest, conflict, forbidden } from '../lib/errors.js';
import { cleanString, csvEnum, emailSchema, idParam, istDate, paged, paginationSchema, requiredString } from '../lib/validation.js';
import { hasPermission, requireAuth, type AuthContext, type SecureRouter } from '../security/access.js';
import { categorize, loadCategoryRules } from '../services/categorize.js';
import {
  addHistory,
  allowedActions,
  categoryId,
  checkVersion,
  isAssignableRole,
  isStaffViewer,
  listAssignees,
  listTickets,
  loadVisibleTicket,
  lockTicket,
  priorityId,
  requireAssignee,
  resolutionMinutes,
  resolveTicketRef,
  statusChangeProblem,
  statusCounts,
  toTicketView,
  type HistoryEntry,
} from '../services/tickets.js';

// Text fields keep newlines and tabs; other control characters are stripped by cleanString.
const titleSchema = requiredString(500);
const descriptionSchema = cleanString(60_000);
const rowVersion = z.number().int().positive();

const CreateBody = z.object({
  title: titleSchema,
  description: descriptionSchema.optional(),
  priority: z.enum(PRIORITY_CODES).optional(),
  category: z.enum(CATEGORY_CODES).optional(),
  /** Raise the ticket for someone else (staff only). Omit to raise it for yourself. */
  requester: z
    .union([
      z.object({ userId: idParam }).strict(),
      z.object({ name: requiredString(150), email: emailSchema }).strict(),
    ])
    .optional(),
  assigneeId: idParam.optional(),
  departmentId: idParam.optional(),
});

const UpdateBody = z
  .object({
    rowVersion,
    title: titleSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    priority: z.enum(PRIORITY_CODES).optional(),
    category: z.enum(CATEGORY_CODES).optional(),
    departmentId: idParam.nullable().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'No changes supplied');

const AssignBody = z.object({
  assigneeId: idParam.nullable(),
  reason: cleanString(1000).optional(),
  rowVersion: rowVersion.optional(),
});

const TransferBody = z.object({
  assigneeId: idParam,
  reason: requiredString(1000),
  rowVersion: rowVersion.optional(),
});

const followUpSchema = z.iso
  .datetime({ offset: true })
  .transform((s) => new Date(s))
  .refine((d) => d.getTime() > Date.now() - 60_000, 'must be in the future')
  .refine((d) => d.getTime() < Date.now() + 366 * 86_400_000, 'must be within a year');

const StatusBody = z.discriminatedUnion('status', [
  z.object({ status: z.literal('IN_PROGRESS'), rowVersion: rowVersion.optional() }),
  z.object({ status: z.literal('OPEN'), reason: cleanString(1000).optional(), rowVersion: rowVersion.optional() }),
  z.object({
    status: z.literal('WAITING_FOR_RESPONSE'),
    waitingReason: requiredString(500),
    followUpAt: followUpSchema.optional(),
    rowVersion: rowVersion.optional(),
  }),
  z.object({ status: z.literal('COMPLETED'), resolutionNotes: requiredString(10_000), rowVersion: rowVersion.optional() }),
  z.object({ status: z.literal('REOPENED'), reason: requiredString(1000), rowVersion: rowVersion.optional() }),
]);

const NoteBody = z.object({ body: requiredString(20_000) });
const MessageBody = z.object({ body: requiredString(20_000) });

const ListQuery = paginationSchema.extend({
  status: csvEnum(TICKET_STATUSES).optional(),
  priority: csvEnum(PRIORITY_CODES).optional(),
  category: csvEnum(CATEGORY_CODES).optional(),
  source: z.enum(TICKET_SOURCES).optional(),
  assignee: z.union([z.enum(['me', 'none']), idParam]).optional(),
  requesterId: idParam.optional(),
  departmentId: idParam.optional(),
  scope: z.enum(['assigned', 'own']).optional(),
  q: cleanString(200).optional(),
  createdFrom: istDate.optional(),
  /** Inclusive: tickets created on this IST date are included. */
  createdTo: istDate.transform((d) => new Date(d.getTime() + 86_400_000)).optional(),
  followUpDue: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  overdue: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  sort: z.enum(['created', 'updated', 'priority', 'status', 'number']).default('created'),
  order: z.enum(['asc', 'desc']).default('desc'),
});

const VIEW_ANY = ['tickets.view_all', 'tickets.view_assigned', 'tickets.view_own'] as const;

export function registerTicketRoutes(r: SecureRouter, ctx: AppContext): void {
  const reopenDays = () => ctx.settings.getNumber('tickets.requester_reopen_days', 7);

  async function detail(id: number, auth: AuthContext) {
    // Staff see live SLA figures: recompute before reading (cheap: one ticket).
    if (isStaffViewer(auth)) await ctx.sla.computeTicket(id).catch((err) => ctx.logger.error({ err, ticketId: id }, 'SLA refresh failed'));
    const t = await loadVisibleTicket(ctx.pool, id, auth);
    return { ...toTicketView(t, auth, true), allowedActions: allowedActions(auth, t, await reopenDays()) };
  }

  const ticketId = (req: Request) => resolveTicketRef(ctx.pool, String(req.params.ref));

  // --- Queue -------------------------------------------------------------------------------

  r.get('/', { anyPermission: VIEW_ANY }, async (req, res) => {
    const auth = requireAuth(req);
    const f = ListQuery.parse(req.query);
    if (f.createdFrom && f.createdTo && f.createdFrom >= f.createdTo) throw badRequest('createdFrom must be on or before createdTo');
    const { items, total } = await listTickets(ctx.pool, auth, f);
    res.json(paged(items, total, f.page, f.pageSize));
  });

  r.get('/summary', { anyPermission: VIEW_ANY }, async (req, res) => {
    res.json({ byStatus: await statusCounts(ctx.pool, requireAuth(req)) });
  });

  r.get('/assignees', { anyPermission: ['tickets.assign', 'tickets.transfer'] }, async (_req, res) => {
    res.json({ items: await listAssignees(ctx.pool) });
  });

  // --- Create ------------------------------------------------------------------------------

  r.post('/', { permission: 'tickets.create' }, async (req, res) => {
    const auth = requireAuth(req);
    const body = CreateBody.parse(req.body);
    const staff = hasPermission(auth, 'tickets.edit');
    if (body.requester && !staff) throw forbidden('Only support staff can raise tickets for other people');
    if (body.priority && !staff) throw forbidden('Priority is set by the support team');
    if (body.departmentId && !staff) throw forbidden('Department is set by the support team');
    if (body.assigneeId && !hasPermission(auth, 'tickets.assign')) throw forbidden('You cannot assign tickets');

    const now = new Date();
    const id = await withTransaction(ctx.pool, async (conn) => {
      // Requester: yourself, an existing user, or an outside contact (linked if the email matches a user).
      let requester: { userId: number | null; name: string; email: string; departmentId: number | null };
      if (!body.requester) {
        const [me] = await conn.query<RowDataPacket[]>('SELECT department_id FROM users WHERE id = ?', [auth.userId]);
        requester = { userId: auth.userId, name: auth.fullName, email: auth.email, departmentId: me[0]?.department_id ?? null };
      } else if ('userId' in body.requester) {
        const [u] = await conn.query<RowDataPacket[]>(
          'SELECT id, full_name, email, department_id FROM users WHERE id = ? AND deleted_at IS NULL',
          [body.requester.userId],
        );
        if (!u[0]) throw badRequest('Requester user does not exist');
        requester = { userId: Number(u[0].id), name: u[0].full_name, email: u[0].email, departmentId: u[0].department_id ?? null };
      } else {
        const [u] = await conn.query<RowDataPacket[]>(
          'SELECT id, department_id FROM users WHERE email = ? AND deleted_at IS NULL',
          [body.requester.email],
        );
        requester = {
          userId: u[0] ? Number(u[0].id) : null,
          name: body.requester.name,
          email: body.requester.email,
          departmentId: u[0]?.department_id ?? null,
        };
      }

      const priorityCode = body.priority ?? (await ctx.settings.get<string>('tickets.default_priority', 'MEDIUM'));
      let categoryCode: string | undefined = body.category;
      if (!categoryCode) {
        categoryCode =
          categorize(`${body.title}\n${body.description ?? ''}`, await loadCategoryRules(conn)) ??
          (await ctx.settings.get<string>('tickets.default_category', 'OTHER'));
      }
      const assignee = body.assigneeId ? await requireAssignee(conn, body.assigneeId) : null;
      const departmentId = body.departmentId ?? requester.departmentId;
      const ticketNumber = await allocateTicketNumber(conn, now);

      let ins: ResultSetHeader;
      try {
        [ins] = await conn.query<ResultSetHeader>('INSERT INTO tickets SET ?', [
          {
            ticket_number: ticketNumber,
            title: body.title,
            description: body.description || null,
            status: 'OPEN',
            priority_id: await priorityId(conn, priorityCode),
            category_id: await categoryId(conn, categoryCode),
            category_source: body.category ? 'MANUAL' : 'AUTO',
            source: body.requester || staff ? 'MANUAL' : 'PORTAL',
            requester_user_id: requester.userId,
            requester_name: requester.name,
            requester_email: requester.email,
            department_id: departmentId,
            assigned_to: assignee?.id ?? null,
            assigned_at: assignee ? now : null,
            created_by: auth.userId,
            created_at: now,
          },
        ]);
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2') throw badRequest('Department does not exist');
        throw err;
      }
      const history: HistoryEntry[] = [
        { action: 'created', newValue: ticketNumber, metadata: { source: body.requester || staff ? 'MANUAL' : 'PORTAL', priority: priorityCode, category: categoryCode } },
      ];
      if (assignee) history.push({ action: 'assigned', field: 'assigned_to', newValue: assignee.id, internal: true, metadata: { toName: assignee.fullName } });
      await addHistory(conn, ins.insertId, auth.userId, history);
      return ins.insertId;
    });
    res.status(201).json(await detail(id, auth));
  });

  // --- Read --------------------------------------------------------------------------------

  r.get('/:ref', { anyPermission: VIEW_ANY }, async (req, res) => {
    const auth = requireAuth(req);
    res.json(await detail(await ticketId(req), auth));
  });

  r.get('/:ref/history', { anyPermission: ['tickets.history_view', 'tickets.history_view_own'] }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const t = await loadVisibleTicket(ctx.pool, id, auth);
    const full = hasPermission(auth, 'tickets.history_view');
    if (!full && Number(t.requester_user_id) !== auth.userId) throw forbidden();
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT h.id, h.action, h.field_name, h.old_value, h.new_value, h.is_internal, h.metadata, h.created_at,
              h.actor_user_id, u.full_name AS actor_name
       FROM ticket_history h LEFT JOIN users u ON u.id = h.actor_user_id
       WHERE h.ticket_id = ? ${full ? '' : 'AND h.is_internal = 0'}
       ORDER BY h.created_at, h.id`,
      [id],
    );
    res.json({
      items: rows.map((h) => ({
        id: Number(h.id),
        action: h.action,
        field: h.field_name ?? null,
        oldValue: h.old_value ?? null,
        newValue: h.new_value ?? null,
        ...(full ? { isInternal: !!h.is_internal } : {}),
        metadata: h.metadata ?? null,
        actor: h.actor_user_id ? { id: Number(h.actor_user_id), fullName: h.actor_name } : null,
        createdAt: h.created_at,
      })),
    });
  });

  // --- Edit --------------------------------------------------------------------------------

  r.patch('/:ref', { permission: 'tickets.edit' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const body = UpdateBody.parse(req.body);
    await withTransaction(ctx.pool, async (conn) => {
      const t = await lockTicket(conn, id, auth);
      checkVersion(t, body.rowVersion);
      const set: Record<string, unknown> = {};
      const history: HistoryEntry[] = [];
      const change = (field: string, column: string, oldValue: unknown, newValue: unknown, stored: unknown = newValue) => {
        if ((oldValue ?? null) === (newValue ?? null)) return;
        set[column] = stored;
        history.push({ action: 'updated', field, oldValue: oldValue as string | null, newValue: newValue as string | null });
      };
      if (body.title !== undefined) change('title', 'title', t.title, body.title);
      if (body.description !== undefined) change('description', 'description', t.description, body.description || null);
      if (body.priority !== undefined && body.priority !== t.priority_code) {
        change('priority', 'priority_id', t.priority_code, body.priority, await priorityId(conn, body.priority));
      }
      if (body.category !== undefined && body.category !== t.category_code) {
        change('category', 'category_id', t.category_code, body.category, await categoryId(conn, body.category));
        set.category_source = 'MANUAL';
      }
      if (body.departmentId !== undefined) {
        change('department', 'department_id', t.department_id == null ? null : Number(t.department_id), body.departmentId);
      }
      if (history.length === 0) return;
      try {
        await conn.query('UPDATE tickets SET ?, row_version = row_version + 1 WHERE id = ?', [set, id]);
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2') throw badRequest('Department does not exist');
        throw err;
      }
      await addHistory(conn, id, auth.userId, history);
    });
    res.json(await detail(id, auth));
  });

  // --- Assignment --------------------------------------------------------------------------

  async function reassign(conn: PoolConnection, t: RowDataPacket, auth: AuthContext, to: number | null, action: string, reason: string | undefined) {
    const from = t.assigned_to == null ? null : Number(t.assigned_to);
    if (from === to) throw conflict(to === null ? 'Ticket is already unassigned' : 'Ticket is already assigned to this person');
    const assignee = to === null ? null : await requireAssignee(conn, to);
    await conn.query('UPDATE tickets SET assigned_to = ?, assigned_at = ?, row_version = row_version + 1 WHERE id = ?', [
      to, to === null ? null : new Date(), t.id,
    ]);
    await addHistory(conn, Number(t.id), auth.userId, [
      {
        action,
        field: 'assigned_to',
        oldValue: from,
        newValue: to,
        internal: true, // assignment changes and their reasons are for support staff only
        metadata: { fromName: t.assignee_name ?? null, toName: assignee?.fullName ?? null, ...(reason ? { reason } : {}) },
      },
    ]);
  }

  r.post('/:ref/assign', { permission: 'tickets.assign' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const body = AssignBody.parse(req.body);
    await withTransaction(ctx.pool, async (conn) => {
      const t = await lockTicket(conn, id, auth);
      checkVersion(t, body.rowVersion);
      if (t.status === 'COMPLETED') throw conflict('Completed tickets cannot be reassigned; reopen it first');
      const action = body.assigneeId === null ? 'unassigned' : t.assigned_to == null ? 'assigned' : 'reassigned';
      await reassign(conn, t, auth, body.assigneeId, action, body.reason);
    });
    res.json(await detail(id, auth));
  });

  r.post('/:ref/transfer', { permission: 'tickets.transfer' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const body = TransferBody.parse(req.body);
    await withTransaction(ctx.pool, async (conn) => {
      const t = await lockTicket(conn, id, auth);
      checkVersion(t, body.rowVersion);
      if (t.status === 'COMPLETED') throw conflict('Completed tickets cannot be transferred');
      if (t.assigned_to == null || Number(t.assigned_to) !== auth.userId) {
        throw forbidden('You can only transfer tickets assigned to you');
      }
      await reassign(conn, t, auth, body.assigneeId, 'transferred', body.reason);
    });
    res.json(await detail(id, auth));
  });

  // --- Status lifecycle --------------------------------------------------------------------

  r.post(
    '/:ref/status',
    { anyPermission: ['tickets.update_status', 'tickets.complete', 'tickets.reopen', 'tickets.reopen_own'] },
    async (req, res) => {
      const auth = requireAuth(req);
      const id = await ticketId(req);
      const body = StatusBody.parse(req.body);
      const days = await reopenDays();
      await withTransaction(ctx.pool, async (conn) => {
        const t = await lockTicket(conn, id, auth);
        checkVersion(t, body.rowVersion);
        const now = new Date();
        const problem = statusChangeProblem({ auth, ticket: t, target: body.status, requesterReopenDays: days, now });
        if (problem) throw problem;

        const from = t.status as TicketStatus;
        const set: Record<string, unknown> = { status: body.status };
        const history: HistoryEntry[] = [];
        const staffAction = body.status !== 'REOPENED';

        // An unassigned ticket is taken by the engineer who works on it.
        if (staffAction && body.status !== 'OPEN' && t.assigned_to == null && isAssignableRole(auth.roles)) {
          set.assigned_to = auth.userId;
          set.assigned_at = now;
          history.push({ action: 'assigned', field: 'assigned_to', oldValue: null, newValue: auth.userId, internal: true, metadata: { toName: auth.fullName, automatic: true } });
        }
        // First response: the first time support acts on the ticket.
        if (staffAction && body.status !== 'OPEN' && !t.first_response_at) set.first_response_at = now;

        const statusEntry: HistoryEntry = { action: 'status_changed', field: 'status', oldValue: from, newValue: body.status };
        switch (body.status) {
          case 'IN_PROGRESS':
            if (!t.work_started_at) set.work_started_at = now;
            set.waiting_reason = null;
            set.follow_up_at = null;
            break;
          case 'OPEN':
            set.waiting_reason = null;
            set.follow_up_at = null;
            if (body.reason) statusEntry.metadata = { reason: body.reason };
            break;
          case 'WAITING_FOR_RESPONSE':
            set.waiting_reason = body.waitingReason;
            set.follow_up_at = body.followUpAt ?? null;
            statusEntry.metadata = { waitingReason: body.waitingReason, followUpAt: body.followUpAt?.toISOString() ?? null };
            break;
          case 'COMPLETED':
            set.completed_at = now;
            set.resolution_notes = body.resolutionNotes;
            set.resolution_minutes = resolutionMinutes(t.created_at as Date, now);
            set.waiting_reason = null;
            set.follow_up_at = null;
            statusEntry.metadata = { resolutionMinutes: set.resolution_minutes };
            break;
          case 'REOPENED':
            // History keeps the previous completion; the live fields restart.
            set.completed_at = null;
            set.resolution_minutes = null;
            set.resolution_notes = null;
            set.reopened_count = Number(t.reopened_count) + 1;
            set.last_reopened_at = now;
            statusEntry.metadata = {
              reason: body.reason,
              previousCompletedAt: (t.completed_at as Date | null)?.toISOString() ?? null,
              previousResolutionNotes: t.resolution_notes ?? null,
            };
            break;
        }
        history.push(statusEntry);
        await conn.query('UPDATE tickets SET ?, row_version = row_version + 1 WHERE id = ?', [set, id]);
        await addHistory(conn, id, auth.userId, history);
      });
      res.json(await detail(id, auth));
    },
  );

  // --- Internal notes (never shown to requesters) -----------------------------------------

  r.get('/:ref/notes', { permission: 'tickets.notes_internal' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT n.id, n.body, n.created_at, n.author_id, u.full_name AS author_name
       FROM ticket_notes n LEFT JOIN users u ON u.id = n.author_id
       WHERE n.ticket_id = ? ORDER BY n.created_at, n.id`,
      [id],
    );
    res.json({
      items: rows.map((n) => ({
        id: Number(n.id),
        body: n.body,
        author: n.author_id ? { id: Number(n.author_id), fullName: n.author_name } : null,
        createdAt: n.created_at,
      })),
    });
  });

  r.post('/:ref/notes', { permission: 'tickets.notes_internal' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const { body } = NoteBody.parse(req.body);
    const noteId = await withTransaction(ctx.pool, async (conn) => {
      await lockTicket(conn, id, auth);
      const [ins] = await conn.query<ResultSetHeader>(
        'INSERT INTO ticket_notes (ticket_id, author_id, body, is_internal) VALUES (?, ?, ?, 1)',
        [id, auth.userId, body],
      );
      // Activity without a field change: bump updated_at (sorting) but not row_version, so open edits stay valid.
      await conn.query('UPDATE tickets SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id]);
      await addHistory(conn, id, auth.userId, [{ action: 'note_added', internal: true, metadata: { noteId: ins.insertId } }]);
      return ins.insertId;
    });
    res.status(201).json({ id: noteId, body, author: { id: auth.userId, fullName: auth.fullName } });
  });

  // --- Conversation (requester additions now; email replies arrive in Phase 6) -------------

  r.get('/:ref/messages', { anyPermission: VIEW_ANY }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    await loadVisibleTicket(ctx.pool, id, auth);
    const staff = isStaffViewer(auth);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT m.id, m.direction, m.message_type, m.from_name, m.from_email, m.to_recipients, m.cc_recipients,
              m.subject, m.body_text, m.send_status, m.sent_at, m.received_at, m.created_at,
              m.author_user_id, u.full_name AS author_name, m.sender_verified
       FROM ticket_messages m LEFT JOIN users u ON u.id = m.author_user_id
       WHERE m.ticket_id = ? ${staff ? '' : "AND (m.direction = 'INBOUND' OR (m.send_status = 'SENT' AND m.message_type <> 'FORWARD'))"}
       ORDER BY m.created_at, m.id`,
      [id],
    );
    res.json({
      items: rows.map((m) => ({
        id: Number(m.id),
        direction: m.direction,
        type: m.message_type,
        from: { name: m.from_name ?? null, email: m.from_email ?? null },
        ...(m.sender_verified === 0 ? { senderVerified: false } : {}),
        to: m.to_recipients ?? [],
        cc: m.cc_recipients ?? [],
        subject: m.subject ?? null,
        bodyText: m.body_text ?? null,
        ...(staff ? { sendStatus: m.send_status } : {}),
        author: m.author_user_id ? { id: Number(m.author_user_id), fullName: m.author_name } : null,
        at: m.sent_at ?? m.received_at ?? m.created_at,
      })),
    });
  });

  /** The requester adds information to their own ticket. A reply to a "waiting" ticket puts it back in progress. */
  r.post('/:ref/messages', { permission: 'tickets.add_info' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = await ticketId(req);
    const { body } = MessageBody.parse(req.body);
    const messageId = await withTransaction(ctx.pool, async (conn) => {
      const t = await lockTicket(conn, id, auth);
      if (t.requester_user_id == null || Number(t.requester_user_id) !== auth.userId) {
        throw forbidden('You can only add information to tickets you raised');
      }
      if (t.status === 'COMPLETED') throw conflict('This ticket is completed; reopen it to add information');
      const now = new Date();
      const [ins] = await conn.query<ResultSetHeader>('INSERT INTO ticket_messages SET ?', [
        {
          ticket_id: id,
          direction: 'INBOUND',
          message_type: 'PORTAL',
          from_name: auth.fullName,
          from_email: auth.email,
          subject: `Re: ${t.title}`.slice(0, 998),
          body_text: body,
          author_user_id: auth.userId,
          send_status: 'RECEIVED',
          received_at: now,
          created_at: now,
        },
      ]);
      const history: HistoryEntry[] = [{ action: 'requester_responded', metadata: { messageId: ins.insertId } }];
      if (t.status === 'WAITING_FOR_RESPONSE') {
        await conn.query(
          "UPDATE tickets SET status = 'IN_PROGRESS', waiting_reason = NULL, follow_up_at = NULL, row_version = row_version + 1 WHERE id = ?",
          [id],
        );
        history.push({ action: 'status_changed', field: 'status', oldValue: 'WAITING_FOR_RESPONSE', newValue: 'IN_PROGRESS', metadata: { automatic: true, cause: 'requester_responded' } });
      } else {
        // Activity without a field change: bump updated_at (sorting) but not row_version, so open edits stay valid.
        await conn.query('UPDATE tickets SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id]);
      }
      await addHistory(conn, id, auth.userId, history);
      return ins.insertId;
    });
    res.status(201).json({ id: messageId, ticket: await detail(id, auth) });
  });
}
